// ThreeRT for iOS: the app shell around the core (libthreert.a, mobile/host).
//
// One full-screen view whose layer is a CAMetalLayer (wgpu draws into it), the display's vsync
// (CADisplayLink → threert_frame), touches (→ threert_pointer, CSS px), the system keyboard
// (a hidden UITextView → threert_text, IME composition included), and the app's lifecycle.
// Everything else (the page, the runtime, WebGPU) is the core's.
//
// The same binary is every app: what it runs is the bundle next to it (Resources/app/app.js),
// or a dev server's when started with `-url http://<host>:<port>/` or opened as
// `threert://<host>:<port>/`.
#import <UIKit/UIKit.h>
#import <QuartzCore/CAMetalLayer.h>
#import <os/log.h>
#include <stdatomic.h>

// ------------------------------------------------------------------------------------------ core

typedef struct {
  void *ctx;
  void (*wake)(void *);
  void (*schedule)(void *, double);
  void (*frames)(void *, bool);
  void (*keyboard)(void *, int);
  void (*log)(void *, int, const char *);
  void (*open_url)(void *, const char *);
  void (*haptic)(void *, int);
} ThreertCallbacks;

bool threert_start(const char *config, const ThreertCallbacks *callbacks);
void threert_surface(void *layer, uint32_t width, uint32_t height, double scale, const double *safe);
void threert_surface_lost(void);
void threert_frame(double t_ms);
void threert_wake(void);
void threert_pointer(int kind, int64_t id, double x, double y, double pressure, int kind_of, int button, int buttons);
void threert_text(int kind, const char *text);
void threert_key(bool down, const char *key, const char *code, uint32_t mods, bool repeat);
void threert_lifecycle(int state);
void threert_memory_warning(void);
void threert_keyboard(double height);
void threert_open(const char *url);
void threert_reload(void);
bool threert_is_dev(void);

static os_log_t g_log;

// ---------------------------------------------------------------------------------- the keyboard

/// The system keyboard, through a hidden UITextView that always holds a zero-width space: what
/// the keyboard does to that text (insert, delete it, mark text while composing) is turned into
/// commit / compose / backspace / enter events. (The approach is Pocket Lody's iOS host's.)
@interface ThreeKeyboard : NSObject <UITextViewDelegate>
@property(nonatomic, strong) UITextView *view;
- (void)open:(int)kind;
- (void)close;
@end

static NSString *const kSentinel = @"​";

@implementation ThreeKeyboard {
  NSString *_committed; // what was sent since the last reset (sentinel stripped)
  NSString *_marked;    // the composition being shown
  BOOL _updating;
  BOOL _resetPending;
}

- (instancetype)initInView:(UIView *)parent {
  if ((self = [super init])) {
    _view = [[UITextView alloc] initWithFrame:CGRectMake(-100, -100, 10, 10)];
    _view.delegate = self;
    _view.autocorrectionType = UITextAutocorrectionTypeNo;
    _view.autocapitalizationType = UITextAutocapitalizationTypeNone;
    _view.spellCheckingType = UITextSpellCheckingTypeNo;
    _view.smartQuotesType = UITextSmartQuotesTypeNo;
    _view.smartDashesType = UITextSmartDashesTypeNo;
    _view.alpha = 0.01;
    _view.textColor = UIColor.clearColor;
    _view.backgroundColor = UIColor.clearColor;
    _view.tintColor = UIColor.clearColor;
    _view.inputAssistantItem.leadingBarButtonGroups = @[];
    _view.inputAssistantItem.trailingBarButtonGroups = @[];
    [parent addSubview:_view];
    _committed = @"";
    _marked = @"";
  }
  return self;
}

- (void)reset {
  _updating = YES;
  _view.text = kSentinel;
  UITextPosition *end = _view.endOfDocument;
  _view.selectedTextRange = [_view textRangeFromPosition:end toPosition:end];
  _updating = NO;
  _committed = @"";
  _resetPending = NO;
}

