//! A page: one JavaScriptCore realm running ThreeRT's runtime and the app's bundle.
//!
//! Two kinds, chosen by the bundle:
//! - **three.js** (`app.js`): a realm of its own, the runtime, then the app;
//! - **PocketJS** (`app.js` + `app.pak`, compiled by `pocket compile`): the realm is PocketJS's
//!   (`UiHost`, JavaScriptCore guest); the runtime is installed before the bundle evaluates, and
//!   every frame the interface is drawn over whatever the page rendered with WebGPU.

use jsc::Ctx;

use crate::{Config, View, log};

/// The origin the app's own files are served at (`fetch("./model.glb")` reads the bundle).
pub const LOCAL_ORIGIN: &str = "https://app.local/";

/// The dev client (console to the terminal, reload on change): evaluated before a dev server's app.
const DEV_CLIENT: &str = include_str!("../js/dev.js");
/// The error screen (shown when the bundle fails to load or throws while loading).
const ERROR_PAGE: &str = include_str!("../js/error.js");

/// What a page is made of: the app's script, and its PocketJS pack if it is a PocketJS app.
pub struct Bundle {
    pub js: String,
    pub pak: Option<Vec<u8>>,
    /// the PocketJS interface's font slots (slots.json), if the bundle has its own
    pub slots: Option<String>,
}

enum Realm {
    Plain(jsc::Context),
    #[cfg(feature = "ui")]
    Ui(Box<pocket_host::UiHost>),
}

pub struct Page {
    realm: Realm,
    pub url: String,
}

fn boot_json(cfg: &Config, view: View, url: &str, local: bool) -> String {
    let (w, h) = view.logical();
    serde_json::json!({
        "url": url,
        "width": w,
        "height": h,
        "dpr": view.scale,
        "lang": if cfg.lang.is_empty() { "en-US" } else { &cfg.lang },
        "title": cfg.title,
        "platform": cfg.platform,
        "osVersion": cfg.os_version,
        "touch": true,
        "local": local,
        "safeArea": { "top": view.safe[0], "right": view.safe[1], "bottom": view.safe[2], "left": view.safe[3] },
        "bench": cfg.bench,
    })
    .to_string()
}

/// The natives, `__boot`, the runtime and the shell's scripts, in a fresh realm.
fn prepare(c: Ctx, cfg: &Config, view: View, url: &str, local: bool, runtime: &str, scripts: &[(String, String)]) -> Result<(), String> {
    rt::begin_page(c);
    let native = c.object();
    c.global().set(c, "__native", native);
    let s = c.object();
    native.set(c, "sys", s);
    crate::sys::install(c, s, cfg, local);
    canvas2d::install(c, native);
    net::install(c, native);
    webgpu::install(c, native);
    c.global().set(c, "__boot", c.json(&boot_json(cfg, view, url, local)));
    c.eval(runtime, "threert://runtime.js").map_err(|e| format!("runtime: {e}"))?;
    if cfg.bench {
        crate::bench_mark("runtime-evaluated", "{}");
    }
    for (src, name) in scripts {
        c.eval(src, name).map_err(|e| format!("{name}: {e}"))?;
    }
    Ok(())
}

impl Page {
    /// The app's own bundle.
    pub fn local(cfg: &Config, view: View) -> Option<Page> {
        let dir = &cfg.bundle;
        match crate::files::read_to_string(&dir.join("app.js")) {
            Ok(js) => {
                let b = Bundle { js, pak: crate::files::read(&dir.join("app.pak")).ok(), slots: crate::files::read_to_string(&dir.join("slots.json")).ok() };
                Page::start(cfg, view, LOCAL_ORIGIN, true, &b)
            }
            Err(e) => Page::failed(cfg, view, LOCAL_ORIGIN, &format!("{}: {e}", dir.join("app.js").display())),
        }
    }

    /// A dev server's page (its bundle already downloaded).
    pub fn remote(cfg: &Config, view: View, url: &str, b: &Bundle) -> Option<Page> {
        Page::start(cfg, view, &base(url), false, b)
    }

    /// A page that says what went wrong (and, from a dev server, reloads when it is fixed).
    pub fn failed(cfg: &Config, view: View, url: &str, err: &str) -> Option<Page> {
        let dev = !url.starts_with(LOCAL_ORIGIN);
        let mut scripts = Vec::new();
        if dev {
            scripts.push(("globalThis.__threertDev = true;".to_string(), "threert://dev-flag.js".to_string()));
        }
        scripts.push((format!("globalThis.__threertError = {};\n{ERROR_PAGE}", serde_json::Value::String(err.to_string())), "threert://error.js".into()));
        if dev {
            scripts.push((DEV_CLIENT.to_string(), "threert://dev.js".into()));
        }
        let cx = jsc::Context::new("ThreeRT");
        let page = Page { realm: Realm::Plain(cx), url: url.to_string() };
        let runtime = crate::files::read_to_string(&cfg.runtime).ok()?;
        if let Err(e) = prepare(page.ctx(), cfg, view, url, !dev, &runtime, &scripts) {
            log(3, &format!("[js] {e}"));
        }
        Some(page)
    }

