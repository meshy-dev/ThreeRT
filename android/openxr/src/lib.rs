//! Native ARM64 Android host for ThreeRT WebGPU and OpenXR.

mod graphics;
mod hand;
mod input;
#[allow(dead_code)]
#[path = "../../native/src/jsc_android.rs"]
mod jsc_android;
mod page;

use jni_sys::{JNIEnv, jobject, jstring};
use openxr as xr;
use std::{
    ffi::{CString, c_char},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
thread_local! {
    static SAMPLE_MODE: std::cell::Cell<&'static str> = const { std::cell::Cell::new("default") };
}
/// Changing a measurement label starts a fresh 300-pair window.
pub fn sample_mode(label: &'static str) {
    SAMPLE_MODE.set(label);
}

static STOP: AtomicBool = AtomicBool::new(false);
static RUNNING: AtomicBool = AtomicBool::new(false);
const STEREO: xr::ViewConfigurationType = xr::ViewConfigurationType::PRIMARY_STEREO;
const OPAQUE: xr::EnvironmentBlendMode = xr::EnvironmentBlendMode::OPAQUE;

unsafe extern "C" {
    fn __android_log_write(priority: i32, tag: *const c_char, text: *const c_char) -> i32;
}
pub fn log(msg: &str) {
    if let Ok(s) = CString::new(msg) {
        unsafe {
            __android_log_write(4, c"ThreeRT-XR".as_ptr(), s.as_ptr());
        }
    }
}

pub struct Application {
    pub name: &'static str,
    pub script: &'static str,
    pub install: fn(jsc::Ctx),
    /// The returned resource lives only while the session has input focus.
    pub on_focus: fn() -> Option<Box<dyn std::any::Any>>,
}

pub fn stop() {
    STOP.store(true, Ordering::Release);
}

// Called on the Activity's dedicated Java thread. Keep a global reference until
// all instance, session and loader handles have dropped.
/// # Safety
/// Pass the current thread's JNI environment and a live Activity reference.
pub unsafe fn launch(app: Application, env: *mut JNIEnv, activity: jobject) -> jstring {
    unsafe {
        let jni = &**env;
        let error = |s: &str| {
            let text = CString::new(s.replace('\0', " ")).unwrap();
            (jni.NewStringUTF.unwrap())(env, text.as_ptr())
        };
        if RUNNING.swap(true, Ordering::AcqRel) {
            return error("Session already running");
        }
        STOP.store(false, Ordering::Release);
        let mut vm = std::ptr::null_mut();
        let global = (jni.NewGlobalRef.unwrap())(env, activity);
        if global.is_null() || (jni.GetJavaVM.unwrap())(env, &mut vm) != 0 {
            if !global.is_null() {
                (jni.DeleteGlobalRef.unwrap())(env, global);
            }
            RUNNING.store(false, Ordering::Release);
            return error("Android VM initialization failed");
        }
        ndk_context::initialize_android_context(vm.cast(), global.cast());
        let result = run(&app);
        ndk_context::release_android_context();
        (jni.DeleteGlobalRef.unwrap())(env, global);
        RUNNING.store(false, Ordering::Release);
        match result {
            Ok(()) => std::ptr::null_mut(),
            Err(e) => error(&e.to_string()),
        }
    }
}
fn view_data(v: &xr::View) -> [f32; 11] {
    let p = v.pose.position;
    let q = v.pose.orientation;
    let f = v.fov;
    [
        p.x,
        p.y,
        p.z,
        q.x,
        q.y,
        q.z,
        q.w,
        f.angle_left,
        f.angle_right,
        f.angle_up,
        f.angle_down,
    ]
}
fn run(app: &Application) -> Result<()> {
    log("Loading Khronos OpenXR");
    let entry = unsafe { xr::Entry::load()? };
    entry.initialize_android_loader()?;
    let available = entry.enumerate_extensions()?;
    if !available.khr_vulkan_enable {
        return Err("Runtime lacks XR_KHR_vulkan_enable".into());
    }
    let mut ext = xr::ExtensionSet::default();
    ext.khr_android_create_instance = true;
    ext.khr_vulkan_enable = true;
    ext.ext_hand_tracking = available.ext_hand_tracking;
    let instance = entry.create_instance(
        &xr::ApplicationInfo {
            application_name: app.name,
            application_version: 1,
            engine_name: "ThreeRT",
            engine_version: 1,
            api_version: xr::Version::new(1, 0, 0),
        },
        &ext,
        &[],
    )?;
    let system = instance.system(xr::FormFactor::HEAD_MOUNTED_DISPLAY)?;
    let props = instance.system_properties(system)?;
    let configs = instance.enumerate_view_configuration_views(system, STEREO)?;
    if configs.len() != 2
        || !instance
            .enumerate_environment_blend_modes(system, STEREO)?
            .contains(&OPAQUE)
    {
        return Err("Opaque stereo unavailable".into());
    }
    let w = configs[0]
        .recommended_image_rect_width
        .min(1280)
        .min(props.graphics_properties.max_swapchain_image_width / 2);
    let h = configs[0]
        .recommended_image_rect_height
        .min(1280)
        .min(props.graphics_properties.max_swapchain_image_height);
    let binding = graphics::binding(&instance, system)?;
    let (session, mut waiter, mut stream) =
        unsafe { instance.create_session::<xr::Vulkan>(system, &binding)? };
    let space =
        session.create_reference_space(xr::ReferenceSpaceType::LOCAL, xr::Posef::IDENTITY)?;
    let mut input = input::Input::new(&instance, &session, ext.ext_hand_tracking)?;
    let (format, texture_format) = graphics::format(&session)?;
    let mut chain = session.create_swapchain(&xr::SwapchainCreateInfo {
        create_flags: xr::SwapchainCreateFlags::EMPTY,
        usage_flags: xr::SwapchainUsageFlags::COLOR_ATTACHMENT,
        format: format.as_raw() as _,
        sample_count: 1,
        width: w * 2,
        height: h,
        face_count: 1,
        array_size: 1,
        mip_count: 1,
    })?;
    let images = chain.enumerate_images()?;
    log(&format!(
        "{}: {} Vulkan images, {w}x{h} per eye",
        props.system_name,
        images.len()
    ));
    // Declared after the swapchain and before Page. Drop Page first, drain
    // queued work, then drop the borrowed handles before destroying the chain.
    let mut targets = graphics::Targets::new(images.len());
    let page = page::Page::new(app, 2 * w, h)?;
    let mut buf = xr::EventDataBuffer::new();
    let mut running = false;
    let mut frames = 0;
    let mut intervals = Vec::<f32>::with_capacity(300);
    let mut host_work = Vec::<f32>::with_capacity(300);
    let mut mode = SAMPLE_MODE.get();
    let mut previous_submit: Option<std::time::Instant> = None;
    let mut stopping = false;
    let mut focused = false;
    let mut _output = None;
    loop {
        while let Some(event) = instance.poll_event(&mut buf)? {
            match event {
                xr::Event::SessionStateChanged(e) => {
                    use xr::SessionState as S;
                    log(&format!("XR state {:?}", e.state()));
                    focused = e.state() == S::FOCUSED;
                    if !focused {
                        input.clear();
                    }
                    previous_submit = None;
                    intervals.clear();
                    host_work.clear();
                    _output = if focused { (app.on_focus)() } else { None };
                    match e.state() {
                        S::READY => {
                            session.begin(STEREO)?;
                            running = true;
                        }
                        S::STOPPING => {
                            session.end()?;
                            // An Activity may stay stopped without dropping the page.
                            // Persist compiled pipelines outside the headset frame loop.
                            if !webgpu::gpu::is_lost() {
                                if let Some(gpu) = webgpu::gpu() {
                                    gpu.save_pipeline_cache();
                                }
                            }
                            running = false;
                        }
                        S::EXITING | S::LOSS_PENDING => return Ok(()),
                        _ => {}
                    }
                }
                xr::Event::InstanceLossPending(_) => return Ok(()),
                _ => {}
            }
        }
        if STOP.load(Ordering::Acquire) {
            if !running {
                return Ok(());
            }
            if !stopping {
                session.request_exit()?;
                stopping = true;
            }
        }
        if !running {
            std::thread::sleep(Duration::from_millis(15));
            continue;
        }
        let state = waiter.wait()?;
        let work_start = std::time::Instant::now();
        stream.begin()?;
        let time = state.predicted_display_time;
        if !state.should_render {
            stream.end(time, OPAQUE, &[])?;
            continue;
        }
        let located = session.locate_views(STEREO, time, &space);
        let (flags, views) = match located {
            Ok(pair) => pair,
            Err(e) => {
                stream.end(time, OPAQUE, &[])?;
                return Err(e.into());
            }
        };
        if views.len() != 2
            || !flags.contains(
                xr::ViewStateFlags::ORIENTATION_VALID | xr::ViewStateFlags::POSITION_VALID,
            )
        {
            stream.end(time, OPAQUE, &[])?;
            continue;
        }
        let eyes = [view_data(&views[0]), view_data(&views[1])];
        if !eyes.iter().flatten().all(|v| v.is_finite()) {
            stream.end(time, OPAQUE, &[])?;
            continue;
        }
        let hands = if focused {
            input.sample(&session, &space, time)
        } else {
            input.clear();
            [None; 2]
        };
        let hands = hands.map(|ray| ray.filter(|r| r.iter().all(|v| v.is_finite())));
        let draw = (|| -> Result<bool> {
            let i = chain.acquire_image()? as usize;
            chain.wait_image(xr::Duration::INFINITE)?;
            // Only touch the borrowed image between wait and release. Finish
            // submission on the bound queue, including the canvas blit.
            let result = (|| -> Result<bool> {
                let target = targets.get(i, || unsafe {
                    graphics::wrap(images[i] as u64, 2 * w, h, texture_format)
                })?;
                Ok(page.draw(target, &eyes, &hands, focused, &input.joints, input.pressed)?)
            })();
            chain.release_image()?;
            result
        })();
        match draw {
            Ok(true) => {}
            Ok(false) => {
                stream.end(time, OPAQUE, &[])?;
                continue;
            }
            Err(e) => {
                stream.end(time, OPAQUE, &[])?;
                return Err(e);
            }
        }
        let projections = [0usize, 1].map(|eye| {
            let rect = xr::Rect2Di {
                offset: xr::Offset2Di {
                    x: (eye as u32 * w) as i32,
                    y: 0,
                },
                extent: xr::Extent2Di {
                    width: w as i32,
                    height: h as i32,
                },
            };
            xr::CompositionLayerProjectionView::new()
                .pose(views[eye].pose)
                .fov(views[eye].fov)
                .sub_image(
                    xr::SwapchainSubImage::new()
                        .swapchain(&chain)
                        .image_array_index(0)
                        .image_rect(rect),
                )
        });
        stream.end(
            time,
            OPAQUE,
            &[&xr::CompositionLayerProjection::new()
                .space(&space)
                .views(&projections)],
        )?;
        frames += 1;
        // Submission cadence includes xrWaitFrame. Host work begins after wait,
        // and includes image acquisition, JS, encoding and xrEndFrame.
        if focused {
            if mode != SAMPLE_MODE.get() {
                mode = SAMPLE_MODE.get();
                intervals.clear();
                host_work.clear();
                previous_submit = None;
            }
            let now = std::time::Instant::now();
            if let Some(last) = previous_submit.replace(now) {
                intervals.push((now - last).as_secs_f32() * 1000.);
                host_work.push((now - work_start).as_secs_f32() * 1000.);
            }
            if intervals.len() == 300 {
                intervals.sort_unstable_by(f32::total_cmp);
                host_work.sort_unstable_by(f32::total_cmp);
                let hz = 300000. / intervals.iter().sum::<f32>();
                let period = state.predicted_display_period.as_nanos() as f32 / 1e6;
                let late = intervals.iter().filter(|ms| **ms > 1.5 * period).count();
                log(&format!(
                    "XR sample [{mode}] 300 pairs {hz:.1}/s interval p50 {:.2} p95 {:.2} ms host p95 {:.2} ms period {period:.2} ms long intervals {late}",
                    intervals[149], intervals[284], host_work[284]
                ));
                intervals.clear();
                host_work.clear();
            }
        }
        if frames == 1 || frames % 300 == 0 {
            let valid = input.joints.each_ref().map(|h| {
                h.as_ref()
                    .map_or(0, |d| d.chunks_exact(4).filter(|j| j[3] > 0.).count())
            });
            log(&format!(
                "Hands valid joints L/R {valid:?} select {:?}",
                input.pressed
            ));
            log(&format!(
                "Submitted stereo frame {frames}, {} input rays",
                hands.iter().flatten().count()
            ))
        }
    }
}