- (void)open:(int)kind {
  switch (kind) {
    case 1: _view.keyboardType = UIKeyboardTypeDecimalPad; break;
    case 2: _view.keyboardType = UIKeyboardTypeURL; break;
    case 3: _view.keyboardType = UIKeyboardTypeEmailAddress; break;
    case 4: _view.keyboardType = UIKeyboardTypeWebSearch; break;
    default: _view.keyboardType = UIKeyboardTypeDefault; break;
  }
  _view.returnKeyType = kind == 4 ? UIReturnKeySearch : UIReturnKeyDefault;
  _marked = @"";
  [self reset];
  if (_view.isFirstResponder) [_view reloadInputViews];
  else [_view becomeFirstResponder];
}

- (void)close {
  if (_marked.length) { threert_text(2, ""); _marked = @""; }
  [_view resignFirstResponder];
}

static NSString *strip(NSString *s) { return [s stringByReplacingOccurrencesOfString:kSentinel withString:@""]; }

/// `now` (sentinel stripped) against what was already sent: backspaces for what went, commits
/// (Enter for newlines) for what came.
- (void)diff:(NSString *)now {
  NSUInteger common = 0, a = _committed.length, b = now.length;
  while (common < a && common < b && [_committed characterAtIndex:common] == [now characterAtIndex:common]) common++;
  // step back to a composed-character boundary
  if (common > 0 && common < b) common = [now rangeOfComposedCharacterSequenceAtIndex:common].location;
  NSString *gone = [_committed substringFromIndex:MIN(common, a)];
  __block NSUInteger n = 0;
  [gone enumerateSubstringsInRange:NSMakeRange(0, gone.length) options:NSStringEnumerationByComposedCharacterSequences usingBlock:^(NSString *s, NSRange r, NSRange e, BOOL *stop) { n++; }];
  for (NSUInteger i = 0; i < n; i++) threert_text(3, "");
  NSString *added = [now substringFromIndex:MIN(common, b)];
  NSArray<NSString *> *lines = [added componentsSeparatedByString:@"\n"];
  for (NSUInteger i = 0; i < lines.count; i++) {
    if (lines[i].length) threert_text(0, lines[i].UTF8String);
    if (i + 1 < lines.count) threert_text(4, "");
  }
  _committed = now;
}

- (void)sync {
  if (_updating) return;
  UITextRange *marked = _view.markedTextRange;
  NSString *m = marked && !marked.isEmpty ? [_view textInRange:marked] : nil;
  if (m.length) {
    // text UIKit already finalised before the composition (a partial pinyin pick)
    UITextRange *before = [_view textRangeFromPosition:_view.beginningOfDocument toPosition:marked.start];
    NSString *prefix = strip([_view textInRange:before] ?: @"");
    if (![prefix isEqualToString:_committed]) [self diff:prefix];
    if (![m isEqualToString:_marked]) { _marked = m; threert_text(1, m.UTF8String); }
    return;
  }
  NSString *raw = _view.text ?: @"";
  if (raw.length == 0) {
    // the sentinel itself was deleted: a backspace on an empty composition
    if (_marked.length) { _marked = @""; threert_text(2, ""); }
    else threert_text(3, "");
    [self scheduleReset];
    return;
  }
  NSString *now = strip(raw);
  BOOL wasComposing = _marked.length > 0;
  if (![now isEqualToString:_committed]) [self diff:now];
  else if (wasComposing) threert_text(2, ""); // composition cancelled
  _marked = @"";
  if (now.length || ![raw isEqualToString:kSentinel]) [self scheduleReset];
}

/// Never change the text inside UIKit's own callback: after it returns.
- (void)scheduleReset {
  if (_resetPending) return;
  _resetPending = YES;
  dispatch_async(dispatch_get_main_queue(), ^{
    if (self->_view.markedTextRange && !self->_view.markedTextRange.isEmpty) { self->_resetPending = NO; return; }
    [self reset];
  });
}

- (void)textViewDidChange:(UITextView *)textView { [self sync]; }
- (void)textViewDidChangeSelection:(UITextView *)textView { [self sync]; }
@end

// -------------------------------------------------------------------------------- the Metal view

@interface ThreeView : UIView
@end

@implementation ThreeView {
  NSMutableDictionary<NSValue *, NSNumber *> *_ids;
  int64_t _next;
}
+ (Class)layerClass { return [CAMetalLayer class]; }

- (instancetype)initWithFrame:(CGRect)frame {
  if ((self = [super initWithFrame:frame])) {
    self.multipleTouchEnabled = YES;
    self.backgroundColor = UIColor.blackColor;
    self.layer.opaque = YES;
    _ids = [NSMutableDictionary dictionary];
    _next = 1;
  }
  return self;
}

