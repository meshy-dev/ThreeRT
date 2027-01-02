//! Compiled pipelines kept on disk between runs (a host's `GpuOptions::pipeline_cache`; THREERT_PIPELINE_CACHE=<directory>).
//! A phone's driver compiles a kernel for seconds (Adreno 740: ten), and every variant a game uses again each time it
//! is opened; with the cache the second opening reads what the first compiled (docs/RUNTIME.md "Android"). Off unless
//! a host names a directory; only where the backend has such a cache (Vulkan: wgpu's `PIPELINE_CACHE` feature).
//!
//! The file, one per adapter:
//!  - **Its name** is wgpu's key for the adapter (`wgpu::util::pipeline_cache_key`: backend, vendor, device), so two
//!    GPUs never read each other's. Inside, wgpu's own header holds the driver's cache identity: data from another
//!    driver version is not used (`fallback`: an empty cache then, and the next save replaces the file).
//!  - **Its bytes** are what `wgpu::PipelineCache::get_data` returned, sealed: a magic, the length and the data's
//!    SHA-256 before them. A file that is cut short, damaged or not ours is not handed to the driver (which need not
//!    check what it is given); it counts as no file.
//!  - **Two processes may share it** (two games of one app, a game opened twice). A save writes the whole file under
//!    a name of its own (process id, a count) beside it and renames it over the old one: a reader finds the old file
//!    or the new one, whole, and a process stopped halfway leaves the old one. The last save wins; what the other
//!    process compiled meanwhile is compiled once more, by whoever misses it, and saved then.
//!  - **It can be saved while the program runs** (`settle`): once nothing is being compiled and nothing has been for a
//!    moment, away from the thread that draws. A program that is stopped or crashes keeps what it has compiled.
//!  - **It may be deleted** at any time, and is not read past `MAX_BYTES` (a cache nobody cleared starts again).

use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAGIC: &[u8; 8] = b"3RTPIPE1";
const HEADER: usize = 8 + 8 + 32;
/// The largest file read: past it the cache starts empty (every kernel variant of every game ever opened adds to it).
pub const MAX_BYTES: u64 = 256 << 20;
/// A save's own file that old was left by a process that stopped: removed when the cache is opened.
const STALE: Duration = Duration::from_secs(600);
/// `settle` saves once no pipeline has been compiled for this long.
const QUIET: Duration = Duration::from_secs(2);
/// But never this soon after another save. The data of a large game is hundreds of megabytes, and to read, hash and write
/// all of it for every late pipeline would slow the frames.
const REST: Duration = Duration::from_secs(60);

/// The file's bytes for a cache's data.
pub fn seal(data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER + data.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&(data.len() as u64).to_le_bytes());
    out.extend_from_slice(&Sha256::digest(data));
    out.extend_from_slice(data);
    out
}

/// The cache's data in a file's bytes, if they are what `seal` wrote.
pub fn unseal(file: &[u8]) -> Option<&[u8]> {
    let (head, data) = file.split_at_checked(HEADER)?;
    let len = u64::from_le_bytes(head[8..16].try_into().ok()?);
    (&head[..8] == MAGIC && len == data.len() as u64 && head[16..] == Sha256::digest(data)[..])
        .then_some(data)
}

/// The cache file's name for an adapter (None: its backend has no pipeline cache).
pub fn file_name(info: &wgpu::AdapterInfo) -> Option<String> {
    wgpu::util::pipeline_cache_key(info).map(|key| format!("{key}.bin"))
}

/// `bytes` as the whole of `path`: written beside it under a name no other save has, then renamed over it.
fn write_whole(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    static SAVES: AtomicU64 = AtomicU64::new(0);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(
        ".{}.{}.tmp",
        std::process::id(),
        SAVES.fetch_add(1, Ordering::Relaxed)
    ));
    let tmp = path.with_file_name(name);
    let done = std::fs::write(&tmp, bytes).and_then(|_| std::fs::rename(&tmp, path));
    if done.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    done
}

