//! With the `tsn` feature: links the page `tools/tsn/build.ts` compiled into `THREERT_TSN_PAGE`.
use std::path::PathBuf;

fn main() {
    println!("cargo::rerun-if-env-changed=THREERT_TSN_PAGE");
    if std::env::var_os("CARGO_FEATURE_TSN").is_none() {
        return;
    }
    let Some(dir) = std::env::var_os("THREERT_TSN_PAGE").map(PathBuf::from) else {
        // (`cargo check` needs no page)
        println!("cargo::warning=THREERT_TSN_PAGE names no compiled page (tools/tsn/build.ts): this will not link");
        return;
    };
    let library = dir.join("libthreert_page.a");
    assert!(library.is_file(), "THREERT_TSN_PAGE: no {}", library.display());
    println!("cargo::rerun-if-changed={}", library.display());
    println!("cargo::rustc-link-search=native={}", dir.display());
    println!("cargo::rustc-link-lib=static:-bundle=threert_page");
}
