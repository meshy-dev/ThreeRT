fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("android") {
        return;
    }
    println!("cargo:rerun-if-env-changed=THREERT_JSC_LIB_DIR");
    let dir = std::env::var_os("THREERT_JSC_LIB_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            std::path::PathBuf::from(std::env::var_os("HOME").expect("HOME"))
                .join(".cache/threert-android/modern/oven-groups")
        });
    println!("cargo:rerun-if-changed={}", dir.join("libjsc.so").display());
    println!("cargo:rustc-link-search=native={}", dir.display());
    for lib in ["jsc", "log", "c++_shared"] {
        println!("cargo:rustc-link-lib={lib}");
    }
    println!("cargo:rustc-link-arg=-Wl,-z,max-page-size=16384");
    println!("cargo:rustc-link-arg=-Wl,--no-undefined");
    println!("cargo:rustc-link-arg=-Wl,--wrap=JSGlobalContextRelease");
}