- (void)reportSurface {
  CGFloat scale = self.window.screen.nativeScale ?: UIScreen.mainScreen.nativeScale;
  self.contentScaleFactor = scale;
  CAMetalLayer *layer = (CAMetalLayer *)self.layer;
  layer.contentsScale = scale;
  CGSize size = self.bounds.size;
  if (size.width < 1 || size.height < 1) return;
  UIEdgeInsets s = self.safeAreaInsets;
  double safe[4] = {s.top, s.right, s.bottom, s.left};
  threert_surface((__bridge void *)layer, (uint32_t)lround(size.width * scale), (uint32_t)lround(size.height * scale), scale, safe);
}

- (void)layoutSubviews {
  [super layoutSubviews];
  [self reportSurface];
}
- (void)safeAreaInsetsDidChange {
  [super safeAreaInsetsDidChange];
  [self reportSurface];
}

- (void)touches:(NSSet<UITouch *> *)touches kind:(int)kind {
  for (UITouch *t in touches) {
    NSValue *key = [NSValue valueWithNonretainedObject:t];
    NSNumber *idn = _ids[key];
    if (!idn) { idn = @(_next++); _ids[key] = idn; }
    CGPoint p = [t locationInView:self];
    double force = t.maximumPossibleForce > 0 ? t.force / t.maximumPossibleForce : 0.5;
    int type = t.type == UITouchTypePencil ? 2 : t.type == UITouchTypeIndirectPointer ? 1 : 0;
    threert_pointer(kind, idn.longLongValue, p.x, p.y, force, type, 0, kind >= 2 ? 0 : 1);
    if (kind >= 2) [_ids removeObjectForKey:key];
  }
}
- (void)touchesBegan:(NSSet<UITouch *> *)t withEvent:(UIEvent *)e { [self touches:t kind:0]; }
- (void)touchesMoved:(NSSet<UITouch *> *)t withEvent:(UIEvent *)e { [self touches:t kind:1]; }
- (void)touchesEnded:(NSSet<UITouch *> *)t withEvent:(UIEvent *)e { [self touches:t kind:2]; }
- (void)touchesCancelled:(NSSet<UITouch *> *)t withEvent:(UIEvent *)e { [self touches:t kind:3]; }

// a hardware keyboard (iPad, simulator)
- (BOOL)canBecomeFirstResponder { return YES; }
static void pressKeys(NSSet<UIPress *> *presses, bool down) {
  for (UIPress *p in presses) {
    UIKey *k = p.key;
    if (!k) continue;
    uint32_t mods = (k.modifierFlags & UIKeyModifierCommand ? 1 : 0) | (k.modifierFlags & UIKeyModifierControl ? 2 : 0) |
                    (k.modifierFlags & UIKeyModifierAlternate ? 4 : 0) | (k.modifierFlags & UIKeyModifierShift ? 8 : 0);
    NSString *name = k.charactersIgnoringModifiers;
    switch (k.keyCode) {
      case UIKeyboardHIDUsageKeyboardReturnOrEnter: name = @"Enter"; break;
      case UIKeyboardHIDUsageKeyboardDeleteOrBackspace: name = @"Backspace"; break;
      case UIKeyboardHIDUsageKeyboardEscape: name = @"Escape"; break;
      case UIKeyboardHIDUsageKeyboardTab: name = @"Tab"; break;
      case UIKeyboardHIDUsageKeyboardLeftArrow: name = @"ArrowLeft"; break;
      case UIKeyboardHIDUsageKeyboardRightArrow: name = @"ArrowRight"; break;
      case UIKeyboardHIDUsageKeyboardUpArrow: name = @"ArrowUp"; break;
      case UIKeyboardHIDUsageKeyboardDownArrow: name = @"ArrowDown"; break;
      case UIKeyboardHIDUsageKeyboardSpacebar: name = @" "; break;
      default: break;
    }
    threert_key(down, name.UTF8String ?: "", "", mods, false);
  }
}
- (void)pressesBegan:(NSSet<UIPress *> *)presses withEvent:(UIPressesEvent *)event { pressKeys(presses, true); }
- (void)pressesEnded:(NSSet<UIPress *> *)presses withEvent:(UIPressesEvent *)event { pressKeys(presses, false); }
@end

