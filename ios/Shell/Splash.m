#import "Splash.h"
#import "MarkShape.h"

/** #rrggbb, or nil. */
static UIColor *Hex(id value) {
    if (![value isKindOfClass:NSString.class] || [value length] != 7 || ![value hasPrefix:@"#"]) return nil;
    unsigned rgb = 0;
    if (![[NSScanner scannerWithString:[value substringFromIndex:1]] scanHexInt:&rgb]) return nil;
    return [UIColor colorWithRed:((rgb >> 16) & 255) / 255.0 green:((rgb >> 8) & 255) / 255.0 blue:(rgb & 255) / 255.0 alpha:1];
}

static CGFloat Ease(CGFloat t) { return t < 0.5 ? 4 * t * t * t : 1 - pow(-2 * t + 2, 3) / 2; }
static CGFloat Clamp(CGFloat t) { return MAX(0, MIN(1, t)); }

/** The triangle inscribed in the mesh whose corners have each gone u of the way along their edge. */
static CGPathRef Inscribed(CGFloat u, CGFloat *length) {
    CGMutablePathRef path = CGPathCreateMutable();
    CGPoint p[3];
    for (int k = 0; k < 3; k++) {
        CGFloat s = fmod(k + u, 3);
        int i = (int)s;
        CGFloat f = s - i;
        const CGFloat *a = MarkMesh[i], *b = MarkMesh[(i + 1) % 3];
        p[k] = CGPointMake(a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f);
    }
    CGPathAddLines(path, NULL, p, 3);
    CGPathCloseSubpath(path);
    if (length) *length = hypot(p[1].x - p[0].x, p[1].y - p[0].y) + hypot(p[2].x - p[1].x, p[2].y - p[1].y) + hypot(p[0].x - p[2].x, p[0].y - p[2].y);
    return path;
}

@implementation SplashView {
    BOOL _mark, _cover;
    UIImage *_image;
    CADisplayLink *_link;
    CFTimeInterval _since;
    CGGradientRef _light;
}

- (instancetype)initWithFrame:(CGRect)frame {
    if (!(self = [super initWithFrame:frame])) return nil;
    self.userInteractionEnabled = NO;
    self.contentMode = UIViewContentModeRedraw;
    CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
    CGFloat stops[] = {MARK_EMBER, 1, MARK_TUNGSTEN, 1, MARK_FILAMENT, 1};
    CGFloat at[] = {0, 0.5, 1};
    _light = CGGradientCreateWithColorComponents(rgb, stops, at, 3);
    CGColorSpaceRelease(rgb);
    self.backgroundColor = UIColor.blackColor;
    return self;
}

- (void)dealloc { CGGradientRelease(_light); }

- (void)splash:(id)splash {
    BOOL custom = [splash isKindOfClass:NSDictionary.class];
    _mark = !custom;
    _cover = custom && [splash[@"fit"] isEqual:@"cover"];
    self.backgroundColor = custom ? (Hex(splash[@"background"]) ?: UIColor.blackColor) : [UIColor colorWithRed:10 / 255.0 green:13 / 255.0 blue:18 / 255.0 alpha:1];
    [self setNeedsDisplay];
    [self start];
}

- (void)image:(UIImage *)image { _image = image; [self setNeedsDisplay]; }

