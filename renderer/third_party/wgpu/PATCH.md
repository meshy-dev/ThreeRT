# wgpu 30.0.1, patched for ThreeRT

See `../wgpu-core/PATCH.md` and `../wgpu-hal/PATCH.md`:
- partial dirty-range TLAS updates (`src/api/tlas.rs`, `src/api/device.rs`, `src/backend/wgpu_core.rs`);
- display-compositor timed presentation (`Surface::supports_timed_present`, `Queue::present_after` in `src/api/surface.rs`,
  `src/api/queue.rs`, `src/dispatch.rs`, `src/backend/wgpu_core.rs`).
