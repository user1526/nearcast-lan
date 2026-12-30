// Separate child mode of Nearcast.app. The only input is the private JSONL
// pipe. An audio object ID is obtained exclusively from a local AppKit picker.
#ifdef NEARCAST_CROSS
#include "standalone.h"
#else
#import <Cocoa/Cocoa.h>
#endif
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <time.h>
#include <unistd.h>
#include "tap-pcm.h"

// ABI of the public Core Audio HAL calls. These symbols are resolved only in
// --mac-tap so even dyld on macOS 13 can load the regular room manager.
typedef uint32_t NCObject;
typedef struct { uint32_t selector, scope, element; } NCAddress;
typedef struct {
    double rate;
    uint32_t format, flags, bytesPerPacket, framesPerPacket, bytesPerFrame, channels, bits, reserved;
} NCFormat;
typedef int32_t (*NCProc)(NCObject, const void *, const NCBufferList *, const void *,
                          void *, const void *, void *);
_Static_assert(sizeof(NCFormat) == 40, "AudioStreamBasicDescription");
_Static_assert(sizeof(NCAddress) == 12, "AudioObjectPropertyAddress");
_Static_assert(sizeof(NCBuffer) == 16, "AudioBuffer");
_Static_assert(sizeof(int16_t) * kFrames * 2 == 7680, "room PCM packet");

@protocol NCTapDescription
- (instancetype)initStereoMixdownOfProcesses:(NSArray *)processes;
- (void)setPrivate:(BOOL)flag;
- (void)setName:(NSString *)name;
- (void)setMuteBehavior:(NSInteger)mode;
- (void)setProcessRestoreEnabled:(BOOL)flag;
- (BOOL)isPrivate;
- (BOOL)isExclusive;
- (NSInteger)isMuted;
- (NSArray *)processes;
- (NSUUID *)UUID;
@end

enum { ncUnmuted = 0, ncMutedWhenTapped = 2 };
static struct {
    int32_t (*AudioObjectGetPropertyData)(NCObject, const NCAddress *, uint32_t, const void *, uint32_t *, void *);
    int32_t (*AudioObjectGetPropertyDataSize)(NCObject, const NCAddress *, uint32_t, const void *, uint32_t *);
    int32_t (*AudioHardwareCreateProcessTap)(id, NCObject *);
    int32_t (*AudioHardwareDestroyProcessTap)(NCObject);
    int32_t (*AudioHardwareCreateAggregateDevice)(const void *, NCObject *);
    int32_t (*AudioHardwareDestroyAggregateDevice)(NCObject);
    int32_t (*AudioDeviceCreateIOProcID)(NCObject, NCProc, void *, NCProc *);
    int32_t (*AudioDeviceDestroyIOProcID)(NCObject, NCProc);
    int32_t (*AudioDeviceStart)(NCObject, NCProc);
    int32_t (*AudioDeviceStop)(NCObject, NCProc);
} hal;
static Class tapClass;
static bool loadHAL(void) {
    void *lib = dlopen("/System/Library/Frameworks/CoreAudio.framework/CoreAudio", RTLD_NOW | RTLD_LOCAL);
    if (!lib) return false;
#define LOAD(name) if (!(hal.name = dlsym(lib, #name))) return false
    LOAD(AudioObjectGetPropertyData);
    LOAD(AudioObjectGetPropertyDataSize);
    LOAD(AudioHardwareCreateProcessTap);
    LOAD(AudioHardwareDestroyProcessTap);
    LOAD(AudioHardwareCreateAggregateDevice);
    LOAD(AudioHardwareDestroyAggregateDevice);
    LOAD(AudioDeviceCreateIOProcID);
    LOAD(AudioDeviceDestroyIOProcID);
    LOAD(AudioDeviceStart);
    LOAD(AudioDeviceStop);
#undef LOAD
    tapClass = NSClassFromString(@"CATapDescription");
    return tapClass != nil;
}