    fn start(cfg: &Config, view: View, url: &str, local: bool, b: &Bundle) -> Option<Page> {
        let runtime = match crate::files::read_to_string(&cfg.runtime) {
            Ok(s) => s,
            Err(e) => {
                log(3, &format!("[threert] runtime {}: {e}", cfg.runtime.display()));
                return None;
            }
        };
        let mut scripts = vec![(ERROR_PAGE.to_string(), "threert://error.js".to_string())];
        if !local {
            scripts.push((DEV_CLIENT.to_string(), "threert://dev.js".into()));
        }
        let app_url = format!("{url}app.js");

        #[cfg(feature = "ui")]
        if let Some(pak) = &b.pak {
            return match Page::start_ui(cfg, view, url, local, &runtime, scripts, b, pak) {
                Ok(p) => Some(p),
                Err(e) => {
                    log(3, &format!("[threert] {e}"));
                    Page::failed(cfg, view, url, &e)
                }
            };
        }

        let cx = jsc::Context::new(if cfg.title.is_empty() { "ThreeRT" } else { &cfg.title });
        let page = Page { realm: Realm::Plain(cx), url: url.to_string() };
        let c = page.ctx();
        if let Err(e) = prepare(c, cfg, view, url, local, &runtime, &scripts) {
            log(3, &format!("[js] {e}"));
            return Some(page);
        }
        if let Err(e) = c.eval(&b.js, &app_url) {
            log(3, &format!("[js] {app_url}: {e}"));
            show_error(c, &e);
        }
        if cfg.bench {
            crate::bench_mark("app-evaluated", "{}");
        }
        Some(page)
    }

    #[cfg(feature = "ui")]
    #[allow(clippy::too_many_arguments)]
    fn start_ui(cfg: &Config, view: View, url: &str, local: bool, runtime: &str, scripts: Vec<(String, String)>, b: &Bundle, pak: &[u8]) -> Result<Page, String> {
        let (lw, lh) = view.logical();
        let cfg2 = cfg.clone();
        let url2 = url.to_string();
        let runtime = runtime.to_string();
        let setup = move |c: Ctx| prepare(c, &cfg2, view, &url2, local, &runtime, &scripts);
        let config = pocket_host::HostConfig {
            host_id: "threert-mobile".into(),
            logical: [lw.round().max(1.0) as u32, lh.round().max(1.0) as u32],
            scale: view.scale as f32,
            format: crate::surface::FORMAT,
            slots: crate::ui::slots(cfg, b.slots.as_deref()),
        };
        let mut host = pocket_host::UiHost::new(webgpu::device(), webgpu::queue(), config, setup)?;
        host.boot("app", &b.js, pak)?;
        if cfg.bench {
            crate::bench_mark("app-evaluated", "{}");
        }
        Ok(Page { realm: Realm::Ui(Box::new(host)), url: url.to_string() })
    }

    pub fn ctx(&self) -> Ctx {
        match &self.realm {
            Realm::Plain(cx) => cx.ctx(),
            #[cfg(feature = "ui")]
            Realm::Ui(h) => h.realm().ctx().expect("PocketJS realm"),
        }
    }

    /// The PocketJS interface, if this page has one.
    #[cfg(feature = "ui")]
    pub fn ui(&mut self) -> Option<&mut pocket_host::UiHost> {
        match &mut self.realm {
            Realm::Ui(h) => Some(h),
            _ => None,
        }
    }
    pub fn has_ui(&self) -> bool {
        #[cfg(feature = "ui")]
        if let Realm::Ui(_) = self.realm {
            return true;
        }
        false
    }

    /// The view changed size, scale or safe area: `resize` on the window (and the interface).
    pub fn resized(&mut self, view: View) {
        let c = self.ctx();
        let (w, h) = view.logical();
        let rtv = c.global().get(c, "__rt");
        let f = rtv.get(c, "windowEvent");
        if f.is_function(c) {
            let args = [c.str("resize"), c.num(w), c.num(h), c.num(view.scale), c.num(view.safe[0]), c.num(view.safe[1]), c.num(view.safe[2]), c.num(view.safe[3])];
            if let Err(e) = c.call(f, Some(rtv), &args) {
                rt::report("resize", &e);
            }
        }
        #[cfg(feature = "ui")]
        if let Some(ui) = self.ui() {
            if let Err(e) = ui.resize_physical([view.width, view.height], view.scale as f32) {
                log(2, &format!("[threert] ui resize: {e}"));
            }
        }
    }
}

/// Tell the error screen about an error that stopped the bundle.
fn show_error(c: Ctx, e: &str) {
    let f = c.global().get(c, "__threertShowError");
    if f.is_function(c) {
        let _ = c.call(f, None, &[c.str(e)]);
    }
}

impl Drop for Page {
    fn drop(&mut self) {
        let c = self.ctx();
        let rtv = c.global().get(c, "__rt");
        if rtv.is_object(c) {
            let f = rtv.get(c, "unload");
            if f.is_function(c) {
                let _ = c.call(f, Some(rtv), &[]);
            }
        }
        rt::reset_page();
    }
}

fn base(url: &str) -> String {
    if url.ends_with('/') { url.to_string() } else { format!("{url}/") }
}

/// A dev server's bundle: `app.js`, and `app.pak` + `slots.json` for a PocketJS app (blocking; a
/// worker thread calls it).
pub fn download(url: &str) -> Result<Bundle, String> {
    let base = base(url);
    let js = String::from_utf8(net::http_get(&format!("{base}app.js"))?).map_err(|_| "app.js is not UTF-8".to_string())?;
    let pak = net::http_get(&format!("{base}app.pak")).ok();
    let slots = if pak.is_some() { net::http_get(&format!("{base}slots.json")).ok().and_then(|b| String::from_utf8(b).ok()) } else { None };
    Ok(Bundle { js, pak, slots })
}
