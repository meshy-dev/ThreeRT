//! Probe every `threert-os` provider on this machine and draw what it gives:
//!   cargo run --release -p threert-os --example probe [out-dir (default /tmp/os-probe)]
//! Prints each provider's JSON (truncated), times the app scan and the icon atlas, writes
//! `atlas.png` (every installed app at 128 px) and `special.png` (symbols, shell icons, cursor,
//! account picture, ...), then drives the same calls through JavaScript (`__native.os`) to prove
//! the bindings: the callbacks fire on the "main thread" pump and the images land in Canvas 2D.
use std::path::PathBuf;
use std::time::Instant;

fn short(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        format!("{}… ({} bytes)", s.chars().take(n).collect::<String>(), s.len())
    }
}

/// Premultiplied → straight alpha, for PNG.
fn unpremultiply(px: &mut [u8]) {
    for p in px.as_chunks_mut::<4>().0 {
        let a = p[3] as u32;
        if a != 0 && a != 255 {
            for c in &mut p[..3] {
                *c = ((*c as u32 * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
}

fn write_png(path: &PathBuf, w: u32, h: u32, premul: &[u8]) {
    let mut px = premul.to_vec();
    unpremultiply(&mut px);
    std::fs::write(path, canvas2d::encode_png(w, h, &px)).expect("write png");
    println!("wrote {} ({w}x{h})", path.display());
}

fn main() {
    let out = PathBuf::from(std::env::args().nth(1).unwrap_or_else(|| "/tmp/os-probe".into()));
    std::fs::create_dir_all(&out).expect("out dir");
    // a host has an NSApplication (winit makes one); AppKit hands out its cursors only then
    #[cfg(target_os = "macos")]
    if let Some(mtm) = objc2::MainThreadMarker::new() {
        let _ = objc2_app_kit::NSApplication::sharedApplication(mtm);
    }

    // ---- 1. sync providers
    println!("info        {}", threert_os::info_json());
    println!("running     {}", short(&threert_os::apps_json(&threert_os::running()), 300));
    println!("dock        {}", short(&threert_os::apps_json(&threert_os::dock()), 300));
    println!("wallpaper   {:?}", threert_os::wallpaper_json(0));
    println!("appearance  {}", threert_os::appearance_json());
    println!("screens     {}", threert_os::screens_json());
    println!("windows     {}", short(&threert_os::windows_json(), 400));
    println!("idle        {:.2} s", threert_os::idle_seconds());
    println!("power       {}", threert_os::power_json());
    let sounds = threert_os::sounds();
    println!("sounds      {} {}", sounds.len(), short(&serde_json::to_string(&sounds).unwrap(), 400));
    println!("desktop     {}", short(&threert_os::desktop_items_json(), 300));
    println!("user        {}", threert_os::user_json());
    println!("capture     access (no prompt) = {}", threert_os::capture_access(false));

    // QuickLook previews of system files (nothing from the privacy-protected folders)
    let thumbs: Vec<&str> = [
        "/System/Library/ProductDocuments/ProductGuides/ENERGY STAR.pdf",
        "/Library/Developer/CommandLineTools/Library/Developer/Acknowledgments.pdf",
        "/System/Library/Photos/Resources/Media/MemoriesCard.png",
        "/Library/WebServer/share/httpd/manual/images/syntax_rewriterule.png",
        "/System/Library/Sounds/Glass.aiff",
        "/Applications/Safari.app",
    ]
    .into_iter()
    .filter(|p| std::path::Path::new(p).exists())
    .collect();
    let cell = 256usize;
    let sw = cell * thumbs.len().max(1);
    let mut sheet = vec![0u8; sw * cell * 4];
    for (k, p) in thumbs.iter().enumerate() {
        let path = p.to_string();
        let t = Instant::now();
        // blocks until QuickLook answers: run it off the main thread, as the JS binding does
        let img = std::thread::spawn(move || threert_os::thumbnail(&path, 256)).join().ok().flatten();
        match img {
            Some(img) => {
                println!("thumbnail   {p}: {}x{} in {:.0} ms", img.width, img.height, t.elapsed().as_secs_f64() * 1000.0);
                let (w, h) = ((img.width as usize).min(cell), (img.height as usize).min(cell));
                let (ox, oy) = (k * cell + (cell - w) / 2, (cell - h) / 2);
                for y in 0..h {
                    let d = ((oy + y) * sw + ox) * 4;
                    let s = y * img.width as usize * 4;
                    sheet[d..d + w * 4].copy_from_slice(&img.data[s..s + w * 4]);
                }
            }
            None => println!("thumbnail   {p}: none"),
        }
    }
    write_png(&out.join("thumbs.png"), sw as u32, cell as u32, &sheet);

    // ---- 2. every app's icon in one atlas
    let t = Instant::now();
    let apps = threert_os::apps();
    let scan_ms = t.elapsed().as_secs_f64() * 1000.0;
    println!("apps        {} in {scan_ms:.0} ms; first: {}", apps.len(), short(&threert_os::apps_json(&apps[..apps.len().min(2)]), 300));
    let sources: Vec<String> = apps.iter().map(|a| a.path.clone()).collect();
    let t = Instant::now();
    let sheet = threert_os::render_icons(&sources, 128, 24).expect("atlas");
    let atlas_ms = t.elapsed().as_secs_f64() * 1000.0;
    println!("atlas       {} icons at 128 px → {}x{} in {atlas_ms:.0} ms, missing {:?}", sources.len(), sheet.width, sheet.height, sheet.missing);
    write_png(&out.join("atlas.png"), sheet.width, sheet.height, &sheet.data);

    // ---- 3. the special sources
    let special: Vec<String> = [
        "symbol:star.fill?color=ffcc00",
        "symbol:heart.fill",
        "symbol:gamecontroller.fill?color=4cd964&weight=bold",
        "symbol:no.such.symbol",
        "system:trash",
        "system:trash-full",
        "system:folder",
        "system:home",
        "system:downloads",
        "system:computer",
        "system:network",
        "system:cloud",
        "system:alert",
        "system:info",
        "type:pdf",
        "type:public.folder",
        "type:mp3",
        "cursor:arrow",
        "cursor:pointing-hand",
        "cursor:open-hand",
        "user:",
        "app:com.apple.finder",
        "/Applications/Safari.app",
        "/System/Applications/Calculator.app",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let t = Instant::now();
    let sheet = threert_os::render_icons(&special, 160, 8).expect("special");
    println!("special     {} sources in {:.0} ms, missing {:?} ({:?})", special.len(), t.elapsed().as_secs_f64() * 1000.0, sheet.missing, sheet.missing.iter().map(|&i| &special[i]).collect::<Vec<_>>());
    write_png(&out.join("special.png"), sheet.width, sheet.height, &sheet.data);

    // the wallpaper, decoded small
    if let Some(path) = threert_os::wallpaper_json(0).and_then(|j| serde_json::from_str::<serde_json::Value>(&j).ok()).and_then(|v| v["path"].as_str().map(str::to_string)) {
        let t = Instant::now();
        match threert_os::image(&path, 640) {
            Some(img) => {
                println!("image       wallpaper {}x{} in {:.0} ms", img.width, img.height, t.elapsed().as_secs_f64() * 1000.0);
                write_png(&out.join("wallpaper.png"), img.width, img.height, &img.data);
            }
            None => println!("image       wallpaper {path}: could not decode"),
        }
    }

    // ---- 4. the same through JavaScript
    let cx = jsc::Context::new("os-probe");
    let c = cx.ctx();
    rt::begin_page(c);
    let native = c.object();
    c.global().set(c, "__native", native);
    canvas2d::install(c, native);
    threert_os::install(c, native);
    c.global().set(c, "print", c.function(|c, _, a| {
        println!("js          {}", a.first().map(|v| v.to_string(c)).unwrap_or_default());
        Ok(c.undefined())
    }));
    let script = r#"
      var os = __native.os;
      var info = JSON.parse(os.info());
      print("info.platform=" + info.platform + " providers=" + info.providers.length);
      print("appearance=" + os.appearance());
      print("idle=" + os.idleSeconds().toFixed(1) + " s, playSound(Tink)=" + os.playSound("Tink", 0.2) + ", playSound(finder/empty trash)=" + os.playSound("finder/empty trash", 0.2) + ", playSound(nope)=" + os.playSound("nope", 1));
      os.apps(function (json) {
        var apps = JSON.parse(json);
        print("apps(cb): " + apps.length + " apps, e.g. " + JSON.stringify(apps[0]));
        var srcs = apps.slice(0, 30).map(function (a) { return a.bundleId ? "app:" + a.bundleId : a.path; });
        srcs.push("symbol:sparkles?color=ff2d55", "system:trash");
        os.icons(JSON.stringify(srcs), 64, 8, function (id, w, h, missing) {
          globalThis.__iconId = id;
          print("icons(cb): image id " + id + " " + w + "x" + h + ", missing " + JSON.parse(missing).map(function (i) { return srcs[i]; }));
          os.image("/System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/TrashIcon.icns", 256, function (id2, w2, h2) {
            globalThis.__imageId = id2;
            print("image(cb): id " + id2 + " " + w2 + "x" + h2);
            print("captureAccess(false)=" + os.captureAccess(false) + ", providers include capture=" + (info.providers.indexOf("capture") >= 0) + ", thumbnail=" + (info.providers.indexOf("thumbnail") >= 0));
            var t0 = Date.now();
            os.capture("screen:0", 1024, function (cid, cw, ch) {
              globalThis.__captureId = cid;
              print("capture(screen:0, 1024): id " + cid + " " + cw + "x" + ch + " in " + (Date.now() - t0) + " ms");
              var win = JSON.parse(os.windows()).filter(function (w) { return w.layer === 0 && w.width > 200; })[0];
              var t1 = Date.now();
              os.capture(win ? "window:" + win.id : "window:0", 512, function (wid, ww, wh) {
                globalThis.__windowId = wid;
                print("capture(window:" + (win ? win.id + " " + win.app : "none") + ", 512): id " + wid + " " + ww + "x" + wh + " in " + (Date.now() - t1) + " ms");
                os.thumbnail("/System/Library/ProductDocuments/ProductGuides/ENERGY STAR.pdf", 200, function (tid, tw, th) {
                  globalThis.__thumbId = tid;
                  print("thumbnail(cb): id " + tid + " " + tw + "x" + th);
                  globalThis.__done = true;
                });
              });
            });
          });
        });
      });
    "#;
    if let Err(e) = c.eval(script, "probe.js") {
        eprintln!("script: {e}");
        std::process::exit(1);
    }
    let t = Instant::now();
    while !c.global().get(c, "__done").to_bool(c) {
        rt::drain();
        if t.elapsed().as_secs() > 30 {
            eprintln!("timed out waiting for the JS callbacks");
            std::process::exit(1);
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    for (name, key) in [("capture", "__captureId"), ("window", "__windowId")] {
        let id = c.global().get(c, key).to_u32(c);
        if id != 0 {
            canvas2d::with_bitmap(id, |b| write_png(&out.join(format!("{name}.png")), b.width, b.height, b.data));
        }
    }
    for (name, key) in [("icons", "__iconId"), ("image", "__imageId"), ("thumbnail", "__thumbId")] {
        let id = c.global().get(c, key).to_u32(c);
        let ok = canvas2d::with_bitmap(id, |b| {
            let covered = b.data.as_chunks::<4>().0.iter().filter(|p| p[3] > 0).count();
            println!("check       {name}: Canvas 2D bitmap {id} is {}x{}, {:.0}% covered", b.width, b.height, 100.0 * covered as f64 / (b.width * b.height) as f64);
            if name == "icons" {
                write_png(&out.join("js-icons.png"), b.width, b.height, b.data);
            }
            covered > 0
        });
        if ok != Some(true) {
            eprintln!("check {name}: bitmap {id} missing or empty");
            std::process::exit(1);
        }
    }
    // let the test sounds finish before the process (and its players) go away
    std::thread::sleep(std::time::Duration::from_millis(600));
    rt::reset_page();
    drop(cx);
    println!("ok");
}