static bool readProperty(NCObject object, uint32_t selector, uint32_t scope, void *value, uint32_t size) {
    NCAddress property = {selector, scope, 0};
    uint32_t count = size;
    return !hal.AudioObjectGetPropertyData(object, &property, 0, NULL, &count, value) && count == size;
}
static uint32_t number(NCObject object, uint32_t selector) {
    uint32_t value = 0;
    return readProperty(object, selector, 'glob', &value, sizeof value) ? value : 0;
}
static unsigned playing(NCObject *objects, unsigned limit) {
    NCAddress property = {'prs#', 'glob', 0}; // kAudioHardwarePropertyProcessObjectList
    uint32_t size = 0;
    if (hal.AudioObjectGetPropertyDataSize(1, &property, 0, NULL, &size) ||
        !size || size > limit * sizeof(NCObject) ||
        hal.AudioObjectGetPropertyData(1, &property, 0, NULL, &size, objects)) return 0;
    return size / sizeof(NCObject);
}
static bool acceptable(NCObject object, pid_t pid) {
    uint32_t input = 0;
    return pid > 1 && pid != getpid() && pid != getppid() &&
           number(object, 'ppid') == (uint32_t)pid &&
           readProperty(object, 'piri', 'glob', &input, sizeof input) && !input &&
           number(object, 'piro') != 0;
}
static bool allowed(NSRunningApplication *app, NSArray *browsers) {
    if (!app || app.isTerminated || app.activationPolicy != NSApplicationActivationPolicyRegular ||
        !app.localizedName.length || !app.bundleIdentifier.length || !app.bundleURL ||
        !browsers.count || [browsers containsObject:app.bundleURL]) return false;
    const char *identifier = app.bundleIdentifier.lowercaseString.UTF8String;
    if (!identifier) return false;
    static const char *const excluded[] = {
        "nearcast", "safari", "webkit", "chrome", "chromium", "browser", "firefox",
        "edgemac", "microsoft.edge", "brave", "opera", "vivaldi", "duckduckgo",
        "thebrowser", "waterfox", "torproject", "mozilla", "orion", "yandex",
    };
    for (size_t i = 0; i < sizeof excluded / sizeof *excluded; i++)
        if (strstr(identifier, excluded[i])) return false;
    return true;
}

// Only this tap is in the private aggregate. There is no subdevice, system
// mixer, microphone stream or default-device reassignment. A public or global
// mix is never substituted on failure.
static NCObject device, tap;
static NCProc proc;
static NCInput samples;
static bool started;
static int32_t onAudio(NCObject object, const void *now, const NCBufferList *inputs,
                       const void *when, void *outputs, const void *outputTime, void *context) {
    NCInput *queue = context;
    // An idle or still-authorizing HAL can call back with no samples. Those
    // buffers do not advance the clock or count toward signal confirmation.
    if (!inputs || !inputs->count || !inputs->buffers[0].data || !inputs->buffers[0].bytes) return 0;
    if (!feed(queue, inputs)) atomic_store(&queue->invalid, 1);
    return 0;
}
static bool teardown(void) {
    bool clean = true;
    if (started && hal.AudioDeviceStop(device, proc)) clean = false;
    if (proc && hal.AudioDeviceDestroyIOProcID(device, proc)) clean = false;
    if (device && hal.AudioHardwareDestroyAggregateDevice(device)) clean = false;
    if (tap && hal.AudioHardwareDestroyProcessTap(tap)) clean = false;
    started = false;
    proc = NULL;
    device = tap = 0;
    return clean;
}
static bool identified(id<NCTapDescription> spec, NCObject source, NSInteger mode) {
    return spec && [spec isPrivate] && ![spec isExclusive] && [spec isMuted] == mode &&
           [spec processes].count == 1 && [[spec processes][0] isEqual:@(source)];
}
static uint32_t audioRate(void) {
    NCObject streamID = 0;
    NCFormat format = {0};
    if (!readProperty(device, 'stm#', 'inpt', &streamID, sizeof streamID) || !streamID ||
        !readProperty(streamID, 'sfmt', 'glob', &format, sizeof format) ||
        format.format != 'lpcm' || !(format.flags & 1) || (format.flags & 2) ||
        format.bits != 32 || format.channels != 2 ||
        (format.rate != 44100 && format.rate != kRate)) return 0;
    return (uint32_t)format.rate;
}
static NSString *startAudio(NCObject source, bool silenceSource) {
    NSString *denied = @"无法采集所选应用。请检查系统录音权限，并确认应用仍在播放。";
    NSInteger mode = silenceSource ? ncMutedWhenTapped : ncUnmuted;
    id<NCTapDescription> spec = [(id<NCTapDescription>)[tapClass alloc] initStereoMixdownOfProcesses:@[@(source)]];
    [spec setPrivate:YES];
    [spec setName:@"邻享 · 应用声音"];
    if ([(id)spec respondsToSelector:@selector(setProcessRestoreEnabled:)])
        [spec setProcessRestoreEnabled:NO];
    [spec setMuteBehavior:mode];
    if (!identified(spec, source, mode) || ![spec UUID] ||
        hal.AudioHardwareCreateProcessTap(spec, &tap) || !tap) return denied;
    // Verify the HAL's actual description after creation, before the first read.
    void *raw = NULL;
    if (!readProperty(tap, 'tdsc', 'glob', &raw, sizeof raw) || !raw) return denied;
    id<NCTapDescription> actual = (__bridge_transfer id)raw;
    if (!identified(actual, source, mode)) return @"未能确认音源隔离，已取消。";
    NSDictionary *options = @{
        @"uid": NSUUID.UUID.UUIDString,
        @"name": @"邻享 · 仅所选应用",
        @"private": @YES,
        @"tapautostart": @YES,
        @"taps": @[@{@"uid": [spec UUID].UUIDString, @"drift": @YES}]
    };
    if (hal.AudioHardwareCreateAggregateDevice((__bridge const void *)options, &device) || !device)
        return denied;
    memset(&samples, 0, sizeof samples);
    samples.rate = audioRate();
    if (!samples.rate) return @"需要 44.1 或 48 kHz 双声道音频。请改用标签页分享或选择音乐文件。";
    if (hal.AudioDeviceCreateIOProcID(device, onAudio, &samples, &proc) || !proc ||
        hal.AudioDeviceStart(device, proc)) return denied;
    started = true;
    return nil;
}