// -------------------------------------------------------------------------- the view controller

@interface ThreeController : UIViewController
@end
static BOOL g_menuOpen;

@implementation ThreeController
- (void)loadView {
  self.view = [[ThreeView alloc] initWithFrame:UIScreen.mainScreen.bounds];
  // the dev menu: a three-finger long press (or a shake), on a dev server's page or in ThreeRT Go
  UILongPressGestureRecognizer *g = [[UILongPressGestureRecognizer alloc] initWithTarget:self action:@selector(menuGesture:)];
  g.numberOfTouchesRequired = 3;
  g.minimumPressDuration = 0.6;
  g.cancelsTouchesInView = NO;
  g.delaysTouchesEnded = NO;
  [self.view addGestureRecognizer:g];
}
- (void)menuGesture:(UILongPressGestureRecognizer *)g {
  if (g.state == UIGestureRecognizerStateBegan) [self showDevMenu];
}
- (void)motionEnded:(UIEventSubtype)motion withEvent:(UIEvent *)event {
  if (motion == UIEventSubtypeMotionShake) [self showDevMenu];
}
- (void)showDevMenu {
  BOOL go = [NSBundle.mainBundle.infoDictionary[@"ThreeRTGo"] boolValue];
  if (g_menuOpen || (!go && !threert_is_dev())) return;
  g_menuOpen = YES;
  UIAlertController *a = [UIAlertController alertControllerWithTitle:@"ThreeRT" message:nil preferredStyle:UIAlertControllerStyleActionSheet];
  [a addAction:[UIAlertAction actionWithTitle:@"Reload" style:UIAlertActionStyleDefault handler:^(UIAlertAction *x) { g_menuOpen = NO; threert_reload(); }]];
  if (go) [a addAction:[UIAlertAction actionWithTitle:@"Back to ThreeRT Go" style:UIAlertActionStyleDefault handler:^(UIAlertAction *x) { g_menuOpen = NO; threert_open(NULL); }]];
  [a addAction:[UIAlertAction actionWithTitle:@"Cancel" style:UIAlertActionStyleCancel handler:^(UIAlertAction *x) { g_menuOpen = NO; }]];
  a.popoverPresentationController.sourceView = self.view;
  a.popoverPresentationController.sourceRect = CGRectMake(CGRectGetMidX(self.view.bounds), CGRectGetMidY(self.view.bounds), 1, 1);
  [self presentViewController:a animated:YES completion:nil];
}
- (BOOL)prefersStatusBarHidden { return YES; }
- (BOOL)prefersHomeIndicatorAutoHidden { return YES; }
- (UIRectEdge)preferredScreenEdgesDeferringSystemGestures { return UIRectEdgeAll; }
- (void)viewDidAppear:(BOOL)animated { [super viewDidAppear:animated]; [self.view becomeFirstResponder]; }
- (void)viewDidLoad {
  [super viewDidLoad];
  NSNotificationCenter *nc = NSNotificationCenter.defaultCenter;
  [nc addObserver:self selector:@selector(keyboardFrame:) name:UIKeyboardWillChangeFrameNotification object:nil];
  [nc addObserver:self selector:@selector(keyboardHidden:) name:UIKeyboardWillHideNotification object:nil];
}
/// how much of the view the keyboard covers, in points (= CSS px)
- (void)keyboardFrame:(NSNotification *)n {
  CGRect end = [self.view convertRect:[n.userInfo[UIKeyboardFrameEndUserInfoKey] CGRectValue] fromView:nil];
  threert_keyboard(MAX(0, CGRectGetMaxY(self.view.bounds) - CGRectGetMinY(end)));
}
- (void)keyboardHidden:(NSNotification *)n { threert_keyboard(0); }
@end

// --------------------------------------------------------------------------------- the delegates

/// The app: the core, its callbacks, vsync and the timer. The window is the scene's (iOS 27
/// requires the scene lifecycle).
@interface ThreeApp : UIResponder <UIApplicationDelegate>
@end

@interface ThreeScene : UIResponder <UIWindowSceneDelegate>
@property(nonatomic, strong) UIWindow *window;
@end

static CADisplayLink *g_link;
static dispatch_source_t g_timer;
static ThreeKeyboard *g_keyboard;
static atomic_bool g_wakePending;
static NSString *g_config;

