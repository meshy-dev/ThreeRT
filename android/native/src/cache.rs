//! Vulkan's opaque pipeline data never crosses the JS or network bridge.
//! Only the app's private code-cache directory is used. Device/driver identity
//! and file integrity are verified before any bytes reach the Vulkan driver.
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::Path,
};

const MAGIC: &[u8; 8] = b"TRWGPU01";
const HEADER: usize = MAGIC.len() + 32 + 32;
const MAX_BYTES: usize = 32 * 1024 * 1024;
type Key = [u8; 32];

fn read(path: &Path, key: &Key) -> Option<Vec<u8>> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(target_os = "android")]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK);
        let meta = fs::symlink_metadata(path).ok()?;
        if !meta.is_file() || meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::geteuid() } {
            return None;
        }
    }
    let mut file = options.open(path).ok()?;
    let size = usize::try_from(file.metadata().ok()?.len())
        .ok()?
        .checked_sub(HEADER)?;
    if !(1..=MAX_BYTES).contains(&size) {
        return None;
    }
    let mut header = [0u8; HEADER];
    file.read_exact(&mut header).ok()?;
    if !header.starts_with(MAGIC) || &header[8..40] != key {
        return None;
    }
    let mut bytes = vec![0; size];
    file.read_exact(&mut bytes).ok()?;
    let digest = Sha256::digest(&bytes);
    (header[40..] == digest[..]).then_some(bytes)
}

fn save(path: &Path, key: &Key, bytes: &[u8]) -> io::Result<()> {
    if !(1..=MAX_BYTES).contains(&bytes.len()) {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "pipeline cache size"));
    }
    let tmp = path.with_extension("partial");
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    // Only the dedicated writer uses this file. An interrupted save leaves the
    // previous complete file untouched and a disposable .partial.
    let _ = fs::remove_file(&tmp);
    let mut f: File = opts.open(&tmp)?;
    let result = (|| {
        f.write_all(MAGIC)?;
        f.write_all(key)?;
        f.write_all(&Sha256::digest(bytes))?;
        f.write_all(bytes)?;
        f.sync_all()?;
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

#[cfg(target_os = "android")]
mod driver {
    use super::*;
    use std::{
        os::unix::fs::MetadataExt,
        sync::{Arc, Mutex, mpsc},
        time::{Duration, Instant},
    };

    struct Store {
        cache: wgpu::PipelineCache,
        initial_bytes: usize,
        writer: mpsc::SyncSender<()>,
    }
    // Reuse the cache between pages only while its Vulkan device is alive.
    static STORE: Mutex<Option<Arc<Store>>> = Mutex::new(None);

    fn open(dir: &Path) -> Option<Store> {
        let meta = fs::symlink_metadata(dir).ok()?;
        if !dir.is_absolute()
            || dir.file_name()? != "code_cache"
            || !meta.is_dir()
            || meta.uid() != unsafe { libc::geteuid() }
            || meta.mode() & 0o002 != 0
        {
            return None;
        }
        let device = webgpu::device();
        if !device.features().contains(wgpu::Features::PIPELINE_CACHE) {
            return None;
        }
        let info = webgpu::adapter().get_info();
        let name = wgpu::util::pipeline_cache_key(&info)?;
        let key: Key = Sha256::digest(format!("{name}|{info:?}")).into();
        let path = dir.join(format!("threert-{name}.bin"));
        let data = read(&path, &key);
        let initial_bytes = data.as_ref().map_or(0, Vec::len);
        // SAFETY: save() only receives this process's PipelineCache::get_data
        // output. Files are private and atomically replaced. read() validates
        // both the adapter-specific key and SHA-256. wgpu additionally validates
        // its format and the driver's UUID before passing data to the driver.
        let (cache, error) = webgpu::gpu::capture(|| unsafe {
            device.create_pipeline_cache(&wgpu::PipelineCacheDescriptor {
                label: Some("ThreeRT"),
                data: data.as_deref(),
                fallback: true,
            })
        });
        if let Some(error) = error {
            log::warn!("pipeline cache unavailable: {error}");
            return None;
        }
        let (writer, work) = mpsc::sync_channel::<()>(1);
        let handle = cache.clone();
        std::thread::Builder::new()
            .name("ThreeRT-cache".into())
            .spawn(move || {
                // A pipeline that came from the cache leaves it as it was.
                let mut saved = initial_bytes;
                while work.recv().is_ok() {
                    if let Some(data) = handle.get_data().filter(|data| data.len() != saved) {
                        saved = data.len();
                        match save(&path, &key, &data) {
                            Ok(()) => log::info!("saved Vulkan cache ({} bytes)", data.len()),
                            Err(e) => log::warn!("could not save Vulkan cache: {e}"),
                        }
                    }
                }
            })
            .ok()?;
        log::info!("Vulkan pipeline cache enabled, {initial_bytes} bytes supplied");
        Some(Store {
            cache,
            initial_bytes,
            writer,
        })
    }

    #[derive(Default)]
    pub struct DriverCache {
        store: Option<Arc<Store>>,
        changed: Option<Instant>,
    }
    impl DriverCache {
        pub fn install(tuned: bool, dir: Option<&str>) -> Self {
            let store = dir.filter(|_| tuned).and_then(|dir| {
                let mut active = STORE.lock().unwrap_or_else(|e| e.into_inner());
                if active.is_none() {
                    *active = Some(Arc::new(open(Path::new(dir))?));
                }
                active.clone()
            });
            webgpu::set_pipeline_cache(store.as_ref().map(|s| s.cache.clone()));
            Self { store, changed: None }
        }

        pub fn retire() {
            STORE.lock().unwrap_or_else(|e| e.into_inner()).take();
        }

        pub fn tick(&mut self, pipelines: u64) {
            if self.store.is_none() {
                return;
            }
            if pipelines > 0 {
                self.changed = Some(Instant::now());
            } else if self
                .changed
                .is_some_and(|t| t.elapsed() >= Duration::from_secs(2))
            {
                self.flush();
            }
        }

        pub fn flush(&mut self) {
            if let Some(store) = self.store.as_ref() {
                if self.changed.take().is_some() && !webgpu::gpu::is_lost() {
                    // A full channel means the worker already has a pending save.
                    let _ = store.writer.try_send(());
                }
            }
        }

        pub fn initial_bytes(&self) -> i64 {
            self.store.as_ref().map_or(0, |s| s.initial_bytes as i64)
        }
    }

    impl Drop for DriverCache {
        fn drop(&mut self) {
            self.flush();
            webgpu::set_pipeline_cache(None);
        }
    }
}

#[cfg(target_os = "android")]
pub use driver::DriverCache;

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pipeline_data_rejects_corruption_truncation_wrong_driver_and_interrupted_saves() {
        let dir = std::env::temp_dir().join(format!("threert-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("cache.bin");
        let key = [12; 32];
        let data = [3; 128];
        save(&path, &key, &data).unwrap();
        fs::write(path.with_extension("partial"), b"interrupted write").unwrap();
        assert_eq!(read(&path, &key).unwrap(), data);
        assert!(read(&path, &[13; 32]).is_none());
        let mut changed = fs::read(&path).unwrap();
        changed[HEADER] ^= 1;
        fs::write(&path, changed).unwrap();
        assert!(read(&path, &key).is_none());
        save(&path, &key, &data).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(HEADER as u64 + 3)
            .unwrap();
        assert!(read(&path, &key).is_none());
        assert!(save(&path, &key, &[]).is_err());
        fs::remove_file(&path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