static uint64_t clockMs(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}
static volatile sig_atomic_t interrupted;
static void cancel(int sig) { interrupted = 1; }
static bool validId(NSString *key) {
    if (![key isKindOfClass:[NSString class]] || key.length != 36) return false;
    const char *s = key.UTF8String;
    if (!s || strlen(s) != 36 || !strcmp(s, "00000000-0000-0000-0000-000000000000")) return false;
    for (int i = 0; i < 36; i++) {
        if (i == 8 || i == 13 || i == 18 || i == 23) { if (s[i] != '-') return false; }
        else if (!strchr("0123456789abcdef", s[i])) return false;
    }
    return true;
}
static bool validOrigin(NSString *origin) {
    if (![origin isKindOfClass:[NSString class]] || origin.length > 56) return false;
    if ([origin isEqualToString:@"本机房间"]) return true;
    const char *s = origin.UTF8String;
    return s && !strncmp(s, "https://", 8) && origin.length > 8 &&
           strspn(s + 8, "0123456789.:") + 8 == origin.length;
}
static bool flag(id value) {
    return [value isKindOfClass:[NSNumber class]] &&
        CFGetTypeID((__bridge const void *)value) == CFBooleanGetTypeID();
}
static bool numeric(id value) { return [value isKindOfClass:[NSNumber class]] && !flag(value); }
static bool emit(NSString *line) {
    const char *bytes = line.UTF8String;
    if (!bytes) return false;
    size_t length = strlen(bytes);
    return write(STDOUT_FILENO, bytes, length) == (ssize_t)length;
}

@interface SoundPicker : NSObject <NSApplicationDelegate, NSWindowDelegate> {
    NSWindow *panel;
    NSPopUpButton *sources;
    NSButton *share, *refresh, *cancelButton;
    NSTextField *message;
    NSString *key;
    NSRunningApplication *chosen;
    NSRunningApplication *choices[128];
    pid_t processID;
    NCObject objects[128], output, selected;
    pid_t pids[128];
    unsigned count;
    NCStream stream;
    uint64_t openedAt, lastPacket, lastAck, lastCheck, loweredAt;
    char incoming[1024];
    size_t used;
    BOOL finished;
}
@end