static void cb_wake(void *ctx) {
  bool expected = false;
  if (!atomic_compare_exchange_strong(&g_wakePending, &expected, true)) return;
  dispatch_async(dispatch_get_main_queue(), ^{
    atomic_store(&g_wakePending, false);
    threert_wake();
  });
}
static void cb_schedule(void *ctx, double ms) {
  if (ms < 0) { dispatch_source_set_timer(g_timer, DISPATCH_TIME_FOREVER, DISPATCH_TIME_FOREVER, 0); return; }
  dispatch_source_set_timer(g_timer, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(ms * NSEC_PER_MSEC)), DISPATCH_TIME_FOREVER, NSEC_PER_MSEC);
}
static void cb_frames(void *ctx, bool on) { g_link.paused = !on; }
static void cb_keyboard(void *ctx, int kind) {
  if (kind < 0) [g_keyboard close];
  else [g_keyboard open:kind];
}
static void cb_log(void *ctx, int level, const char *msg) {
  os_log_type_t t = level >= 3 ? OS_LOG_TYPE_ERROR : level == 2 ? OS_LOG_TYPE_DEFAULT : OS_LOG_TYPE_INFO;
  os_log_with_type(g_log, t, "%{public}s", msg);
  fprintf(stderr, "%s\n", msg);
}
static void cb_open_url(void *ctx, const char *url) {
  NSURL *u = [NSURL URLWithString:@(url)];
  if (u) [UIApplication.sharedApplication openURL:u options:@{} completionHandler:nil];
}
static void cb_haptic(void *ctx, int kind) {
  if (kind <= 2) {
    UIImpactFeedbackStyle s = kind == 0 ? UIImpactFeedbackStyleLight : kind == 1 ? UIImpactFeedbackStyleMedium : UIImpactFeedbackStyleHeavy;
    [[[UIImpactFeedbackGenerator alloc] initWithStyle:s] impactOccurred];
  } else if (kind == 3) {
    [[UISelectionFeedbackGenerator new] selectionChanged];
  } else {
    UINotificationFeedbackType t = kind == 4 ? UINotificationFeedbackTypeSuccess : kind == 5 ? UINotificationFeedbackTypeWarning : UINotificationFeedbackTypeError;
    [[UINotificationFeedbackGenerator new] notificationOccurred:t];
  }
}

static NSString *argument(NSString *name) {
  NSArray<NSString *> *args = NSProcessInfo.processInfo.arguments;
  NSUInteger i = [args indexOfObject:name];
  return i != NSNotFound && i + 1 < args.count ? args[i + 1] : nil;
}

/// `threert://192.168.1.5:8081/` (the QR code `threert dev` prints) → `http://192.168.1.5:8081/`
static NSString *devURL(NSURL *u) {
  if (![u.scheme isEqualToString:@"threert"] || !u.host) return nil;
  return [NSString stringWithFormat:@"http://%@%@/", u.host, u.port ? [NSString stringWithFormat:@":%@", u.port] : @""];
}

@interface ThreeTicker : NSObject
@end
@implementation ThreeTicker
- (void)tick:(CADisplayLink *)link { threert_frame(link.timestamp * 1000.0); }
@end
static ThreeTicker *g_ticker;

@implementation ThreeApp
- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)options {
  g_log = os_log_create("dev.threert", "app");
  g_timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
  dispatch_source_set_event_handler(g_timer, ^{ threert_wake(); });
  dispatch_source_set_timer(g_timer, DISPATCH_TIME_FOREVER, DISPATCH_TIME_FOREVER, 0);
  dispatch_resume(g_timer);
  return YES;
}
- (UISceneConfiguration *)application:(UIApplication *)application configurationForConnectingSceneSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
  UISceneConfiguration *c = [[UISceneConfiguration alloc] initWithName:@"Default" sessionRole:session.role];
  c.delegateClass = [ThreeScene class];
  return c;
}
- (void)applicationDidReceiveMemoryWarning:(UIApplication *)application { threert_memory_warning(); }
@end

