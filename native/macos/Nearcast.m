// Nearcast for Mac. The window owns a single child and private pipes. No
// browser, URL scheme or network listener can send commands to this window.
#ifdef NEARCAST_CROSS
#include "standalone.h"
#else
#import <Cocoa/Cocoa.h>
#endif
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static int toChild = -1, fromChild = -1;
static pid_t manager = -1;
extern void startKeychainWorker(int fd);

// The lock lives in private storage, survives crashes without stale PID files
// and is closed automatically if the window's process is forcibly terminated.
static NSString *launch(void) {
    const char *resources = [NSBundle.mainBundle.resourcePath fileSystemRepresentation];
    const char *home = [NSHomeDirectory() fileSystemRepresentation];
    char dir[PATH_MAX], node[PATH_MAX], script[PATH_MAX], homeEnv[PATH_MAX + 8];
    NSString *failure = @"无法启动邻享，请检查应用是否完整、是否适合这台 Mac。";
    if (!resources || !home ||
        snprintf(dir, sizeof dir, "%s/Library/Application Support/Nearcast", home) >= sizeof dir ||
        snprintf(node, sizeof node, "%s/../Helpers/node", resources) >= sizeof node ||
        snprintf(script, sizeof script, "%s/manager.mjs", resources) >= sizeof script ||
        snprintf(homeEnv, sizeof homeEnv, "HOME=%s", home) >= sizeof homeEnv) return failure;
    umask(0077);
    if (mkdir(dir, 0700) && errno != EEXIST) return @"无法创建邻享的本机数据目录。";
    int folder = open(dir, O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW | O_RDONLY);
    struct stat meta;
    if (folder < 0 || fstat(folder, &meta) || meta.st_uid != getuid() || fchmod(folder, 0700))
        return @"请检查用户资源库中邻享目录的权限。";
    int lock = openat(folder, "room.lock", O_CREAT | O_RDWR | O_CLOEXEC | O_NOFOLLOW, 0600);
    close(folder);
    if (lock < 0) return @"无法打开房间锁，请检查用户资源库中邻享目录的权限。";
    if (flock(lock, LOCK_EX | LOCK_NB)) return @"邻享已经在运行，请使用原来的窗口。";
    int commands[2], events[2];
    if (pipe(commands) || pipe(events)) return failure;
    posix_spawn_file_actions_t actions;
    if (posix_spawn_file_actions_init(&actions) ||
        posix_spawn_file_actions_adddup2(&actions, commands[0], STDIN_FILENO) ||
        posix_spawn_file_actions_adddup2(&actions, events[1], STDOUT_FILENO) ||
        posix_spawn_file_actions_addclose(&actions, commands[1]) ||
        posix_spawn_file_actions_addclose(&actions, events[0]) ||
        posix_spawn_file_actions_addclose(&actions, commands[0]) ||
        posix_spawn_file_actions_addclose(&actions, events[1])) return failure;
    // A separate private stream keeps device records out of both the UI's
    // event channel and standard output. A missing stream is non-fatal.
    int keys[2];
    BOOL channel = !socketpair(AF_UNIX, SOCK_STREAM, 0, keys);
    if (channel && (posix_spawn_file_actions_addclose(&actions, keys[0]) ||
        posix_spawn_file_actions_adddup2(&actions, keys[1], 3) ||
        posix_spawn_file_actions_addclose(&actions, keys[1]))) return failure;
    char *argv[] = {node, script, dir, channel ? "--keychain-channel" : NULL, NULL};
    char *environment[] = {homeEnv, "PATH=/usr/bin:/bin:/usr/sbin:/sbin", "LANG=en_US.UTF-8", NULL};
    int status = posix_spawn(&manager, node, &actions, NULL, argv, environment);
    posix_spawn_file_actions_destroy(&actions);
    close(commands[0]);
    close(events[1]);
    if (channel) {
        close(keys[1]);
        if (status) close(keys[0]);
    }
    if (status) return failure;
    toChild = commands[1];
    fromChild = events[0];
    signal(SIGPIPE, SIG_IGN);
    if (channel) startKeychainWorker(keys[0]);
    if (fcntl(fromChild, F_SETFL, O_NONBLOCK) || fcntl(toChild, F_SETFL, O_NONBLOCK)) {
        close(toChild);
        toChild = -1;
        return failure;
    }
    return nil;
}

