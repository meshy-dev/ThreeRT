//! The app's files: on Android `asset:<path>` is inside the APK (AAssetManager: no copy to disk on
//! install), everywhere else a path.
use std::path::Path;

pub fn read(p: &Path) -> std::io::Result<Vec<u8>> {
    #[cfg(target_os = "android")]
    {
        crate::android::read(&p.to_string_lossy())
    }
    #[cfg(not(target_os = "android"))]
    {
        std::fs::read(p)
    }
}

pub fn read_to_string(p: &Path) -> std::io::Result<String> {
    String::from_utf8(read(p)?).map_err(std::io::Error::other)
}