@implementation SoundPicker
- (void)end:(NSString *)reason {
    if (finished) return;
    finished = YES;
    teardown();
    // Only fixed messages and a validated UUID ever reach the parent.
    if (key) emit([NSString stringWithFormat:
        @"{\"v\":1,\"type\":\"appEnded\",\"id\":\"%@\",\"message\":\"%@\"}\n", key, reason ?: @""]);
    [NSApplication.sharedApplication terminate:nil];
}
- (void)cancel:(id)sender { [self end:nil]; }
- (BOOL)windowShouldClose:(NSWindow *)sender { [self end:nil]; return NO; }
- (void)applicationWillTerminate:(id)note { teardown(); }
- (NSTextField *)label:(NSString *)title rect:(NSRect)rect {
    NSTextField *text = [NSTextField wrappingLabelWithString:title];
    [text setFrame:rect];
    [text setFont:[NSFont systemFontOfSize:13]];
    [panel.contentView addSubview:text];
    return text;
}
- (void)reload:(id)sender {
    if (chosen) return;
    [sources removeAllItems];
    [sources addItemWithTitle:@"请选择正在播放的应用"];
    [share setEnabled:NO];
    for (unsigned i = 0; i < count; i++) choices[i] = nil;
    count = 0;
    NCObject ids[1024];
    unsigned n = playing(ids, 1024);
    NSArray *browsers = [NSWorkspace.sharedWorkspace URLsForApplicationsToOpenURL:
                         [NSURL URLWithString:@"https://example.invalid/"]];
    for (unsigned i = 0; i < n && count < 128; i++) {
        pid_t pid = (pid_t)number(ids[i], 'ppid');
        if (!acceptable(ids[i], pid)) continue;
        NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
        if (!allowed(app, browsers)) continue;
        choices[count] = app;
        objects[count] = ids[i];
        pids[count++] = pid;
        // AppKit de-duplicates equal titles. A per-list number keeps the
        // selected menu index and the local audio object in exact agreement.
        [sources addItemWithTitle:[NSString stringWithFormat:@"%u. %@  ·  %@", count, app.localizedName, app.bundleIdentifier]];
    }
    [message setStringValue:count ? @"只分享所选应用的声音。浏览器声音请改用标签页分享。"
        : @"未找到可用的应用。请在音乐播放器中播放，再点「刷新」。"];
}
- (void)select:(id)sender { [share setEnabled:!chosen && sources.indexOfSelectedItem > 0]; }
- (void)present:(NSString *)origin {
    panel = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 510, 292)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable
        backing:NSBackingStoreBuffered defer:NO];
    [panel setTitle:@"邻享 · 应用声音（实验性）"];
    [panel setDelegate:self];
    [[self label:stream.sync ? @"选择一起听的音乐应用" : @"选择要分享声音的应用"
        rect:NSMakeRect(24, 240, 466, 32)] setFont:[NSFont boldSystemFontOfSize:20]];
    [self label:[NSString stringWithFormat:@"接收方   %@", origin] rect:NSMakeRect(24, 207, 465, 26)];
    [self label:stream.sync
        ? @"本机同播连接成功后，暂时停止所选应用的直接输出。停止共享会恢复原声。"
        : @"保留所选应用在 Mac 上的原声。房间内的其他设备可收听这路声音。"
        rect:NSMakeRect(24, 164, 464, 43)];
    sources = [[NSPopUpButton alloc] initWithFrame:NSMakeRect(20, 124, 374, 30) pullsDown:NO];
    [sources setTarget:self];
    [sources setAction:@selector(select:)];
    [panel.contentView addSubview:sources];
    refresh = [NSButton buttonWithTitle:@"刷新" target:self action:@selector(reload:)];
    [refresh setFrame:NSMakeRect(400, 122, 88, 32)];
    [panel.contentView addSubview:refresh];
    message = [self label:@"" rect:NSMakeRect(24, 65, 464, 48)];
    [message setTextColor:NSColor.secondaryLabelColor];
    share = [NSButton buttonWithTitle:stream.sync ? @"共享并同播" : @"开始共享"
                            target:self action:@selector(approve:)];
    [share setFrame:NSMakeRect(347, 17, 142, 32)];
    [panel.contentView addSubview:share];
    cancelButton = [NSButton buttonWithTitle:@"取消" target:self action:@selector(cancel:)];
    [cancelButton setKeyEquivalent:@"\033"];
    [cancelButton setFrame:NSMakeRect(215, 17, 128, 32)];
    [panel.contentView addSubview:cancelButton];
    [self reload:nil];
    [panel center];
    [panel makeKeyAndOrderFront:nil];
    [NSApplication.sharedApplication activateIgnoringOtherApps:YES];
}
- (void)approve:(id)sender {
    NSInteger index = sources.indexOfSelectedItem - 1;
    if (finished || chosen || index < 0 || index >= count) return;
    processID = pids[index];
    selected = objects[index];
    chosen = [NSRunningApplication runningApplicationWithProcessIdentifier:processID];
    output = number(1, 'dOut');
    NSArray *browsers = [NSWorkspace.sharedWorkspace URLsForApplicationsToOpenURL:
                         [NSURL URLWithString:@"https://example.invalid/"]];
    if (!output || choices[index].isTerminated || ![choices[index] isEqual:chosen] ||
        !allowed(chosen, browsers) || !acceptable(selected, processID))
        return [self end:@"音源已发生变化，请重新选择。"];
    [sources setEnabled:NO];
    [refresh setEnabled:NO];
    [share setHidden:YES];
    [cancelButton setTitle:@"停止共享"];
    [cancelButton setFrame:NSMakeRect(347, 17, 142, 32)];
    [message setStringValue:@"正在确认系统录音授权与音源。可以随时停止。"];
    NSString *error = startAudio(selected, false);
    if (error) return [self end:error];
    openedAt = lastPacket = lastCheck = lastAck = clockMs();
}
- (BOOL)receive {
    NSData *line = [NSData dataWithBytes:incoming length:used];
    NSDictionary *packet = [NSJSONSerialization JSONObjectWithData:line options:0 error:NULL];
    if (![packet isKindOfClass:[NSDictionary class]] ||
        !numeric(packet[@"v"]) || [packet[@"v"] doubleValue] != 1 ||
        ![packet[@"type"] isKindOfClass:[NSString class]] || !validId(packet[@"id"])) return NO;
    NSString *type = packet[@"type"];
    if (!key) {
        if (packet.count != 5 || ![type isEqualToString:@"appOpen"] ||
            !flag(packet[@"sync"]) || !validOrigin(packet[@"origin"])) return NO;
        key = packet[@"id"];
        stream.sync = [packet[@"sync"] isEqual:@YES];
        if (!loadHAL()) {
            [self end:@"应用声音需要 macOS 14.2 或更新版本。可改用标签页或音乐文件。"];
            return NO;
        }
        [self present:packet[@"origin"]];
        return YES;
    }
    if (![key isEqualToString:packet[@"id"]] || [type isEqualToString:@"appClose"]) return NO;
    if (packet.count != 4 || !stream.opened) return NO;
    if ([type isEqualToString:@"appAck"] && numeric(packet[@"seq"]) &&
        [packet[@"seq"] doubleValue] == stream.acknowledged + 1 &&
        acknowledge(&stream, stream.acknowledged + 1)) {
        lastAck = clockMs();
        return YES;
    }
    if ([type isEqualToString:@"appMonitor"] && stream.sync && !stream.monitor &&
        stream.acknowledged && flag(packet[@"active"]) && [packet[@"active"] isEqual:@YES]) {
        stream.monitor = true;
        return YES;
    }
    return NO;
}
- (BOOL)readControl {
    char buf[1024];
    ssize_t n;
    while ((n = read(STDIN_FILENO, buf, sizeof buf)) > 0) {
        for (ssize_t i = 0; i < n; i++) {
            if (buf[i] == '\n') {
                if (![self receive]) return NO;
                used = 0;
            } else {
                if (used == sizeof incoming) return NO;
                incoming[used++] = buf[i];
            }
        }
    }
    return n < 0 && (errno == EAGAIN || errno == EINTR);
}
- (void)poll:(NSTimer *)timer {
    if (finished) return;
    if (interrupted || ![self readControl]) return [self end:nil];
    if (!chosen || !started) return;
    uint64_t now = clockMs();
    if (now - lastCheck >= 250 || canTakeOver(&stream)) {
        if (chosen.isTerminated || !acceptable(selected, processID) ||
            output != number(1, 'dOut') || audioRate() != samples.rate)
            return [self end:@"所选应用或音频设备已变化，请重新选择。"];
        lastCheck = now;
    }
    if (!stream.opened && now - openedAt > 10000)
        return [self end:@"未检测到声音。请允许系统录音并确认应用正在播放，然后重试。"];
    if (stream.opened && (now - lastPacket > 1600 || now - lastAck > 1600))
        return [self end:@"本机音频连接已中断，已停止共享。"];
    if (stream.sync && stream.opened && !stream.muted && now - openedAt > 20000)
        return [self end:@"本机尚未开始同播，已保留原声。"];
    if (stream.muted && !stream.synced && now - loweredAt > 2000)
        return [self end:@"未能确认同播声音，已停止共享。"];
    if (canTakeOver(&stream)) {
        // Cancel and check ownership again after the unmuted tap is gone.
        // No gain setting is ever read or written. The second tap suppresses
        // direct output only while that tap actually has an active reader.
        if (!teardown() || interrupted || ![self readControl] || !acceptable(selected, processID) ||
            chosen.isTerminated || output != number(1, 'dOut')) return [self end:nil];
        stream.consecutive = 0;
        NSString *error = startAudio(selected, true);
        if (error) return [self end:error];
        stream.muted = true;
        loweredAt = clockMs();
        return;
    }
    if (confirmSync(&stream)) {
        if (!emit([NSString stringWithFormat:@"{\"v\":1,\"type\":\"appSynced\",\"id\":\"%@\"}\n", key]))
            return [self end:nil];
        [message setStringValue:@"正在同播。所选应用的直接输出已暂停，停止共享即可恢复。"];
    }
    for (int i = 0; i < 4; i++) {
        uint32_t replay = stream.replay;
        enum NCStep step = consume(&samples, &stream);
        if (step == ncWaiting) break;
        if (step == ncError) return [self end:@"音频格式变化或数据中断，已停止共享。"];
        lastPacket = now;
        if (step == ncSkip) continue;
        if (stream.sent == 1) {
            lastAck = openedAt = now;
            if (!emit([NSString stringWithFormat:@"{\"v\":1,\"type\":\"appOpened\",\"id\":\"%@\",\"sync\":%@}\n",
                       key, stream.sync ? @"true" : @"false"])) return [self end:nil];
            [message setStringValue:stream.sync ? @"正在以静音数据测试回路。原声保持播放。"
                                                : @"正在分享应用声音，原声保持播放。"];
        }
        NSData *pcm = [NSData dataWithBytes:stream.samples length:sizeof stream.samples];
        if (!emit([NSString stringWithFormat:
            @"{\"v\":1,\"type\":\"appPcm\",\"id\":\"%@\",\"seq\":%u,\"pcm\":\"%@\"}\n",
            key, stream.sent, [pcm base64EncodedStringWithOptions:0]])) return [self end:nil];
        if (stream.replay != replay) break;
    }
}
- (void)applicationDidFinishLaunching:(id)note {
    // Keep draining the real-time queue and servicing cancellation even
    // while AppKit is in the event-tracking mode used for window drags.
    NSTimer *pump = [NSTimer timerWithTimeInterval:0.01 target:self selector:@selector(poll:)
                                        userInfo:nil repeats:YES];
    [NSRunLoop.mainRunLoop addTimer:pump forMode:NSRunLoopCommonModes];
}
@end

int nearcastTap(void) {
    if (isatty(STDIN_FILENO) || isatty(STDOUT_FILENO) ||
        fcntl(STDIN_FILENO, F_SETFL, O_NONBLOCK) ||
        fcntl(STDOUT_FILENO, F_SETFL, O_NONBLOCK)) return 2;
    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, cancel);
    signal(SIGINT, cancel);
    NSApplication *app = [NSApplication sharedApplication];
    [app setActivationPolicy:1]; // Accessory: visible picker, no second Dock icon.
    __attribute__((objc_precise_lifetime)) SoundPicker *picker = [SoundPicker new];
    [app setDelegate:picker];
    [app run];
    teardown();
    return 0;
}
