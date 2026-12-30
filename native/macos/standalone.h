// Windows cross-build only. Minimal declarations of the public macOS methods
// used by Nearcast.m, for the 64-bit Objective-C ABI. Xcode uses Cocoa.h.
typedef unsigned long NSUInteger;
typedef long NSInteger;
#ifdef __arm64__
typedef _Bool BOOL;
#else
typedef signed char BOOL;
#endif
#define YES ((BOOL)1)
#define NO ((BOOL)0)
#define nil ((id)0)
typedef struct { double x, y; } NSPoint;
typedef struct { double width, height; } NSSize;
typedef struct { NSPoint origin; NSSize size; } NSRect;
#define NSMakeRect(x, y, w, h) ((NSRect){{(x), (y)}, {(w), (h)}})
typedef NSUInteger NSApplicationTerminateReply;
enum {
    NSApplicationActivationPolicyRegular = 0,
    NSWindowStyleMaskTitled = 1, NSWindowStyleMaskClosable = 2,
    NSWindowStyleMaskMiniaturizable = 4, NSBackingStoreBuffered = 2,
    NSBezelStyleRounded = 1, NSAlertFirstButtonReturn = 1000,
    NSTerminateNow = 1, NSTerminateCancel = 0
};
@protocol NSApplicationDelegate @end
@protocol NSWindowDelegate @end
__attribute__((objc_root_class))
@interface NSObject { Class isa; }
+ (instancetype)alloc;
+ (instancetype)new;
+ (Class)class;
- (instancetype)init;
- (BOOL)isEqual:(id)object;
- (BOOL)isKindOfClass:(Class)classObject;
- (BOOL)respondsToSelector:(SEL)selector;
@end
@interface NSString : NSObject
+ (instancetype)stringWithUTF8String:(const char *)bytes;
+ (instancetype)stringWithFormat:(NSString *)format, ...;
- (const char *)UTF8String __attribute__((objc_returns_inner_pointer));
- (const char *)fileSystemRepresentation __attribute__((objc_returns_inner_pointer));
- (NSString *)lowercaseString;
- (NSUInteger)length;
- (BOOL)isEqualToString:(NSString *)other;
@end
extern Class NSClassFromString(NSString *name);
extern unsigned long CFGetTypeID(const void *value);
extern unsigned long CFBooleanGetTypeID(void);
@interface NSUUID : NSObject
+ (instancetype)UUID;
- (NSString *)UUIDString;
@end
@interface NSNumber : NSObject
+ (NSNumber *)numberWithUnsignedInt:(unsigned int)value;
+ (NSNumber *)numberWithBool:(BOOL)value;
- (const char *)objCType;
- (double)doubleValue;
@end
@interface NSArray : NSObject
+ (instancetype)arrayWithObjects:(const id [])objects count:(NSUInteger)count;
- (NSUInteger)count;
- (id)objectAtIndexedSubscript:(NSUInteger)index;
- (BOOL)containsObject:(id)object;
@end
@interface NSDictionary : NSObject
+ (instancetype)dictionaryWithObjects:(const id [])objects forKeys:(const id [])keys count:(NSUInteger)count;
- (id)objectForKeyedSubscript:(id)key;
- (NSUInteger)count;
@end
@interface NSData : NSObject
+ (instancetype)dataWithBytes:(const void *)bytes length:(NSUInteger)count;
- (const void *)bytes;
- (NSUInteger)length;
- (NSString *)base64EncodedStringWithOptions:(NSUInteger)options;
@end
@interface NSJSONSerialization : NSObject
+ (id)JSONObjectWithData:(NSData *)data options:(NSUInteger)options error:(id *)error;
@end
@interface NSURL : NSObject
+ (instancetype)URLWithString:(NSString *)url;
@end
@interface NSWorkspace : NSObject
+ (instancetype)sharedWorkspace;
- (NSArray *)URLsForApplicationsToOpenURL:(NSURL *)url;
@end
@interface NSRunningApplication : NSObject
+ (instancetype)runningApplicationWithProcessIdentifier:(int)pid;
- (BOOL)isTerminated;
- (NSInteger)activationPolicy;
- (NSString *)localizedName;
- (NSString *)bundleIdentifier;
- (NSURL *)bundleURL;
@end
extern NSString *NSHomeDirectory(void);
@interface NSBundle : NSObject
+ (NSBundle *)mainBundle;
- (NSString *)resourcePath;
@end
@interface NSColor : NSObject
+ (instancetype)secondaryLabelColor;
+ (instancetype)labelColor;
+ (instancetype)systemRedColor;
+ (instancetype)systemGreenColor;
@end
@interface NSFont : NSObject
+ (instancetype)boldSystemFontOfSize:(double)size;
+ (instancetype)systemFontOfSize:(double)size;
@end
@interface NSImage : NSObject @end
@interface NSView : NSObject
- (instancetype)initWithFrame:(NSRect)frame;
- (void)setFrame:(NSRect)frame;
- (void)addSubview:(NSView *)child;
- (void)setHidden:(BOOL)hidden;
@end
@interface NSImageView : NSView
- (void)setImage:(NSImage *)image;
@end
@interface NSControl : NSView
- (void)setTarget:(id)target;
- (void)setAction:(SEL)action;
- (void)setFont:(NSFont *)font;
- (void)setStringValue:(NSString *)value;
- (NSString *)stringValue;
- (void)setEnabled:(BOOL)enabled;
@end
@interface NSTextField : NSControl
+ (instancetype)wrappingLabelWithString:(NSString *)value;
- (void)setPlaceholderString:(NSString *)value;
- (void)setTextColor:(NSColor *)color;
- (void)setSelectable:(BOOL)flag;
@end
@interface NSButton : NSControl
+ (instancetype)buttonWithTitle:(NSString *)title target:(id)target action:(SEL)selector;
- (void)setTitle:(NSString *)title;
- (void)setKeyEquivalent:(NSString *)key;
- (void)setBezelStyle:(NSUInteger)style;
@end
@interface NSPopUpButton : NSButton
- (instancetype)initWithFrame:(NSRect)frame pullsDown:(BOOL)flag;
- (void)addItemWithTitle:(NSString *)title;
- (void)removeAllItems;
- (NSInteger)indexOfSelectedItem;
@end
@interface NSWindow : NSObject
- (instancetype)initWithContentRect:(NSRect)frame styleMask:(NSUInteger)style
                            backing:(NSUInteger)backing defer:(BOOL)defer;
