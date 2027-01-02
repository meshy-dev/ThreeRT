mod audio;
use jni_sys::{JNIEnv, jobject, jstring};
use threert_openxr::{Application, launch, stop};

fn install(c: jsc::Ctx) {
    let sky = include_bytes!("../../out/sky.rgba");
    c.global()
        .set(c, "__orbitSky", jsc::array_buffer(c, sky.to_vec()));
    c.global().set(
        c,
        "__orbitSound",
        c.function(|c, _, args| {
            if let Some(id) = args.first() {
                audio::play(id.to_i32(c));
            }
            Ok(c.undefined())
        }),
    );
}

#[unsafe(no_mangle)]
extern "system" fn Java_dev_threert_orbitxr_Orbit_stopXR(_: *mut JNIEnv, _: jobject) {
    stop();
}

#[unsafe(no_mangle)]
unsafe extern "system" fn Java_dev_threert_orbitxr_Orbit_runXR(
    env: *mut JNIEnv,
    activity: jobject,
) -> jstring {
    let app = Application {
        name: "Orbit Breaker",
        script: include_str!("../../out/game.js"),
        install,
        on_focus: || {
            audio::Output::start()
                .map(|output| Box::new(output) as Box<dyn std::any::Any>)
                .map_err(|code| threert_openxr::log(&format!("AAudio unavailable: {code}")))
                .ok()
        },
    };
    unsafe { launch(app, env, activity) }
}
