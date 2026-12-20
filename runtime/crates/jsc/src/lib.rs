//! JavaScript engine bindings for the desktop runtime.
//!
//! By default this re-exports PocketJS's JavaScriptCore guest (`pocket-guest-jsc`), which ships
//! with macOS/iOS at zero disk cost with full Apple ARM64 JIT tiers.
//! With `--features v8` it exposes the same handle/context API over V8 (`v8` crate) for Windows
//! and Linux A/B validation and deployment.
#[cfg(all(feature = "jsc", not(feature = "v8")))]
pub use pocket_guest_jsc::jsc::*;

#[cfg(feature = "v8")]
mod v8_backend;
#[cfg(feature = "v8")]
pub use v8_backend::*;
#[cfg(feature = "v8")]
pub use v8;

#[cfg(not(any(feature = "jsc", feature = "v8")))]
compile_error!("threert-jsc requires either the `jsc` or `v8` feature");