static BOOL sendLine(const char *text) {
    size_t size = strlen(text);
    return size && size < 512 && write(toChild, text, size) == (ssize_t)size;
}
static BOOL question(NSString *title, NSString *detail, NSString *approve) {
    NSAlert *alert = [NSAlert new];
    [alert setMessageText:title];
    [alert setInformativeText:detail];
    [alert addButtonWithTitle:@"取消"];
    [alert addButtonWithTitle:approve];
    return [alert runModal] == NSAlertFirstButtonReturn + 1;
}

@interface RoomManager : NSObject <NSApplicationDelegate, NSWindowDelegate> {
    NSWindow *window;
    NSPopUpButton *mode, *browser;
    NSTextField *address, *status, *help;
    NSButton *action, *stop;
    BOOL busy, running;
    char line[2048];
    size_t used;
}
@end

@implementation RoomManager
- (NSTextField *)label:(NSString *)title rect:(NSRect)rect {
    NSTextField *text = [NSTextField wrappingLabelWithString:title];
    [text setFrame:rect];
    [text setFont:[NSFont systemFontOfSize:13]];
    [window.contentView addSubview:text];
    return text;
}
- (void)update {
    BOOL guest = mode.indexOfSelectedItem == 2;
    [mode setEnabled:!busy && !running];
    [browser setEnabled:!busy];
    [address setEnabled:!busy && !running];
    [address setHidden:!guest];
    [help setHidden:guest];
    [help setStringValue:mode.indexOfSelectedItem == 0
        ? @"通过 HTTPS 邀请同一网络中的设备。请在系统询问时允许本地网络访问。"
        : @"仅本机浏览器可访问。可以先试播影片或音乐，其他设备无法加入。"];
    [action setTitle:running ? @"重新打开房间" : guest ? @"核对指纹…" : @"创建房间"];
    [action setEnabled:!busy];
    [stop setTitle:running ? (guest ? @"断开连接" : @"结束房间") : @"取消"];
    [stop setHidden:!busy && !running];
}
- (void)changed:(id)sender {
    [self update];
    if (mode.indexOfSelectedItem == 2) [window makeFirstResponder:address];
    [status setTextColor:NSColor.secondaryLabelColor];
    [status setStringValue:mode.indexOfSelectedItem == 2
        ? @"输入房主提供的 HTTPS 地址。核对服务证书指纹后，可恢复已记住的配对。"
        : @"尚未创建房间"];
}
- (void)notice:(NSString *)message error:(BOOL)failed {
    [status setTextColor:failed ? NSColor.systemRedColor : running ? NSColor.systemGreenColor : NSColor.labelColor];
    [status setStringValue:message];
}
- (void)send:(const char *)text {
    if (!sendLine(text)) [self notice:@"管理服务没有响应，请退出并重新打开邻享。" error:YES];
}
- (void)start:(id)sender {
    if (busy) return;
    char request[480];
    if (running) {
        snprintf(request, sizeof request, "open %ld\n", (long)browser.indexOfSelectedItem);
    } else {
        const char *input = mode.indexOfSelectedItem == 2 ? address.stringValue.UTF8String : "";
        if (!input || strlen(input) > 160 || strspn(input, " .:/0123456789https") != strlen(input)) {
            [self notice:@"请只输入房主提供的局域网 HTTPS 地址，不要包含配对码。" error:YES];
            return;
        }
        snprintf(request, sizeof request, "start %ld %ld %s\n",
                 (long)mode.indexOfSelectedItem, (long)browser.indexOfSelectedItem, input);
        busy = YES;
        [self update];
        [self notice:mode.indexOfSelectedItem == 2 ? @"正在获取服务证书…" : @"正在创建房间…" error:NO];
    }
    [self send:request];
}
- (void)stop:(id)sender {
    if (running && mode.indexOfSelectedItem != 2 &&
        !question(@"结束这个房间？", @"所有设备将断开，未保存的临时内容会被清空。", @"结束房间")) return;
    busy = YES;
    [self update];
    [self send:"stop\n"];
}
- (void)event:(const char *)event {
    if (!strcmp(event, "idle") || !strcmp(event, "ready")) {
        busy = NO;
        running = !strcmp(event, "ready");
        [self update];
        [self notice:running ? @"房间已就绪" : @"已停止连接" error:NO];
    } else if (!strncmp(event, "pin ", 4)) {
        NSString *detail = [NSString stringWithUTF8String:event + 4];
        BOOL accepted = question(@"请与房主逐项核对指纹",
            [NSString stringWithFormat:@"房主在「邀请设备」中查看服务证书指纹。若不一致或无法核实，请取消。\n\n%@\n\n确认后可使用与地址和指纹匹配的已保存配对。不会安装系统证书。", detail],
            @"指纹一致，连接");
        [self send:accepted ? "accept\n" : "stop\n"];
    } else if (!strncmp(event, "info ", 5) || !strncmp(event, "fail ", 5)) {
        [self notice:[NSString stringWithUTF8String:event + 5] error:event[0] == 'f'];
    }
}
- (void)poll:(NSTimer *)timer {
    char buf[2048];
    ssize_t count;
    while ((count = read(fromChild, buf, sizeof buf)) > 0) {
        for (ssize_t i = 0; i < count; i++) {
            if (buf[i] == '\n') {
                line[used] = 0;
                [self event:line];
                used = 0;
            } else if (used + 1 < sizeof line) line[used++] = buf[i];
        }
    }
    if (!count || (errno != EAGAIN && errno != EINTR)) {
        [timer invalidate];
        running = busy = NO;
        [self update];
        [action setEnabled:NO];
        [self notice:@"管理服务已停止，请退出并重新打开邻享。" error:YES];
    }
}
- (void)applicationDidFinishLaunching:(id)note {
    NSMenu *bar = [NSMenu new];
    NSMenu *app = [[NSMenu alloc] initWithTitle:@"邻享"];
    [app addItemWithTitle:@"隐藏邻享" action:@selector(hide:) keyEquivalent:@"h"];
    [app addItemWithTitle:@"退出邻享" action:@selector(terminate:) keyEquivalent:@"q"];
    [bar setSubmenu:app forItem:[bar addItemWithTitle:@"邻享" action:NULL keyEquivalent:@""]];
    NSMenu *edit = [[NSMenu alloc] initWithTitle:@"编辑"];
    [edit addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
    [edit addItemWithTitle:@"复制" action:@selector(copy:) keyEquivalent:@"c"];
    [edit addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
    [edit addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
    [bar setSubmenu:edit forItem:[bar addItemWithTitle:@"编辑" action:NULL keyEquivalent:@""]];
    NSApplication *application = NSApplication.sharedApplication;
    [application setMainMenu:bar];
    window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 520, 370)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable
        backing:NSBackingStoreBuffered defer:NO];
    [window setTitle:@"邻享 · 房间管理"];
    [window setDelegate:self];
    NSView *body = window.contentView;
    NSImageView *icon = [[NSImageView alloc] initWithFrame:NSMakeRect(24, 292, 60, 60)];
    [icon setImage:application.applicationIconImage];
    [body addSubview:icon];
    [[self label:@"邻享 Nearcast" rect:NSMakeRect(96, 318, 388, 29)] setFont:[NSFont boldSystemFontOfSize:21]];
    [[self label:@"同网观影、音频同播与屏幕共享" rect:NSMakeRect(96, 295, 388, 20)]
        setTextColor:NSColor.secondaryLabelColor];
    [self label:@"使用方式" rect:NSMakeRect(28, 250, 76, 22)];
    mode = [[NSPopUpButton alloc] initWithFrame:NSMakeRect(116, 248, 380, 28) pullsDown:NO];
    [mode addItemWithTitle:@"创建局域网房间"];
    [mode addItemWithTitle:@"仅在本机使用"];
    [mode addItemWithTitle:@"加入其他房间"];
    [mode setTarget:self];
    [mode setAction:@selector(changed:)];
    [body addSubview:mode];
    help = [self label:@"" rect:NSMakeRect(119, 197, 368, 40)];
    [help setTextColor:NSColor.secondaryLabelColor];
    address = [[NSTextField alloc] initWithFrame:NSMakeRect(119, 204, 373, 26)];
    [address setPlaceholderString:@"例如 https://192.168.1.2:4777"];
    [body addSubview:address];
    [self label:@"打开方式" rect:NSMakeRect(28, 159, 76, 22)];
    browser = [[NSPopUpButton alloc] initWithFrame:NSMakeRect(116, 157, 380, 28) pullsDown:NO];
    [browser addItemWithTitle:@"系统默认浏览器"];
    [browser addItemWithTitle:@"Google Chrome"];
    [browser addItemWithTitle:@"Microsoft Edge"];
    [browser addItemWithTitle:@"Safari"];
    [body addSubview:browser];
    [[self label:@"分享标签页音频，建议使用已安装的 Chrome 或 Edge。关闭网页后，仍可在此重新打开或结束房间。"
        rect:NSMakeRect(119, 108, 373, 41)] setTextColor:NSColor.secondaryLabelColor];
    status = [self label:@"" rect:NSMakeRect(28, 55, 464, 44)];
    [status setSelectable:YES];
    action = [NSButton buttonWithTitle:@"创建房间" target:self action:@selector(start:)];
    [action setFrame:NSMakeRect(355, 17, 141, 34)];
    [action setKeyEquivalent:@"\r"];
    [body addSubview:action];
    stop = [NSButton buttonWithTitle:@"结束房间" target:self action:@selector(stop:)];
    [stop setFrame:NSMakeRect(220, 17, 127, 34)];
    [body addSubview:stop];
    [self changed:nil];
    [window center];
    [window makeKeyAndOrderFront:nil];
    [application activateIgnoringOtherApps:YES];
    NSString *problem = launch();
    if (problem) {
        [self notice:problem error:YES];
        [action setEnabled:NO];
    } else {
        [NSTimer scheduledTimerWithTimeInterval:0.15 target:self selector:@selector(poll:)
            userInfo:nil repeats:YES];
    }
}
- (BOOL)windowShouldClose:(NSWindow *)sender {
    [NSApplication.sharedApplication terminate:nil];
    return NO;
}
- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    if (running && mode.indexOfSelectedItem != 2 &&
        !question(@"退出并结束房间？", @"所有设备将断开，未保存的临时内容会被清空。", @"退出并结束"))
        return NSTerminateCancel;
    return NSTerminateNow;
}
- (void)applicationWillTerminate:(id)note {
    if (toChild < 0) return;
    close(toChild);
    // EOF also handles crashes. The manager's host watches its own parent PID.
    for (int i = 0; i < 40 && waitpid(manager, NULL, WNOHANG) == 0; i++) usleep(50000);
    if (waitpid(manager, NULL, WNOHANG) == 0) kill(manager, SIGTERM);
}
@end

extern int nearcastTap(void);
int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc == 2 && !strcmp(argv[1], "--mac-tap")) return nearcastTap();
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        __attribute__((objc_precise_lifetime)) RoomManager *delegate = [RoomManager new];
        [app setDelegate:delegate];
        [app run];
    }
    return 0;
}
