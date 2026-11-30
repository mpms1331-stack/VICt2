use std::fs::File;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};

use anyhow::{Context, Result};

use crate::Converter;

/// Identifies one conversion result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CacheKey(blake3::Hash);

impl CacheKey {
    pub fn new(converter: &dyn Converter, input: &[u8]) -> Self {
        Self::with_prefix(converter, &[], input)
    }

    /// Identifies a conversion by the converter, a stable key prefix, and
    /// input bytes without requiring callers to concatenate the prefix and
    /// input into a temporary allocation.
    pub fn with_prefix(converter: &dyn Converter, prefix: &[u8], input: &[u8]) -> Self {
        let mut h = blake3::Hasher::new();
        h.update(converter.id().as_bytes());
        h.update(&[0]);
        h.update(&converter.version().to_le_bytes());
        h.update(prefix);
        h.update(input);
        CacheKey(h.finalize())
    }

    pub fn to_hex(&self) -> String {
        self.0.to_hex().to_string()
    }
}

/// Content-addressed store under the user's cache directory.
#[derive(Debug, Clone)]
pub struct Cache {
    root: PathBuf,
    gates: Arc<Mutex<std::collections::HashMap<CacheKey, Weak<Mutex<()>>>>>,
}

impl Cache {
    /// Opens (creating) a cache at `root`. Refuses locations inside the repo.
    pub fn open(root: impl Into<PathBuf>) -> Result<Self> {
        let root = root.into();
        victory_core::ensure_outside_repo(&root)?;
        std::fs::create_dir_all(&root).with_context(|| format!("creating {}", root.display()))?;
        Ok(Cache { root, gates: Arc::default() })
    }

    /// Shared by clones of one cache so concurrent requests for the same
    /// content perform one conversion. Weak values keep the map bounded by
    /// entries that are actively being converted.
    fn gate(&self, key: CacheKey) -> Arc<Mutex<()>> {
        let mut gates = self.gates.lock().unwrap_or_else(|e| e.into_inner());
        gates.retain(|_, gate| gate.strong_count() > 0);
        if let Some(gate) = gates.get(&key).and_then(Weak::upgrade) {
            return gate;
        }
        let gate = Arc::new(Mutex::new(()));
        gates.insert(key, Arc::downgrade(&gate));
        gate
    }

    pub fn path_for(&self, key: &CacheKey) -> PathBuf {
        let hex = key.to_hex();
        self.root.join(&hex[..2]).join(&hex[2..])
    }

    /// Returns the cached output for `input`, converting it first if needed.
    pub fn get_or_convert(&self, converter: &dyn Converter, input: &[u8]) -> Result<PathBuf> {
        self.get_or_convert_with_prefix(converter, &[], input)
    }

    /// As [`get_or_convert`], with `prefix` included in the content key but
    /// not passed to the converter. This avoids copying large inputs merely
    /// to add a small version or settings fingerprint to their key.
    pub fn get_or_convert_with_prefix(&self, converter: &dyn Converter, prefix: &[u8], input: &[u8]) -> Result<PathBuf> {
        let key = CacheKey::with_prefix(converter, prefix, input);
        let path = self.path_for(&key);
        if path.is_file() {
            tracing::trace!(converter = converter.id(), key = %key.to_hex(), "cache hit");
            return Ok(path);
        }
        let gate = self.gate(key);
        let _same_key = gate.lock().unwrap_or_else(|e| e.into_inner());
        if path.is_file() {
            tracing::trace!(converter = converter.id(), key = %key.to_hex(), "cache hit after concurrent conversion");
            return Ok(path);
        }
        let output = converter
            .convert(input)
            .with_context(|| format!("converter {} v{}", converter.id(), converter.version()))?;
        let dir = path.parent().expect("hashed path has a parent");
        std::fs::create_dir_all(dir)?;
        // Write-then-rename so readers never see partial output.
        let (tmp, mut file) = tempfile_in(dir)?;
        let written = file.write_all(&output).and_then(|()| file.sync_all());
        drop(file);
        let published = written.and_then(|()| match std::fs::rename(&tmp, &path) {
            Ok(()) => Ok(()),
            // Another worker may have compiled this exact input after our
            // miss check. Its rename publishes a complete entry atomically;
            // treat that as our cache hit instead of failing pipeline creation.
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists && path.is_file() => {
                let _ = std::fs::remove_file(&tmp);
                Ok(())
            }
            Err(e) => Err(e),
        });
        if published.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        published?;
        Ok(path)
    }
}