/// Removes the saves' own files beside `path` that a stopped process left (`STALE`).
fn sweep(path: &Path) {
    let (Some(dir), Some(name)) = (path.parent(), path.file_name().and_then(|n| n.to_str())) else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for e in entries.flatten() {
        let ours = e
            .file_name()
            .to_str()
            .is_some_and(|n| n.starts_with(name) && n.ends_with(".tmp"));
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > STALE);
        if ours && old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// The sealed data of the file at `path`, if there is one to use.
fn load(path: &Path) -> Option<Vec<u8>> {
    if std::fs::metadata(path).ok()?.len() > MAX_BYTES {
        return None;
    }
    let file = std::fs::read(path).ok()?;
    unseal(&file).map(|d| d.to_vec())
}

/// What is made with a cache, on any thread.
#[derive(Default)]
struct Work {
    making: AtomicUsize,
    made: AtomicU64,
}

/// The cache, for as long as one pipeline is being made with it. It counts as made when this is dropped, so keep it until
/// then: a save in between would miss it.
pub struct Making {
    cache: wgpu::PipelineCache,
    work: Option<Arc<Work>>,
}

impl Making {
    /// With a cache that somebody else saves.
    pub fn elsewhere(cache: wgpu::PipelineCache) -> Self {
        Self { cache, work: None }
    }
}

impl std::ops::Deref for Making {
    type Target = wgpu::PipelineCache;
    fn deref(&self) -> &wgpu::PipelineCache {
        &self.cache
    }
}

impl Drop for Making {
    fn drop(&mut self) {
        if let Some(work) = &self.work {
            // In this order: who sees that nothing is being made sees all that was.
            work.made.fetch_add(1, Ordering::Relaxed);
            work.making.fetch_sub(1, Ordering::Release);
        }
    }
}

/// When to save, from what is seen at each look.
#[derive(Default)]
pub struct Pace {
    seen: u64,
    changed: Option<Instant>,
    asked: u64,
    last: Option<Instant>,
}

impl Pace {
    fn due(&mut self, making: usize, made: u64, now: Instant) -> bool {
        if making > 0 || made != self.seen {
            self.seen = made;
            self.changed = Some(now);
            return false;
        }
        let past = |t: Option<Instant>, d| t.is_none_or(|t| now.duration_since(t) >= d);
        let due = made != self.asked && past(self.changed, QUIET) && past(self.last, REST);
        if due {
            (self.asked, self.last) = (made, Some(now));
        }
        due
    }
}

/// What the file has.
struct Saved {
    /// How many pipelines had been made.
    made: u64,
    /// The SHA-256 of the data: a save of the same data writes nothing.
    hash: [u8; 32],
}

/// A device's pipeline cache and its file.
pub struct PipelineCache {
    cache: wgpu::PipelineCache,
    path: PathBuf,
    work: Arc<Work>,
    saved: Mutex<Saved>,
}

impl PipelineCache {
    /// The feature the device must be made with for `open`, if the adapter has a cache to keep in `dir`.
    pub fn feature(adapter: &wgpu::Adapter, info: &wgpu::AdapterInfo) -> Option<wgpu::Features> {
        (adapter.features().contains(wgpu::Features::PIPELINE_CACHE) && file_name(info).is_some())
            .then_some(wgpu::Features::PIPELINE_CACHE)
    }

    /// The cache of `device` (made with `feature`), filled from its file in `dir` when that holds this adapter's data.
    pub fn open(
        device: &wgpu::Device,
        dir: &Path,
        info: &wgpu::AdapterInfo,
    ) -> Option<PipelineCache> {
        let path = dir.join(file_name(info)?);
        sweep(&path);
        let data = load(&path);
        // Safety: `data` is what `get_data` returned for an adapter of this key (the file's name), whole (`unseal`);
        // wgpu checks its own header against this adapter and driver, and with `fallback` starts empty otherwise.
        let cache = unsafe {
            device.create_pipeline_cache(&wgpu::PipelineCacheDescriptor {
                label: Some("threert"),
                data: data.as_deref(),
                fallback: true,
            })
        };
        let hash = data.map_or([0; 32], |d| Sha256::digest(&d).into());
        Some(PipelineCache {
            cache,
            path,
            work: Arc::default(),
            saved: Mutex::new(Saved { made: 0, hash }),
        })
    }

    /// The cache, for the descriptor of a pipeline about to be made here (the next `save` writes it).
    pub fn for_pipeline(&self) -> &wgpu::PipelineCache {
        self.work.made.fetch_add(1, Ordering::Relaxed);
        &self.cache
    }

    /// The same for a pipeline that takes a while, or that another thread makes later.
    pub fn making(&self) -> Making {
        self.work.making.fetch_add(1, Ordering::Relaxed);
        Making {
            cache: self.cache.clone(),
            work: Some(self.work.clone()),
        }
    }

    /// Saves if it is time to. For a thread that looks about once a second.
    pub fn settle(&self, pace: &mut Pace) {
        let making = self.work.making.load(Ordering::Acquire);
        if pace.due(
            making,
            self.work.made.load(Ordering::Relaxed),
            Instant::now(),
        ) {
            self.save();
        }
    }

    /// The cache to its file, if a pipeline was made since the last save and the data changed (a pipeline the cache
    /// already had changes nothing). A failure to write is not an error: the next save tries again, or the next run
    /// compiles again.
    pub fn save(&self) {
        self.save_data(|| self.cache.get_data());
    }

    fn save_data(&self, data: impl FnOnce() -> Option<Vec<u8>>) {
        // Held for all of it: of two saves at once, the one with the older data could write last.
        let mut saved = self.saved.lock().unwrap_or_else(|e| e.into_inner());
        // Before the data is read. What is made meanwhile may not be in it.
        let made = self.work.made.load(Ordering::Acquire);
        if made == saved.made {
            return;
        }
        let Some(data) = data() else {
            return;
        };
        let hash: [u8; 32] = Sha256::digest(&data).into();
        if hash == saved.hash || write_whole(&self.path, &seal(&data)).is_ok() {
            *saved = Saved { made, hash };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "threert-pipeline-cache-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    /// A file is used only if it is whole and ours: cut short, a byte changed, another length, another magic, or the
    /// bare data without the seal all count as no file.
    #[test]
    fn only_a_whole_file_is_used() {
        let data: Vec<u8> = (0..1000u32).flat_map(|k| k.to_le_bytes()).collect();
        let file = seal(&data);
        assert_eq!(unseal(&file), Some(&data[..]));
        assert_eq!(unseal(&seal(&[])), Some(&[][..]));
        assert_eq!(unseal(&file[..file.len() - 1]), None);
        assert_eq!(unseal(&file[..HEADER - 1]), None);
        assert_eq!(unseal(&[]), None);
        assert_eq!(unseal(&data), None);
        let mut flipped = file.clone();
        *flipped.last_mut().unwrap() ^= 1;
        assert_eq!(unseal(&flipped), None);
        let mut longer = file.clone();
        longer.push(0);
        assert_eq!(unseal(&longer), None);
        let mut other = file;
        other[0] = b'4';
        assert_eq!(unseal(&other), None);
    }

    /// The file is named for the adapter (wgpu's key: backend, vendor, device), so another GPU's is another file; a
    /// backend without a pipeline cache has none.
    #[test]
    fn the_file_is_named_for_the_adapter() {
        let mut adreno =
            wgpu::AdapterInfo::new(wgpu::DeviceType::IntegratedGpu, wgpu::Backend::Vulkan);
        (adreno.vendor, adreno.device) = (0x5143, 0x43050a01);
        let name = file_name(&adreno).unwrap();
        assert_eq!(
            name,
            format!("{}.bin", wgpu::util::pipeline_cache_key(&adreno).unwrap())
        );
        assert!(
            name.contains(&0x5143.to_string()) && name.contains(&0x43050a01u32.to_string()),
            "{name}"
        );
        let mut other = adreno.clone();
        other.device += 1;
        assert_ne!(file_name(&other), Some(name));
        assert_eq!(
            file_name(&wgpu::AdapterInfo::new(
                wgpu::DeviceType::IntegratedGpu,
                wgpu::Backend::Metal
            )),
            None
        );
    }

    /// Saves from several threads at once (as two processes would: each under a name of its own, renamed over the
    /// file) leave one whole file that is one of theirs, and no file of a save behind; a reader meanwhile never sees
    /// a file that is not whole.
    #[test]
    fn concurrent_saves_leave_a_whole_file() {
        let dir = scratch("saves");
        let path = dir.join("cache.bin");
        let blobs: Vec<Vec<u8>> = (0..8u8).map(|k| vec![k; 200_000 + k as usize]).collect();
        write_whole(&path, &seal(&blobs[0])).unwrap();
        std::thread::scope(|s| {
            for b in &blobs {
                let path = &path;
                s.spawn(move || {
                    for _ in 0..20 {
                        write_whole(path, &seal(b)).unwrap();
                    }
                });
            }
            for _ in 0..200 {
                let file = std::fs::read(&path).unwrap();
                assert!(
                    unseal(&file).is_some(),
                    "a reader saw a file that is not whole ({} bytes)",
                    file.len()
                );
            }
        });
        let last = load(&path).expect("a whole file");
        assert!(blobs.contains(&last));
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            1,
            "the saves' own files are gone"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// What a stopped process left is swept when it is old, a file that is not whole is not loaded, and neither is one
    /// past the size limit's check (a directory in its place: no file).
    #[test]
    fn a_damaged_file_and_a_stopped_save_are_ignored() {
        let dir = scratch("stale");
        let path = dir.join("cache.bin");
        write_whole(&path, &seal(b"pipelines")).unwrap();
        assert_eq!(load(&path).as_deref(), Some(&b"pipelines"[..]));
        // A save in progress (young) stays; one from long ago goes.
        let (young, old) = (dir.join("cache.bin.1.0.tmp"), dir.join("cache.bin.2.0.tmp"));
        std::fs::write(&young, b"half").unwrap();
        std::fs::write(&old, b"half").unwrap();
        let long_ago = std::time::SystemTime::now() - 2 * STALE;
        std::fs::File::options()
            .write(true)
            .open(&old)
            .unwrap()
            .set_modified(long_ago)
            .unwrap();
        sweep(&path);
        assert!(young.exists() && !old.exists() && path.exists());
        // Cut short on disk (a copy that failed, a full disk): no file.
        let whole = std::fs::read(&path).unwrap();
        std::fs::write(&path, &whole[..whole.len() - 3]).unwrap();
        assert_eq!(load(&path), None);
        assert_eq!(load(&dir.join("missing.bin")), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A cache on a device that makes nothing. Its data is what a test gives `save_data`.
    fn fixture(dir: &Path) -> PipelineCache {
        let (device, _) = wgpu::Device::noop(&wgpu::DeviceDescriptor {
            required_features: wgpu::Features::PIPELINE_CACHE,
            ..Default::default()
        });
        let info = wgpu::AdapterInfo::new(wgpu::DeviceType::Other, wgpu::Backend::Vulkan);
        PipelineCache::open(&device, dir, &info).unwrap()
    }

    fn give(data: &[u8]) -> impl FnOnce() -> Option<Vec<u8>> {
        let data = data.to_vec();
        || Some(data)
    }

    fn unread() -> Option<Vec<u8>> {
        panic!("there is nothing to save")
    }

    #[test]
    fn it_is_time_to_save_after_a_pause_but_not_too_often() {
        let start = Instant::now();
        let mut pace = Pace::default();
        let mut due = |making, made, ms| pace.due(making, made, start + Duration::from_millis(ms));
        assert!(!due(0, 0, 0) && !due(0, 0, 100_000), "nothing was made");
        // Some at once, then one that takes ten seconds. The pause begins when it is made.
        assert!(!due(0, 5, 200_000) && !due(0, 5, 201_999));
        assert!(!due(1, 5, 202_000) && !due(1, 5, 210_000));
        assert!(!due(0, 6, 211_000) && !due(0, 6, 212_999));
        assert!(due(0, 6, 213_000));
        assert!(!due(0, 6, 214_000) && !due(0, 6, 400_000), "once");
        assert!(!due(0, 7, 401_000) && due(0, 7, 403_000));
        // A minute from one to the next, however long the pause is.
        assert!(!due(0, 8, 404_000) && !due(0, 8, 462_999));
        assert!(due(0, 8, 463_000));
        // One that is made between two looks begins the pause again, too.
        assert!(!due(0, 9, 600_000) && !due(0, 10, 602_000) && !due(0, 10, 603_999));
        assert!(due(0, 10, 604_000));
    }

    #[test]
    fn a_pipeline_that_another_thread_makes_later_is_in_the_next_save() {
        let dir = scratch("later");
        let cache = fixture(&dir);
        let path = &cache.path;
        let count = || {
            (
                cache.work.making.load(Ordering::Relaxed),
                cache.work.made.load(Ordering::Relaxed),
            )
        };
        cache.save_data(unread);
        assert!(!path.exists());
        // It waits in a queue while a save goes by.
        let queued = cache.making();
        cache.for_pipeline();
        cache.save_data(give(b"one"));
        assert_eq!((count(), load(path)), ((1, 1), Some(b"one".to_vec())));
        std::thread::scope(|s| {
            s.spawn(move || drop(queued));
        });
        assert_eq!(count(), (0, 2));
        // And another is made while that data is written.
        cache.save_data(|| {
            drop(cache.making());
            Some(b"two".to_vec())
        });
        cache.save_data(give(b"three"));
        assert_eq!(load(path).as_deref(), Some(&b"three"[..]));
        cache.save_data(unread);
        // One that panics, and one that nobody wants any more, are not waited for.
        let made = cache.making();
        std::thread::scope(|s| {
            let panics = s.spawn(move || {
                let _made = made;
                std::panic::resume_unwind(Box::new(()));
            });
            assert!(panics.join().is_err());
        });
        let unwanted: Box<dyn FnOnce()> = Box::new({
            let making = cache.making();
            move || drop(making)
        });
        assert_eq!(count(), (1, 4));
        drop(unwanted);
        assert_eq!(count(), (0, 5));
        // What somebody else saves is not counted here.
        drop(Making::elsewhere(cache.cache.clone()));
        assert_eq!(count(), (0, 5));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn of_two_saves_at_once_the_newer_data_stays() {
        let dir = scratch("order");
        let cache = &fixture(&dir);
        cache.for_pipeline();
        let (reading, read) = std::sync::mpsc::channel();
        std::thread::scope(|s| {
            s.spawn(move || {
                cache.save_data(|| {
                    let _ = reading.send(());
                    std::thread::sleep(Duration::from_millis(100));
                    Some(b"old".to_vec())
                })
            });
            read.recv().unwrap();
            cache.for_pipeline();
            cache.save_data(give(b"new"));
        });
        assert_eq!(load(&cache.path).as_deref(), Some(&b"new"[..]));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_save_that_fails_is_made_up_for_and_the_same_data_is_not_written_again() {
        let dir = scratch("retry");
        let cache = fixture(&dir);
        let path = &cache.path;
        // A file where the directory should be.
        std::fs::write(&dir, b"").unwrap();
        cache.for_pipeline();
        cache.save_data(give(b"data"));
        cache.save_data(|| None);
        assert!(!path.exists());
        std::fs::remove_file(&dir).unwrap();
        cache.save_data(give(b"data"));
        assert_eq!(load(path).as_deref(), Some(&b"data"[..]));
        // The next run finds all its pipelines in the file, and leaves it alone.
        let next = fixture(&dir);
        std::fs::remove_file(path).unwrap();
        next.for_pipeline();
        next.save_data(give(b"data"));
        assert!(!path.exists());
        next.save_data(unread);
        // Nor does it write its own data twice.
        next.for_pipeline();
        next.save_data(give(b"more"));
        std::fs::remove_file(path).unwrap();
        next.for_pipeline();
        next.save_data(give(b"more"));
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
