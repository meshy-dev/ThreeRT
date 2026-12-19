//! Host-side samples for the headless frame loop. No GPU timestamp readback
//! or JSON serialization occurs inside the reported wall-clock interval.
use super::webgpu;
use jsc::{Ctx, Value};
use std::time::Duration;

pub fn install(c: Ctx) {
    c.eval(include_str!("cpu.js"), "cpu.js")
        .expect("CPU profile setup");
}

pub fn begin(c: Ctx, sys: Value) {
    c.call(sys.get(c, "beginCpuSample"), Some(sys), &[])
        .expect("begin CPU profile");
    webgpu::begin_bridge_profile();
}

pub fn sample(c: Ctx, sys: Value, frame: u32, callback: Duration, turn: Duration, total: Duration) {
    let stats = webgpu::take_stats();
    let b = stats.bridge.expect("missing bridge sample");
    let raw = c
        .call(sys.get(c, "takeCpuSample"), Some(sys), &[])
        .expect("end CPU profile")
        .to_string(c);
    let js: serde_json::Value = serde_json::from_str(&raw).expect("invalid CPU sample");
    let point = serde_json::json!({
        "frame": frame, "frameNs": total.as_nanos(), "turnNs": turn.as_nanos(),
        "callbackNs": callback.as_nanos(),
        "js": js, "writes": stats.writes, "draws": stats.draws, "passes": stats.passes,
        "writeBytes": stats.write_bytes, "writeReadNs": b.write_capture_ns,
        "uploadBytes": stats.upload_bytes, "uploadOps": stats.upload_ops,
        "stageNs": stats.write_ns - b.write_capture_ns,
        "commandBytes": b.command_bytes, "commandReadNs": stats.finish_ns,
        "submitBytes": b.submit_bytes, "submitReadNs": b.submit_read_ns,
        "submitWorkNs": b.submit_work_ns, "rayBytes": b.ray_bytes,
        "asyncCallbacks": stats.async_callbacks,
        "asyncSubmits": stats.async_submits, "replayNs": stats.replay_ns, "replayWaitNs": stats.replay_wait_ns,
        "replayStageNs": stats.replay_stage_ns, "replayQueueNs": stats.replay_queue_ns,
        "raySectionBytes": b.ray_section_bytes,
        "rayReadNs": b.ray_read_ns, "rayWorkNs": b.ray_work_ns, "rayStagingNs": b.ray_staging_ns,
    });
    eprintln!("[cpu-profile] {point}");
}