- (void)setDelegate:(id)delegate;
- (void)setTitle:(NSString *)title;
- (NSView *)contentView;
- (void)center;
- (void)makeKeyAndOrderFront:(id)sender;
- (BOOL)makeFirstResponder:(id)responder;
@end
@interface NSAlert : NSObject
- (void)setMessageText:(NSString *)text;
- (void)setInformativeText:(NSString *)text;
- (NSButton *)addButtonWithTitle:(NSString *)title;
- (NSInteger)runModal;
@end
@interface NSMenuItem : NSObject @end
@interface NSMenu : NSObject
- (instancetype)initWithTitle:(NSString *)title;
- (NSMenuItem *)addItemWithTitle:(NSString *)title action:(SEL)action keyEquivalent:(NSString *)key;
- (void)setSubmenu:(NSMenu *)menu forItem:(NSMenuItem *)item;
@end
@interface NSApplication : NSObject
+ (NSApplication *)sharedApplication;
- (BOOL)setActivationPolicy:(NSInteger)policy;
- (void)setDelegate:(id)delegate;
- (void)setMainMenu:(NSMenu *)menu;
- (NSImage *)applicationIconImage;
- (void)activateIgnoringOtherApps:(BOOL)flag;
- (void)run;
- (void)terminate:(id)sender;
@end
@interface NSTimer : NSObject
+ (NSTimer *)timerWithTimeInterval:(double)delay target:(id)target
                           selector:(SEL)selector userInfo:(id)info repeats:(BOOL)repeats;
+ (NSTimer *)scheduledTimerWithTimeInterval:(double)delay target:(id)target
                                selector:(SEL)selector userInfo:(id)info repeats:(BOOL)repeats;
- (void)invalidate;
@end
extern NSString * const NSRunLoopCommonModes;
@interface NSRunLoop : NSObject
+ (NSRunLoop *)mainRunLoop;
- (void)addTimer:(NSTimer *)timer forMode:(NSString *)mode;
@end
