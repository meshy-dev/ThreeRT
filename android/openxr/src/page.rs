//! Thin native guest host. Shares ThreeRT's WebGPU, runtime, DOM shims and JSC.
//! The XR frame loop is the only clock, even with two eye cameras.
use crate::log;
use jsc::{Ctx, Value};
use std::cell::Cell;
thread_local! {
    static WAKE_AT:Cell<f64>=const{Cell::new(f64::INFINITY)};
    static WANT_FRAME:Cell<bool>=const{Cell::new(false)};

}
fn install_sys(c: Ctx, sys: Value) {
    let def = |name: &str, f: Value| sys.set(c, name, f);
    def("now", c.function(|c, _, _| Ok(c.num(rt::page_now()))));
    def(
        "wakeAt",
        c.function(|c, _, a| {
            let t = a.first().map(|v| v.to_num(c)).unwrap_or(f64::INFINITY);
            WAKE_AT.with(|w| w.set(if t.is_nan() { f64::INFINITY } else { t }));
            Ok(c.undefined())
        }),
    );
    def(
        "requestFrame",
        c.function(|c, _, _| {
            WANT_FRAME.with(|w| w.set(true));
            Ok(c.undefined())
        }),
    );
    def(
        "log",
        c.function(|c, _, a| {
            let level = a.first().map(|v| v.to_string(c)).unwrap_or_default();
            let msg = a.get(1).map(|v| v.to_string(c)).unwrap_or_default();
            log(&format!("[{level}] {msg}"));
            Ok(c.undefined())
        }),
    );
    system::install(c, sys);
    def("storageGet", c.function(|c, _, _| Ok(c.null())));
    def("storageSet", c.function(|c, _, _| Ok(c.undefined())));
    def("resource", c.function(|c, _, _| Ok(c.null())));
    for name in ["navigate", "shell", "closeWindow"] {
        def(name, c.function(|c, _, _| Ok(c.undefined())));
    }
}
pub struct Page {
    context: jsc::Context,
}
impl Page {
    pub fn new(app: &crate::Application, w: u32, h: u32) -> Result<Self, String> {
        let page = Self {
            context: jsc::Context::new("ThreeRT OpenXR"),
        };
        let c = page.context.ctx();
        crate::jsc_android::prepare(c)?;
        rt::begin_page(c);
        let native = c.object();
        c.global().set(c, "__native", native);
        let sys = c.object();
        native.set(c, "sys", sys);
        install_sys(c, sys);
        (app.install)(c);
        // Opt in even on tuned mobile pages. The host still owns presentation.
        webgpu::set_threaded(cfg!(feature = "threaded-replay"));
        webgpu::install_with_tuning(c, native, true);
        c.global().set(
            c,
            "__boot",
            c.json(&format!(
                r#"{{"url":"https://xr.invalid/","width":{w},"height":{h},"dpr":1}}"#
            )),
        );
        c.eval(include_str!("../out/runtime.js"), "runtime.js")?;
        c.eval(app.script, "app.js")?;
        Ok(page)
    }
    pub fn draw(
        &self,
        target: &wgpu::Texture,
        views: &[[f32; 11]; 2],
        hands: &[Option<[f32; 7]>; 2],
        focused: bool,
        joints: &[Option<crate::hand::Skeleton>; 2],
        pressed: [bool; 2],
    ) -> Result<bool, String> {
        let c = self.context.ctx();
        webgpu::set_window_target(target, target.width() as f64, target.height() as f64);
        let run = || -> Result<bool, String> {
            rt::drain();
            let now = rt::page_now();
            let rt = c.global().get(c, "__rt");
            for (name, due) in [
                ("timers", WAKE_AT.get() <= now + 0.5),
                ("frame", WANT_FRAME.replace(false)),
            ] {
                if due {
                    c.call(rt.get(c, name), Some(rt), &[c.num(now)])?;
                }
            }
            let err = c.global().get(c, "__threertXRError");
            if err.to_bool(c) {
                return Err(err.to_string(c));
            }
            let f = c.global().get(c, "__threertXRFrame");
            if !f.is_function(c) {
                return Err("Guest must register __threertXRFrame".into());
            }
            // Marshal numeric values directly, with no JSON serialization per eye.
            let eyes = c.array(&views.map(|eye| c.array(&eye.map(|n| c.num(n as f64)))));
            let input =
                c.array(&hands.map(|ray| {
                    ray.map_or_else(|| c.null(), |r| c.array(&r.map(|n| c.num(n as f64))))
                }));
            let skeletons = c.array(&joints.each_ref().map(|hand| {
                hand.as_ref()
                    .map_or_else(|| c.null(), |data| c.array(&data.map(|v| c.num(v as f64))))
            }));
            let buttons = c.array(&pressed.map(|v| c.bool(v)));
            Ok(c.call(
                f,
                None,
                &[c.num(now), eyes, input, c.bool(focused), skeletons, buttons],
            )?
            .to_bool(c))
        };
        let result = run();
        let frame = webgpu::end_window_frame();
        webgpu::clear_window_target();
        // end_window_frame joins pending replay on the session queue. Keep
        // the presentation boundary explicit before xrReleaseSwapchainImage,
        // including frames where the guest returned an error.
        webgpu::wait_present();
        webgpu::poll();
        Ok(result? && frame.drew)
    }
}
impl Drop for Page {
    fn drop(&mut self) {
        webgpu::clear_window_target();
        rt::reset_page();
    }
}
