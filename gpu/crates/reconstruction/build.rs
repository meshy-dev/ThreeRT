fn main() {
    // `cfg(dlss)`: the `dlss` feature on a target NGX supports (x86-64 Windows or Linux); elsewhere it builds nothing.
    println!("cargo:rustc-check-cfg=cfg(dlss)");
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if std::env::var_os("CARGO_FEATURE_DLSS").is_some()
        && std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("x86_64")
        && (os == "windows" || os == "linux")
    {
        println!("cargo:rustc-cfg=dlss");
    }
    println!("cargo:rustc-check-cfg=cfg(fsr_sdk)");
    if os == "windows"
        && std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("x86_64")
        && std::env::var_os("CARGO_FEATURE_FSR").is_some()
    {
        println!("cargo:rerun-if-env-changed=FSR_SDK");
        println!("cargo:rerun-if-env-changed=VULKAN_SDK");
        let sdk = std::path::PathBuf::from(
            std::env::var_os("FSR_SDK").expect("set FSR_SDK to the FSR SDK 2.4 root"),
        );
        let vk = std::path::PathBuf::from(std::env::var_os("VULKAN_SDK").expect("set VULKAN_SDK"));
        let kit = sdk.join("Kits/FidelityFX");
        println!(
            "cargo:rerun-if-changed={}",
            kit.join("api/include").display()
        );
        println!(
            "cargo:rerun-if-changed={}",
            kit.join("upscalers/include").display()
        );
        println!(
            "cargo:rerun-if-changed={}",
            kit.join("framegeneration/include").display()
        );
        println!("cargo:rerun-if-changed=src/fsr_sdk.cpp");
        println!("cargo:rerun-if-changed=src/fsr_sdk/frame_generation.h");
        println!("cargo:rerun-if-changed=src/fsr_sdk/common.h");
        println!("cargo:rerun-if-changed=src/fsr_sdk/dx12.cpp");
        cc::Build::new()
            .cpp(true)
            .std("c++17")
            .define("_WINDOWS", None)
            .include(kit)
            .include(vk.join("include"))
            .file("src/fsr_sdk.cpp")
            .file("src/fsr_sdk/dx12.cpp")
            .compile("threert_fsr");
        println!("cargo:rustc-cfg=fsr_sdk");
    }
    // `cfg(metalfx)`: Apple's platforms, where MetalFX's scalers exist (macOS 13 / iOS 16; the denoised one 26). The
    // framework is loaded at run time (metalfx.m), so the same binary runs on systems without it.
    println!("cargo:rustc-check-cfg=cfg(metalfx)");
    if os == "macos" || os == "ios" {
        println!("cargo:rustc-cfg=metalfx");
        println!("cargo:rerun-if-changed=src/metalfx.m");
        cc::Build::new()
            .file("src/metalfx.m")
            .flag("-fobjc-arc")
            .compile("threert_metalfx");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=Metal");
    }
}