@implementation ThreeScene
- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
  UIWindowScene *ws = (UIWindowScene *)scene;
  NSBundle *b = NSBundle.mainBundle;
  NSDictionary *info = b.infoDictionary;
  NSString *res = b.resourcePath;
  NSString *data = [NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject stringByAppendingPathComponent:@"threert"];
  [NSFileManager.defaultManager createDirectoryAtPath:data withIntermediateDirectories:YES attributes:nil error:nil];
  NSString *url = argument(@"-url") ?: info[@"ThreeRTDevURL"];
  for (UIOpenURLContext *ctx in options.URLContexts) url = devURL(ctx.URL) ?: url;
  double fps = [(argument(@"-fps") ?: info[@"ThreeRTFPS"] ?: @60) doubleValue];
  BOOL bench = [argument(@"-bench") boolValue] || [info[@"ThreeRTBench"] boolValue];
  NSDictionary *config = @{
    @"platform" : @"ios",
    @"osVersion" : UIDevice.currentDevice.systemVersion,
    @"lang" : NSLocale.preferredLanguages.firstObject ?: @"en-US",
    @"bundle" : [res stringByAppendingPathComponent:@"app"],
    @"runtime" : [res stringByAppendingPathComponent:@"runtime.js"],
    @"data" : data,
    @"url" : url ?: @"",
    @"title" : info[@"CFBundleDisplayName"] ?: info[@"CFBundleName"] ?: @"ThreeRT",
    @"fps" : @(fps),
    @"bench" : @(bench),
    @"width" : @(lround(ws.screen.bounds.size.width * ws.screen.nativeScale)),
    @"height" : @(lround(ws.screen.bounds.size.height * ws.screen.nativeScale)),
    @"scale" : @(ws.screen.nativeScale),
  };
  NSData *json = [NSJSONSerialization dataWithJSONObject:config options:0 error:nil];
  g_config = [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];

  self.window = [[UIWindow alloc] initWithWindowScene:ws];
  ThreeController *vc = [ThreeController new];
  self.window.rootViewController = vc;
  self.window.backgroundColor = UIColor.blackColor;
  g_keyboard = [[ThreeKeyboard alloc] initInView:vc.view];

  g_ticker = [ThreeTicker new];
  g_link = [ws.screen displayLinkWithTarget:g_ticker selector:@selector(tick:)];
  float maxRate = (float)ws.screen.maximumFramesPerSecond;
  float want = MIN((float)fps, maxRate);
  g_link.preferredFrameRateRange = CAFrameRateRangeMake(MIN(want, 60), want, want);
  g_link.paused = YES;
  [g_link addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];

  ThreertCallbacks callbacks = {NULL, cb_wake, cb_schedule, cb_frames, cb_keyboard, cb_log, cb_open_url, cb_haptic};
  threert_start(g_config.UTF8String, &callbacks);
  [self.window makeKeyAndVisible];
}
- (void)scene:(UIScene *)scene openURLContexts:(NSSet<UIOpenURLContext *> *)contexts {
  for (UIOpenURLContext *ctx in contexts) {
    NSString *dev = devURL(ctx.URL);
    if (dev) threert_open(dev.UTF8String);
  }
}
- (void)sceneDidBecomeActive:(UIScene *)scene { threert_lifecycle(0); }
- (void)sceneWillResignActive:(UIScene *)scene { threert_lifecycle(1); }
- (void)sceneDidEnterBackground:(UIScene *)scene { threert_lifecycle(2); }
- (void)sceneWillEnterForeground:(UIScene *)scene { threert_lifecycle(1); }
@end

#include <sys/sysctl.h>
/// ms since the OS started this process (the [bench] clock)
static double process_age_ms(void) {
  struct kinfo_proc info;
  size_t size = sizeof(info);
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()};
  if (sysctl(mib, 4, &info, &size, NULL, 0) != 0) return 0;
  struct timeval st = info.kp_proc.p_starttime, now;
  gettimeofday(&now, NULL);
  return (now.tv_sec - st.tv_sec) * 1000.0 + (now.tv_usec - st.tv_usec) / 1000.0;
}

int main(int argc, char *argv[]) {
  @autoreleasepool {
    if ([NSProcessInfo.processInfo.arguments containsObject:@"-bench"] || [NSBundle.mainBundle.infoDictionary[@"ThreeRTBench"] boolValue])
      fprintf(stderr, "[bench] main %.1f {}\n", process_age_ms());
    return UIApplicationMain(argc, argv, nil, NSStringFromClass([ThreeApp class]));
  }
}
