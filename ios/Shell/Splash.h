// The splash of an app with one game: ios/Shell/Shell.m, and iphone/Game for a ray traced one.
#import <UIKit/UIKit.h>

/**
 * What shows until the game's first frame, from threert.json's splash (as
 * android/app/.../Splash.java): by default the ThreeRT mark turning as it does
 * at the end of threert.dev (MarkShape.h; Mark.java has the same drawing);
 * otherwise the publisher's image on their colour, or only the colour.
 */
@interface SplashView : UIView
/** app.json's splash: nil or "threert" for the mark, else {image, background, fit}. It starts. */
- (void)splash:(nullable id)splash;
- (void)image:(nonnull UIImage *)image;
- (void)start;
- (void)stop;
@end
