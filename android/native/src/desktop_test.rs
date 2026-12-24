//! Optional Mac integration test for exactly the JS and WebGPU host shipped in
//! the APK. Public version resources are fetched to memory only. No WebView, no
//! multiplayer access, no file or general networking bridge exposed to the game.
use super::*;
use serde_json::{Value as Json, json};
use sha2::{Digest, Sha256};
use std::{
    path::PathBuf,
    process::Command,
    sync::mpsc,
    time::{Duration, Instant},
};

fn fetch(url: &str, digest: Option<&str>) -> Result<Vec<u8>, String> {
    let out = Command::new("/usr/bin/curl")
        .args([
            "--retry",
            "2",
            "--retry-all-errors",
            "--max-time",
            "32",
            "--max-filesize",
            "100663296",
            "--proto",
            "=https",
            "--compressed",
            "-fsS",
            url,
        ])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!("GET {}", out.status));
    }
    if let Some(hash) = digest {
        if format!("{:x}", Sha256::digest(&out.stdout)) != hash {
            return Err("catalog digest changed".into());
        }
    }
    Ok(out.stdout)
}
fn mime(url: &str) -> &'static str {
    match url.split('?').next().unwrap().rsplit('.').next().unwrap() {
        "js" => "text/javascript",
        "html" => "text/html",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "json" => "application/json",
        "glb" => "model/gltf-binary",
        "mp3" => "audio/mpeg",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

#[test]
#[ignore = "needs network, a GPU and node android/build.ts --js-only"]
fn native_catalog_trial() {
    let root = std::env::var_os("THREERT_TRIAL_ASSETS")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../out/android/assets")
        });
    let file = |p: &str| std::fs::read_to_string(root.join(p)).expect("Build JS assets first");
    let json_file = |p: &str| serde_json::from_str::<Json>(&file(p)).unwrap();
    let requested = std::env::var("THREERT_TRIAL").ok();
    let catalog = json_file("catalog.json");
    let mut game = catalog["games"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| {
            g["hasTrial"] == true
                && g["roomRequired"] != true
                && g["entrySha256"].is_string()
                && requested.as_ref().is_none_or(|id| {
                    g["slug"] == *id
                        || g["id"] == *id
                        || g["aliases"]
                            .as_array()
                            .is_some_and(|a| a.iter().any(|v| v == id))
                })
        })
        .expect("Expected a hosted solo game with a trial")
        .clone();
    let slug = game["slug"].as_str().unwrap();
    let id = slug.to_owned();
    let digest = game["entrySha256"].as_str().unwrap().to_owned();
    let rev = json_file(&format!("plans/{digest}.json"));
    let base = game["playUrl"]
        .as_str()
        .unwrap()
        .strip_suffix("index.html")
        .unwrap()
        .to_string();
    assert!(
        base.starts_with(&format!(
            "https://{slug}.meshy.art/landing-assets/3d-games/{slug}/"
        )) || base.starts_with(&format!(
            "https://cdn.meshy.ai/landing-assets/3d-games/{slug}/"
        )) || base.starts_with(&format!("https://threert.dev/games/{slug}/"))
    );
    let origin = base[..base["https://".len()..].find('/').unwrap() + "https://".len()].to_owned();
    game["revision"] = rev.clone();
    // Exercise the actual handheld shaders and culling on the desktop GPU
    // before deploying. No Android pacing or display timing is simulated.
    let target_fps = std::env::var("THREERT_TRIAL_TARGET_FPS").ok().map(|s| {
        let fps = s.parse::<u32>().expect("Expected a frame target");
        assert!(matches!(fps, 0 | 30 | 60));
        fps
    });
    let (w, h) = if target_fps.is_some() {
        (576, 324)
    } else {
        (1280, 720)
    };
    let mut config = Viewport::new(w, h, h as f32 / 540.)
        .unwrap()
        .boot(json!({
            "game":game,"url":game["playUrl"],"benchmark":true,"seed":71523,"tune":"handheld",
            "storage":"{}","resolution":720
        }))
        .unwrap();
    if let Ok(scheme) = std::env::var("THREERT_TRIAL_INPUT") {
        assert!(matches!(scheme.as_str(), "touch" | "gamepad"));
        assert!(
            game["input"][&scheme].is_object(),
            "Undeclared input scheme"
        );
        config["input"] = json!({"mode":scheme, "scheme":scheme});
    }
    let target_frames = std::env::var("THREERT_TRIAL_FRAMES")
        .map(|s| {
            s.parse::<usize>()
                .expect("THREERT_TRIAL_FRAMES must be a positive integer")
        })
        .unwrap_or(45);
    assert!(target_frames > 0);
    for (key, variable) in [
        ("diagnostic", "THREERT_TRIAL_DIAGNOSTIC"),
        ("fixed", "THREERT_TRIAL_FIXED"),
    ] {
        if let Ok(v) = std::env::var(variable) {
            config[key] = match v.as_str() {
                "1" | "true" => true.into(),
                "0" | "false" => false.into(),
                _ => panic!("{variable} must be true or false"),
            };
        }
    }
    if let Ok(preset) = std::env::var("THREERT_TRIAL_PRESET") {
        config["preset"] = preset.into();
    }
    let portable = std::env::var_os("THREERT_TRIAL_OPTIMIZE").is_some();
    if portable {
        assert!(
            target_fps.is_none(),
            "Use a fixed-size trial for the portable policy"
        );
        config["preset"] = "original".into();
        config["fixed"] = true.into();
        config["optimize"] = true.into();
    }
    if let Some(fps) = target_fps {
        let mode = match fps {
            30 => "quality",
            60 => "performance",
            _ => "auto",
        };
        let generic = std::env::var_os("THREERT_TRIAL_GENERIC").is_some();
        let preset = config["game"]["graphics"][mode]
            .as_str()
            .unwrap_or("mobile");
        config["preset"] = if generic { "mobile" } else { preset }.into();
        config["quality"] = mode.into();
        config["generic"] = generic.into();
        config["initialHeight"] = h.into();
        config["targetFps"] = fps.into();
        config["adaptive"] = true.into();
        config["fixed"] = false.into();
    }
    let (w, h) = (w as u32, h as u32);
    webgpu::init(&Default::default()).unwrap();
    let off = webgpu::Offscreen::new(w, h, wgpu::TextureFormat::Bgra8Unorm);
    let target = off.texture().clone();
    webgpu::set_window_surface((w, h), (960., 540.), target.format(), move || {
        Ok(target.clone())
    });
    let cx = jsc::Context::new("trial");
    let c = cx.ctx();
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            webgpu::clear_window_target();
            rt::reset_page();
        }
    }
    let _reset = Reset;
    let bridge =
        "globalThis.__native.net.setHandler=(fn)=>{globalThis.__native.net.dispatch=fn;};\n";
    install(c, &config, &(bridge.to_string() + &file("runtime.js"))).unwrap();
    c.eval(r#"
      for(const level of ['log','warn','error']){
        console[level]=(...a)=>__androidPost(JSON.stringify({type:"log",level,info:a.map(v=>String(v)).join(" ").slice(0,1300)}));
      }
    "#,"bridge-log.js").unwrap();
    if portable {
        c.eval(&file("portable.js"), "portable.js").unwrap();
        c.eval(
            r#"{
              const install=__portable.renderer;
              __portable.renderer=(r)=>{
                const attached=install(r);
                globalThis.portableStats=()=>JSON.stringify(__portable.stats(r));
                return attached;
              };
            }"#,
            "observe.js",
        )
        .unwrap();
    }
    let compare = std::env::var_os("THREERT_TRIAL_COMPARE").is_some();
    if compare {
        // Test harness only. Rerender the last submitted pose A/A/B without
        // advancing animation, timers, user input, physics or game logic.
        c.eval(
            r#"
        (() => {
          const attach=__threeRTRaster, hooked=new WeakSet();
          let draw;
          globalThis.__threeRTRaster=function(renderer){
            const result=attach(renderer);
            if(hooked.has(renderer))return result;
            hooked.add(renderer);
            const render=renderer.render;
            const fast=renderer._renderObjectDirect;
            renderer.render=function(s,c){
              const outer=this.getRenderTarget()===null&&s.isScene;
              const next=render.call(this,s,c);
              if(outer){
                draw=(general)=>{
                  if(general)delete renderer._renderObjectDirect;
                  try{render.call(renderer,s,c);}
                  finally{renderer._renderObjectDirect=fast;}
                };
              }
              return next;
            };
            return result;
          };
          globalThis.__pose=general=>draw(general);
        })();
        "#,
            "pose.js",
        )
        .unwrap();
    }
    for asset in ["three.js", "pad.js", "player.js"] {
        if asset == "three.js" && game["renderer"] != "webgl" {
            continue;
        }
        c.eval(&file(asset), asset).unwrap();
    }
    let (tx, rx) = mpsc::channel::<(Json, Option<Vec<u8>>)>();
    let mut active = false;
    let mut frames = 0;
    let mut requests = 0;
    let mut errors = 0;
    let mut fallbacks = 0;
    let mut last = Instant::now();
    let start = last;
    let timeout = std::env::var("THREERT_TRIAL_TIMEOUT")
        .map(|s| {
            s.parse::<u64>()
                .expect("THREERT_TRIAL_TIMEOUT must be in seconds")
        })
        .unwrap_or(95);
    while start.elapsed() < Duration::from_secs(timeout) {
        for msg in take_messages() {
            let m: Json = serde_json::from_str(&msg).unwrap();
            match m["type"].as_str().unwrap() {
                "fetch" => {
                    let id = m["id"].clone();
                    let url = m["url"].as_str().unwrap().to_string();
                    let path = url.strip_prefix(&base);
                    let digest = path
                        .or_else(|| url.strip_prefix(&origin))
                        .and_then(|p| rev["modules"].get(p).or_else(|| rev["files"].get(p)))
                        .and_then(|v| v["sha256"].as_str())
                        .map(String::from);
                    let allowed = path.is_some()
                        || digest.is_some()
                        || url.starts_with("https://cdn.meshy.ai/landing-assets/");
                    if !allowed
                        || url.contains("/..")
                        || url.contains('%') && url.to_lowercase().contains("%2e")
                    {
                        dispatch(
                            c,
                            &json!({"type":"net","id":id,"error":"outside catalog"}).to_string(),
                            None,
                        )
                        .unwrap();
                        continue;
                    }
                    requests += 1;
                    assert!(requests < 300, "unbounded network activity");
                    let tx = tx.clone();
                    std::thread::spawn(move || {
                        let resp = match fetch(&url, digest.as_deref()) {
                            Ok(bytes) => (
                                json!({"type":"net","id":id,"url":url,"mime":mime(&url),"status":200}),
                                Some(bytes),
                            ),
                            Err(error) => (json!({"type":"net","id":id,"error":error}), None),
                        };
                        let _ = tx.send(resp);
                    });
                }
                "overlay" => {}
                "error" => panic!("{m}"),
                "materials" => {
                    fallbacks = m["fallbacks"].as_u64().unwrap();
                    eprintln!("{m}");
                }
                "trial" => {
                    active = m["phase"] == "active";
                    eprintln!("{m}");
                }
                "log" => {
                    if m["level"] == "error" {
                        errors += 1;
                    }
                    if errors < 4 {
                        eprintln!("{}", m["info"]);
                    }
                }
                "storage" | "abort" => {}
                _ => eprintln!("{m}"),
            }
        }
        while let Ok((response, data)) = rx.try_recv() {
            dispatch(c, &response.to_string(), data).unwrap();
        }
        advance(c, rt::page_now()).unwrap();
        if webgpu::end_window_frame().drew && active {
            frames += 1;
        }
        webgpu::poll();
        for (_, message) in webgpu::gpu::take_uncaptured() {
            errors += 1;
            if errors < 4 {
                eprintln!("GPU: {message}");
            }
        }
        if frames >= target_frames || errors > 4 {
            break;
        }
        if last.elapsed() > Duration::from_secs(8) {
            c.eval(r#"console.log("state",__trial?.reason,document.body?.innerText?.slice(0,180),document.querySelectorAll?.("canvas").length)"#,"check.js").unwrap();
            last = Instant::now();
        }
        std::thread::sleep(Duration::from_millis(14));
    }
    eprintln!(
        "Active frames: {frames}. Requests: {requests}. Errors: {errors}. Fallbacks: {fallbacks}."
    );
    assert!(frames >= target_frames && errors == 0 && fallbacks == 0);
    if portable {
        let raw = c.eval("portableStats()", "stats.js").unwrap().to_string(c);
        let stats: Json = serde_json::from_str(&raw).unwrap();
        eprintln!("Portable {stats}");
        assert_eq!(stats["geometry"]["native"], true);
        assert_eq!(stats["geometry"]["ready"], true);
        assert_eq!(stats["geometry"]["errors"], 0);
    }
    // Read the actual last presented frame, including the publisher's
    // postprocessing graph. The pose comparisons below re-render the scene.
    if let Some(dir) = std::env::var_os("THREERT_TRIAL_IMAGES") {
        let path = PathBuf::from(dir).join(format!("{id}-presented.rgba"));
        std::fs::write(path, off.read_rgba(true).unwrap()).unwrap();
    }
    if compare {
        let render = |general: bool, tag: &str| {
            c.eval(
                if general {
                    "__pose(true)"
                } else {
                    "__pose(false)"
                },
                "draw-pose.js",
            )
            .unwrap();
            assert!(webgpu::end_window_frame().drew);
            let rgba = off.read_rgba(true).unwrap();
            assert!(
                rgba.chunks_exact(4).filter(|p| p[..3] != rgba[..3]).count()
                    > (w * h / 100) as usize,
                "missing scene color in {tag}"
            );
            let errors = webgpu::gpu::take_uncaptured();
            assert!(errors.is_empty(), "{errors:?}");
            if let Some(dir) = std::env::var_os("THREERT_TRIAL_IMAGES") {
                let path = PathBuf::from(dir).join(format!("{id}-{tag}.rgba"));
                std::fs::write(path, &rgba).unwrap();
            }
            rgba
        };
        let a = render(false, "repeat");
        let b = render(false, "native");
        let standard = render(true, "standard");
        for (label, other) in [("repeat", a), ("quality", standard)] {
            let mut sum = 0u64;
            let mut changed = 0usize;
            for (pa, pb) in b.chunks_exact(4).zip(other.chunks_exact(4)) {
                let d = [0, 1, 2].map(|i| pa[i].abs_diff(pb[i]));
                sum += d.iter().map(|&v| u64::from(v)).sum::<u64>();
                if d.iter().any(|&v| v > 16) {
                    changed += 1;
                }
            }
            let pixels = (b.len() / 4) as f64;
            eprintln!(
                "RGB {label}: mean absolute error {:.4}/255, {:.3}% pixels >16",
                sum as f64 / (3. * pixels),
                changed as f64 * 100. / pixels
            );
        }
    }
}
