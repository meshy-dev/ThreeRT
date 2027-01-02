fn main() {
    // `cfg(neural)`: the `neural` feature where there is Core ML to run networks with.
    println!("cargo:rustc-check-cfg=cfg(neural)");
    #[cfg(feature = "neural")]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-cfg=neural");
        println!("cargo:rerun-if-changed=src/neural.m");
        cc::Build::new().file("src/neural.m").flag("-fobjc-arc").flag("-mmacosx-version-min=13.0").compile("threert_neural");
        for framework in ["CoreML", "CoreVideo", "Foundation", "IOSurface", "Metal"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
}
