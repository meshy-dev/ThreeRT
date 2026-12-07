// The smallest reasonable iOS WebView shell: one UIWindowScene, one WKWebView, the app's files
// served from the bundle (web/) through a WKURLSchemeHandler on app://localhost/, the way
// Capacitor serves capacitor://localhost/. A custom scheme keeps fetch() and relative URLs
// working and gives the page an origin.
//
// Benchmark bridge: a WKUserScript installed before the page defines globalThis.__bench, whose
// mark(name, extra) posts to a WKScriptMessageHandler. Each mark prints one line,
//   [bench] <name> <ms since process start> <json extra or {}>
// to stdout (read by `xcrun simctl launch --console-pty` / `devicectl ... --console`) and to the
// unified log (`log stream`). Process start is sysctl(KERN_PROC_PID).p_starttime.

#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import <os/log.h>
#import <sys/sysctl.h>
#import <sys/time.h>

static double gProcessStartMs;

static double WallMs(void) {
  struct timeval tv;
  gettimeofday(&tv, NULL);
  return tv.tv_sec * 1e3 + tv.tv_usec / 1e3;
}

static double ProcessStartMs(void) {
  struct kinfo_proc info;
  size_t size = sizeof info;
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()};
  if (sysctl(mib, 4, &info, &size, NULL, 0) != 0 || size == 0) return WallMs();
  struct timeval start = info.kp_proc.p_starttime;
  return start.tv_sec * 1e3 + start.tv_usec / 1e3;
}

// --- files: app://localhost/<path> -> <bundle>/web/<path> ---------------------------------------

@interface BenchSchemeHandler : NSObject <WKURLSchemeHandler>
@end

@implementation BenchSchemeHandler {
  NSString *_root;
}

- (instancetype)init {
  if ((self = [super init])) _root = [NSBundle.mainBundle.bundlePath stringByAppendingPathComponent:@"web"];
  return self;
}

static NSString *MimeType(NSString *ext) {
  static NSDictionary<NSString *, NSString *> *types;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    types = @{
      @"html" : @"text/html; charset=utf-8",
      @"js" : @"text/javascript; charset=utf-8",
      @"mjs" : @"text/javascript; charset=utf-8",
      @"css" : @"text/css; charset=utf-8",
      @"json" : @"application/json",
      @"wasm" : @"application/wasm",
      @"glb" : @"model/gltf-binary",
      @"gltf" : @"model/gltf+json",
      @"bin" : @"application/octet-stream",
      @"png" : @"image/png",
      @"jpg" : @"image/jpeg",
      @"jpeg" : @"image/jpeg",
      @"webp" : @"image/webp",
      @"ktx2" : @"image/ktx2",
      @"svg" : @"image/svg+xml",
      @"mp3" : @"audio/mpeg",
      @"ogg" : @"audio/ogg",
      @"wav" : @"audio/wav",
    };
  });
  return types[ext.lowercaseString] ?: @"application/octet-stream";
}

- (void)webView:(WKWebView *)webView startURLSchemeTask:(id<WKURLSchemeTask>)task {
  NSURL *url = task.request.URL;
  NSString *path = url.path.length > 1 ? url.path : @"/index.html";
  NSString *file = [[_root stringByAppendingPathComponent:path] stringByStandardizingPath];
  NSData *data = nil;
  if ([file hasPrefix:[_root stringByAppendingString:@"/"]]) {
    data = [NSData dataWithContentsOfFile:file options:NSDataReadingMappedIfSafe error:NULL];
  }
  NSInteger status = data ? 200 : 404;
  NSDictionary *headers = @{
    @"Content-Type" : data ? MimeType(file.pathExtension) : @"text/plain",
    @"Content-Length" : [NSString stringWithFormat:@"%lu", (unsigned long)data.length],
    @"Cache-Control" : @"no-cache",
  };
  NSHTTPURLResponse *response = [[NSHTTPURLResponse alloc] initWithURL:url
                                                            statusCode:status
                                                           HTTPVersion:@"HTTP/1.1"
                                                          headerFields:headers];
  [task didReceiveResponse:response];
  if (data) [task didReceiveData:data];
  [task didFinish];
}

- (void)webView:(WKWebView *)webView stopURLSchemeTask:(id<WKURLSchemeTask>)task {
}

@end

// --- marks -----------------------------------------------------------------------------------

@interface BenchMarks : NSObject <WKScriptMessageHandler>
@end

@implementation BenchMarks

- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
  double ms = WallMs() - gProcessStartMs;
  NSDictionary *body = [message.body isKindOfClass:NSDictionary.class] ? message.body : @{};
  NSString *name = [body[@"name"] description] ?: @"?";
  NSString *extra = [body[@"extra"] isKindOfClass:NSString.class] ? body[@"extra"] : @"{}";
  NSString *line = [NSString stringWithFormat:@"[bench] %@ %.1f %@", name, ms, extra];
  printf("%s\n", line.UTF8String);
  fflush(stdout);
  os_log(OS_LOG_DEFAULT, "%{public}s", line.UTF8String);
}

@end

static NSString *const kBenchShim =
    @"globalThis.__bench = { mark(name, extra) { window.webkit.messageHandlers.bench.postMessage("
    @"{ name: String(name), extra: JSON.stringify(extra === undefined ? {} : extra) }); } };";

// --- UI ----------------------------------------------------------------------------------------

@interface WebViewController : UIViewController
@end

@implementation WebViewController

- (void)loadView {
  WKWebViewConfiguration *config = [WKWebViewConfiguration new];
  [config setURLSchemeHandler:[BenchSchemeHandler new] forURLScheme:@"app"];
  [config.userContentController addUserScript:[[WKUserScript alloc] initWithSource:kBenchShim
                                                                     injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                                                  forMainFrameOnly:YES]];
  [config.userContentController addScriptMessageHandler:[BenchMarks new] name:@"bench"];
  config.allowsInlineMediaPlayback = YES;
  config.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;

  WKWebView *webView = [[WKWebView alloc] initWithFrame:UIScreen.mainScreen.bounds configuration:config];
  webView.opaque = NO;
  webView.backgroundColor = UIColor.blackColor;
  webView.scrollView.backgroundColor = UIColor.blackColor;
  webView.scrollView.scrollEnabled = NO;
  webView.scrollView.bounces = NO;
  webView.scrollView.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
  self.view = webView;
  [webView loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:@"app://localhost/index.html"]]];
}

- (BOOL)prefersHomeIndicatorAutoHidden {
  return YES;
}

@end

@interface SceneDelegate : UIResponder <UIWindowSceneDelegate>
@property(nonatomic, strong) UIWindow *window;
@end

@implementation SceneDelegate

- (void)scene:(UIScene *)scene willConnectToSession:(UISceneSession *)session options:(UISceneConnectionOptions *)options {
  self.window = [[UIWindow alloc] initWithWindowScene:(UIWindowScene *)scene];
  self.window.backgroundColor = UIColor.blackColor;
  self.window.rootViewController = [WebViewController new];
  [self.window makeKeyAndVisible];
}

@end

@interface AppDelegate : UIResponder <UIApplicationDelegate>
@end

@implementation AppDelegate
@end

int main(int argc, char *argv[]) {
  gProcessStartMs = ProcessStartMs();
  @autoreleasepool {
    return UIApplicationMain(argc, argv, nil, NSStringFromClass(AppDelegate.class));
  }
}