fn tempfile_in(dir: &Path) -> io::Result<(PathBuf, File)> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    create_tempfile_in(dir, &COUNTER)
}

fn create_tempfile_in(dir: &Path, counter: &AtomicU64) -> io::Result<(PathBuf, File)> {
    // An interrupted writer can leave a file behind, and process IDs are
    // reused. Keep it intact and try a new name rather than failing a miss.
    for _ in 0..128 {
        let n = counter.fetch_add(1, Ordering::Relaxed);
        let path = dir.join(format!(".tmp-{}-{n}", std::process::id()));
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(file) => return Ok((path, file)),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "could not create a unique cache staging file after 128 attempts",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct Upper {
        version: u32,
        runs: AtomicUsize,
    }

    impl Converter for Upper {
        fn id(&self) -> &'static str {
            "test.upper"
        }
        fn version(&self) -> u32 {
            self.version
        }
        fn convert(&self, input: &[u8]) -> Result<Vec<u8>> {
            self.runs.fetch_add(1, Ordering::Relaxed);
            Ok(input.to_ascii_uppercase())
        }
    }

    #[test]
    fn converts_once_then_hits() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Cache::open(tmp.path().join("cache")).unwrap();
        let conv = Upper {
            version: 1,
            runs: AtomicUsize::new(0),
        };
        let a = cache.get_or_convert(&conv, b"abc").unwrap();
        let b = cache.get_or_convert(&conv, b"abc").unwrap();
        assert_eq!(a, b);
        assert_eq!(std::fs::read(&a).unwrap(), b"ABC");
        assert_eq!(conv.runs.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn interrupted_staging_file_is_ignored_and_next_request_resumes() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Cache::open(tmp.path().join("cache")).unwrap();
        let conv = Upper { version: 1, runs: AtomicUsize::new(0) };
        let key = CacheKey::new(&conv, b"shader");
        let final_path = cache.path_for(&key);
        std::fs::create_dir_all(final_path.parent().unwrap()).unwrap();
        std::fs::write(final_path.parent().unwrap().join(".tmp-interrupted"), b"part").unwrap();

        let published = cache.get_or_convert(&conv, b"shader").unwrap();
        assert_eq!(std::fs::read(&published).unwrap(), b"SHADER");
        assert_eq!(conv.runs.load(Ordering::Relaxed), 1);
        assert!(final_path.parent().unwrap().join(".tmp-interrupted").exists());
        assert_eq!(cache.get_or_convert(&conv, b"shader").unwrap(), published);
        assert_eq!(conv.runs.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn key_prefix_changes_cache_identity_without_changing_converter_input() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Cache::open(tmp.path().join("cache")).unwrap();
        let conv = Upper { version: 1, runs: AtomicUsize::new(0) };
        let first = cache.get_or_convert_with_prefix(&conv, b"build-a", b"shader").unwrap();
        let hit = cache.get_or_convert_with_prefix(&conv, b"build-a", b"shader").unwrap();
        let second = cache.get_or_convert_with_prefix(&conv, b"build-b", b"shader").unwrap();

        assert_eq!(first, hit);
        assert_ne!(first, second, "changing translator settings must change the cache key");
        assert_eq!(std::fs::read(&first).unwrap(), b"SHADER", "the prefix is not converter input");
        assert_eq!(conv.runs.load(Ordering::Relaxed), 2);
        assert_eq!(
            CacheKey::with_prefix(&conv, b"build-a", b"shader"),
            CacheKey::new(&conv, b"build-ashader"),
            "prefix keying preserves existing concatenated-key cache entries"
        );
    }

    #[test]
    fn concurrent_misses_publish_one_complete_cache_entry() {
        use std::sync::{Arc, Barrier};

        struct Racing {
            started: Barrier,
            runs: AtomicUsize,
        }

        impl Converter for Racing {
            fn id(&self) -> &'static str { "test.racing" }
            fn version(&self) -> u32 { 1 }
            fn convert(&self, input: &[u8]) -> Result<Vec<u8>> {
                self.runs.fetch_add(1, Ordering::Relaxed);
                self.started.wait();
                Ok(input.to_ascii_uppercase())
            }
        }

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("cache");
        let caches = [Arc::new(Cache::open(root.clone()).unwrap()), Arc::new(Cache::open(root).unwrap())];
        let converter = Arc::new(Racing { started: Barrier::new(2), runs: AtomicUsize::new(0) });
        let workers: Vec<_> = (0..2)
            .enumerate()
            .map(|(index, _)| {
                let cache = caches[index].clone();
                let converter = converter.clone();
                std::thread::spawn(move || cache.get_or_convert(converter.as_ref(), b"same shader"))
            })
            .collect();
        let paths: Vec<_> = workers.into_iter().map(|worker| worker.join().unwrap().unwrap()).collect();
        assert_eq!(paths[0], paths[1]);
        assert_eq!(std::fs::read(&paths[0]).unwrap(), b"SAME SHADER");
        assert_eq!(converter.runs.load(Ordering::Relaxed), 2, "both workers observed the initial miss");
        assert_eq!(std::fs::read_dir(paths[0].parent().unwrap()).unwrap().count(), 1, "only the published entry remains");
    }

    #[test]
    fn concurrent_requests_on_one_cache_convert_once() {
        use std::sync::{Arc, Barrier};
        let tmp = tempfile::tempdir().unwrap();
        let cache = Arc::new(Cache::open(tmp.path().join("cache")).unwrap());
        let conv = Arc::new(Upper { version: 1, runs: AtomicUsize::new(0) });
        let start = Arc::new(Barrier::new(9));
        let workers: Vec<_> = (0..8)
            .map(|_| {
                let cache = cache.clone();
                let conv = conv.clone();
                let start = start.clone();
                std::thread::spawn(move || {
                    start.wait();
                    cache.get_or_convert(conv.as_ref(), b"same shader")
                })
            })
            .collect();
        start.wait();
        let paths: Vec<_> = workers.into_iter().map(|worker| worker.join().unwrap().unwrap()).collect();
        assert!(paths.iter().all(|path| path == &paths[0]));
        assert_eq!(std::fs::read(&paths[0]).unwrap(), b"SAME SHADER");
        assert_eq!(conv.runs.load(Ordering::Relaxed), 1, "same-key requests share one conversion");
    }

    #[test]
    fn failed_publication_removes_the_staging_file() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Cache::open(tmp.path().join("cache")).unwrap();
        let conv = Upper {
            version: 1,
            runs: AtomicUsize::new(0),
        };
        let path = cache.path_for(&CacheKey::new(&conv, b"abc"));
        std::fs::create_dir_all(&path).unwrap();

        assert!(cache.get_or_convert(&conv, b"abc").is_err());
        assert!(path.is_dir());
        assert_eq!(
            std::fs::read_dir(path.parent().unwrap()).unwrap().count(),
            1
        );
    }

    #[test]
    fn staging_retries_collisions_without_changing_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let counter = AtomicU64::new(0);
        for n in 0..2 {
            std::fs::write(
                dir.path().join(format!(".tmp-{}-{n}", std::process::id())),
                b"stale",
            )
            .unwrap();
        }

        let (path, mut file) = create_tempfile_in(dir.path(), &counter).unwrap();
        file.write_all(b"fresh").unwrap();
        drop(file);
        assert_eq!(
            path.file_name().unwrap(),
            format!(".tmp-{}-2", std::process::id()).as_str()
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"fresh");
        for n in 0..2 {
            assert_eq!(
                std::fs::read(dir.path().join(format!(".tmp-{}-{n}", std::process::id()))).unwrap(),
                b"stale"
            );
        }
        assert_eq!(counter.load(Ordering::Relaxed), 3);
    }

    #[test]
    fn staging_collision_retries_are_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let counter = AtomicU64::new(0);
        for n in 0..128 {
            std::fs::write(
                dir.path().join(format!(".tmp-{}-{n}", std::process::id())),
                b"stale",
            )
            .unwrap();
        }

        let error = create_tempfile_in(dir.path(), &counter).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(counter.load(Ordering::Relaxed), 128);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 128);
    }

    #[test]
    fn staging_does_not_retry_other_io_errors() {
        let dir = tempfile::tempdir().unwrap();
        let counter = AtomicU64::new(0);
        let missing = dir.path().join("missing");

        let error = create_tempfile_in(&missing, &counter).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
        assert_eq!(counter.load(Ordering::Relaxed), 1);
        assert!(!missing.exists());
    }

    #[test]
    fn version_bump_invalidates() {
        let v1 = Upper {
            version: 1,
            runs: AtomicUsize::new(0),
        };
        let v2 = Upper {
            version: 2,
            runs: AtomicUsize::new(0),
        };
        assert_ne!(CacheKey::new(&v1, b"x"), CacheKey::new(&v2, b"x"));
    }

    #[test]
    fn refuses_cache_inside_repo() {
        let inside = Path::new(env!("CARGO_MANIFEST_DIR")).join("cache");
        assert!(Cache::open(inside).is_err());
    }
}
