# web-audio-api 1.8.0, patched for ThreeRT

This is web-audio-api 1.8.0 from crates.io (MIT, `LICENSE`; upstream commit c7908bb7). `runtime/crates/audio` uses it
as the audio graph of Web Audio (docs/WEB-AUDIO.md). ThreeRT makes seven changes.

1. **A context whose host owns the output** (`src/context/hosted.rs`, with `skip`, `has_events`, `removed_nodes` and
   `garbage_consumer` in `src/render/thread.rs` and `clear_handlers` in `src/events.rs`). Upstream's `AudioContext`
   owns a device stream and the stream owns the graph. When the device goes, the graph goes with it, and calls that
   wait for the render thread never return. `HostedAudioContext::new` returns the control side and a `HostRenderer`.
   The host pulls frames from the renderer on any thread, into any device or none. Neither side waits for the other,
   events are delivered on the thread that calls `handle_events`, and `skip` moves time on while the output rests.
2. **A node's id is used again only after its events are delivered** (`src/render/graph.rs`, `src/context/hosted.rs`
   `RemovedNodes`). Upstream recycles an id as soon as the node leaves the graph. A new source could then receive the
   pending `ended` event of the old one, and its own was lost. The handlers of a removed node are dropped with it.
3. **A value curve that overlaps another event is dropped** (`src/param.rs`). Upstream asserts this in the audio
   callback, which ends a program built with `panic = "abort"`. The caller checks the overlap first and reports it.
4. **A wave shaper's curve can be replaced or cleared** (`src/node/waveshaper.rs`), as browsers allow.
5. **`media` feature** (`Cargo.toml`): media elements, the media recorder and `decode_audio_data`, with creek, hound and
   symphonia. On by default as upstream, off in ThreeRT, which decodes sound files itself.
6. **HRTF panning sounds as in browsers** (`src/node/panner.rs`, `resources`). Upstream swaps the up and front axes on the
   way to the response sphere, so a sound in front was rendered with the response for one overhead. The responses are
   now the `Composite` set of WebKit and Chromium instead of those of one listener (IRC_1003), whose two ears differ.
   Compared with a Chromium browser at 200, 440, 1000 and 4000 Hz, levels at each ear are within 4 dB and equal for
   mirrored positions. Before, they were up to 9 dB lower. `resources/composite.mjs` builds the file.
7. `Cargo.toml` leaves out the development dependencies, examples and benchmarks, and allows unused code, which the
   device backends leave when they are off.

The library's own tests need upstream's `samples` directory, which is not here. To run them, copy it from the upstream
commit into this directory, add upstream's development dependencies, and run `cargo test --lib`.