- (void)start {
    if (_link || !_mark || UIAccessibilityIsReduceMotionEnabled()) return;
    _since = CACurrentMediaTime();
    _link = [CADisplayLink displayLinkWithTarget:self selector:@selector(setNeedsDisplay)];
    [_link addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
}

- (void)stop { [_link invalidate]; _link = nil; }

- (void)drawRect:(CGRect)rect {
    CGSize size = self.bounds.size;
    if (_image) {
        CGSize i = _image.size;
        CGFloat k = _cover ? MAX(size.width / i.width, size.height / i.height) : MIN(size.width / i.width, size.height / i.height);
        [_image drawInRect:CGRectMake((size.width - i.width * k) / 2, (size.height - i.height * k) / 2, i.width * k, i.height * k)];
        return;
    }
    if (!_mark) return;
    // The game's 16:9 box, as on Android: the mark is 150 of its 540 lines.
    CGFloat w = MIN(size.width, size.height * 16 / 9), side = w * 150 / 960;
    CGContextRef c = UIGraphicsGetCurrentContext();
    CGContextTranslateCTM(c, (size.width - side) / 2, (size.height - side) / 2);
    CGContextScaleCTM(c, side / 64, side / 64);
    CGContextSetLineJoin(c, kCGLineJoinRound);
    CGContextSetLineCap(c, kCGLineCapRound);
    double ms = _link ? (CACurrentMediaTime() - _since) * 1000 : 0;
    // One turn, its afterimages catching up, a breath, then the next.
    const CGFloat turn = MarkTurn, lag = MarkLag, rest = 0.25;
    const int ghosts = MarkGhosts;
    CGFloat tau = fmod(ms, turn * (1 + ghosts * lag + rest)) / turn, e = Ease(Clamp(tau)), lit = sin(M_PI * Clamp(tau));

    CGPathRef mesh = Inscribed(0, NULL);
    CGContextSetRGBStrokeColor(c, MARK_BONE, 0.9);
    CGContextSetLineWidth(c, MarkMeshLine);
    CGContextAddPath(c, mesh);
    CGContextStrokePath(c);
    CGPathRelease(mesh);

    void (^stroke)(CGPathRef, CGFloat, CGFloat) = ^(CGPathRef path, CGFloat width, CGFloat alpha) {
        CGContextSaveGState(c);
        CGContextSetAlpha(c, alpha);
        CGContextSetLineWidth(c, width);
        CGContextAddPath(c, path);
        CGContextReplacePathWithStrokedPath(c);
        CGContextClip(c);
        CGContextDrawLinearGradient(c, self->_light, MarkLightFrom, MarkLightTo, kCGGradientDrawsBeforeStartLocation | kCGGradientDrawsAfterEndLocation);
        CGContextRestoreGState(c);
    };
    for (int k = 0; k < ghosts; k++) {
        CGFloat ek = Ease(Clamp(tau - (k + 1) * lag));
        if (e - ek < 0.003) continue;
        CGPathRef ghost = Inscribed(0.5 + ek, NULL);
        stroke(ghost, MarkPathLine * MarkGhostLine, MarkGhostOpacity * pow(1 - (CGFloat)k / ghosts, MarkFade));
        CGPathRelease(ghost);
    }

    // The path: faint at rest, lit while it turns.
    CGFloat length = 0, alpha = 0.45 + 0.55 * MIN(1, lit * 1.6);
    CGPathRef path = Inscribed(0.5 + e, &length);
    stroke(path, MarkPathLine, alpha);

    // The glint: a short dash running round the path, soft as the site's blur.
    CGFloat f = fmod(ms, 2400) / 2400, dash[] = {length * 0.09, length * 0.91};
    CGContextSaveGState(c);
    CGContextSetLineDash(c, length * (1 - f), dash, 2);
    CGContextSetRGBStrokeColor(c, MARK_FILAMENT, 1);
    CGContextSetShadowWithColor(c, CGSizeZero, side / 64 * 2.4, [UIColor colorWithRed:1 green:0xb4 / 255.0 blue:0x54 / 255.0 alpha:0.9].CGColor);
    const CGFloat glow[3][2] = {{5, 0.16}, {3.2, 0.3}, {1.6, 0.7}};
    for (int g = 0; g < 3; g++) {
        CGContextSetAlpha(c, glow[g][1]);
        CGContextSetLineWidth(c, glow[g][0]);
        CGContextAddPath(c, path);
        CGContextStrokePath(c);
    }
    CGContextRestoreGState(c);
    CGPathRelease(path);
}
@end
