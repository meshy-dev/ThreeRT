//! Where the canvases are drawn: on one thread for all of them, in the order of the page's calls. The page only leaves
//! each call there and goes on. Who looks at a canvas's pixels waits until what was drawn on it is there.
use std::sync::mpsc::{channel, sync_channel, SyncSender};
use std::sync::{Arc, OnceLock};
use std::thread;

use skia_safe::{Image, Surface};

use crate::canvas::unpremultiplied;

type Step = Box<dyn FnOnce() + Send>;

/// The calls that are still to be drawn. (A page that is this far ahead waits.)
fn row() -> &'static SyncSender<Step> {
    static ROW: OnceLock<SyncSender<Step>> = OnceLock::new();
    ROW.get_or_init(|| {
        let (row, steps) = sync_channel::<Step>(4096);
        thread::Builder::new().name("canvas-2d".into()).spawn(move || steps.into_iter().for_each(|step| step())).expect("a thread for the canvases");
        row
    })
}

/// A canvas's pixels. Every step that is still to be drawn on them, or from them, holds them too.
#[derive(Clone)]
pub struct Sheet(Arc<Held>);

struct Held(Surface);

// SAFETY: Skia counts its references atomically. The surface itself is used by one thread at a time: the canvases'
// while there are steps that hold it, the page's when there are none (`seen`).
unsafe impl Send for Held {}
unsafe impl Sync for Held {}

struct Sent<T>(T);

// SAFETY: what a step holds is made for it alone, or is Skia's and does not change (images, paths, shaders, fonts).
unsafe impl<T> Send for Sent<T> {}

impl<T> Sent<T> {
    fn open(self) -> T {
        self.0
    }
}

impl Sheet {
    pub fn new(surface: Surface) -> Self {
        Sheet(Arc::new(Held(surface)))
    }

    pub fn size(&self) -> (i32, i32) {
        (self.0 .0.width(), self.0 .0.height())
    }

    /// Leave a step there. (It must not share anything that the page goes on to change, and no `Rc`.)
    pub fn draw(&self, step: impl FnOnce(&skia_safe::Canvas) + 'static) {
        let sent = Sent((self.clone(), step));
        let _ = row().send(Box::new(move || {
            let (sheet, step) = sent.open();
            step(sheet.0 .0.clone().canvas());
        }));
    }

    /// For a step: the pixels as they are when its turn has come.
    pub fn now(&self) -> Image {
        self.0 .0.clone().image_snapshot()
    }

    /// The pixels as `ImageData` has them when their turn has come, for `to` on the canvases' thread. Nobody waits. (And
    /// `to` must not wait for the page, which may be waiting for this thread.)
    pub fn read(&self, to: impl FnOnce(Vec<u8>) + Send + 'static) {
        let (w, h) = self.size();
        self.draw(move |canvas| {
            let mut rgba = vec![0; w as usize * h as usize * 4];
            let _ = canvas.read_pixels(&unpremultiplied(w as usize, h as usize), &mut rgba, w as usize * 4, (0, 0));
            to(rgba);
        });
    }

    /// For the page: the surface with everything drawn.
    pub fn seen(&self) -> Surface {
        if Arc::strong_count(&self.0) > 1 {
            let (done, all) = channel::<()>();
            let _ = row().send(Box::new(move || drop(done)));
            let _ = all.recv();
        }
        // (What the other thread has written before it let go of the surface is seen after this.)
        std::sync::atomic::fence(std::sync::atomic::Ordering::Acquire);
        self.0 .0.clone()
    }
}

/// What an image is drawn from.
#[derive(Clone)]
pub enum Source {
    Image(Image),
    /// A canvas, as it is when its turn has come.
    Canvas(Sheet),
}

impl Source {
    pub fn size(&self) -> (i32, i32) {
        match self {
            Source::Image(image) => (image.width(), image.height()),
            Source::Canvas(sheet) => sheet.size(),
        }
    }

    pub fn now(&self) -> Image {
        match self {
            Source::Image(image) => image.clone(),
            Source::Canvas(sheet) => sheet.now(),
        }
    }
}

impl From<&Image> for Source {
    fn from(image: &Image) -> Self {
        Source::Image(image.clone())
    }
}
