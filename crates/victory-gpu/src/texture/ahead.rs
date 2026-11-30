//! First uploads of textures picked by index on a copy queue of their own
//! (`VICTORY_UPLOAD_AHEAD`): read, detiled and copied by threads of ours as
//! soon as the texture pass has made them, and the slots that wait for them
//! shown when the copy has run. Recorded into the pass's list, as every other
//! upload is, the copy ran with the frame that needs it, so a slot that shows
//! its texture only after its upload ([`crate::descriptor::host::show_after`])
//! was black or grey in that frame, and in the next.
//!
//! Only a texture that no list has used is taken: made in the last second,
//! in the common state, and never asked for an upload before
//! ([`crate::resource::HostTexture::ahead`]). It stays in the common state
//! (a copy queue's copies leave it there), from which the card's shaders read
//! it as any texture.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU8, AtomicU64, AtomicUsize, Ordering::Relaxed};
use std::sync::{Arc, Condvar, Mutex, OnceLock};

use windows::Win32::Graphics::Direct3D12::*;
use windows::core::Interface;

use super::Staging;
use crate::object::This;
use crate::resource::HostTexture;

/// [`HostTexture::ahead`]: no upload was asked for yet; one is on its way
/// here; it has run; one was recorded into a list.
pub(crate) const NONE: u8 = 0;
const PENDING: u8 = 1;
const DONE: u8 = 2;
pub(crate) const LISTED: u8 = 3;

/// Bytes of title memory on their way at most: past it uploads go into the
/// lists, as before.
const MOST: u64 = 96 << 20;
/// Bytes and textures of one submission at most.
const BATCH: (u64, usize) = (24 << 20, 128);

/// Whether it is on (`VICTORY_UPLOAD_AHEAD`; off).
pub(crate) fn on() -> bool {
    #[cfg(feature = "diagnostics")]
    if let Some(on) = crate::ab::pick("VICTORY_UPLOAD_AHEAD") {
        return on;
    }
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| std::env::var_os("VICTORY_UPLOAD_AHEAD").is_some_and(|v| v != "0"))
}

/// An upload on its way.
pub(crate) struct Job {
    staging: Arc<Staging>,
    copy: Arc<HostTexture>,
    asked: std::time::Instant,
    /// What to do when it has run; `None`: it has.
    then: Mutex<Completion>,
}

type Callback = Box<dyn FnOnce(bool) + Send>;

/// A job's callbacks and whether the GPU copy completed successfully.
#[derive(Default)]
struct Completion {
    result: Option<bool>,
    callbacks: Option<Vec<Callback>>,
}

impl Completion {
    fn register(&mut self, callback: Callback) -> Option<(Callback, bool)> {
        if let Some(result) = self.result {
            Some((callback, result))
        } else {
            self.callbacks.get_or_insert_with(Vec::new).push(callback);
            None
        }
    }

    fn resolve(&mut self, result: bool) -> Vec<Callback> {
        debug_assert!(self.result.is_none(), "upload job completed more than once");
        self.result = Some(result);
        self.callbacks.take().unwrap_or_default()
    }
}

impl Job {
    /// Calls `f` when the copy has run, with whether it completed.
    pub(crate) fn then(&self, f: impl FnOnce(bool) + Send + 'static) {
        let ready = self.then.lock().unwrap_or_else(|e| e.into_inner()).register(Box::new(f));
        if let Some((callback, result)) = ready {
            callback(result);
        }
    }
}

/// What a texture asked for here gets.
pub(crate) enum Taken {
    /// A newly claimed job.
    New(Arc<Job>),
    /// One already on its way, or that has run.
    Known(Arc<Job>),
}

static QUEUE: (Mutex<VecDeque<Arc<Job>>>, Condvar) = (Mutex::new(VecDeque::new()), Condvar::new());
/// Those on their way, by host copy ([`HostTexture::serial`]).
static ON_THEIR_WAY: Mutex<Vec<(u64, Arc<Job>)>> = Mutex::new(Vec::new());
static IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);
/// Claims between changing a texture to PENDING and publishing its job.
static CLAIMING: AtomicUsize = AtomicUsize::new(0);
static LANDED: Condvar = Condvar::new();
static BYTES: AtomicU64 = AtomicU64::new(0);
static QUEUED: AtomicUsize = AtomicUsize::new(0);
static FAILURES: AtomicU64 = AtomicU64::new(0);
/// Since the start: uploads, bytes, microseconds from the asking until the
/// copy had run, the longest; askings turned down; waits of lists.
static STATS: [AtomicU64; 6] = [const { AtomicU64::new(0) }; 6];

/// Reserves queued upload bytes without allowing concurrent claimers to
/// oversubscribe the copy-ahead budget. One texture larger than the budget is
/// still allowed when it is the only upload in flight.
fn try_reserve_bytes(bytes: &AtomicU64, amount: u64, budget: u64) -> bool {
    if amount == 0 {
        return false;
    }
    let mut current = bytes.load(Relaxed);
    loop {
        let Some(next) = current.checked_add(amount) else { return false };
        if current >= budget || (current != 0 && next > budget) {
            return false;
        }
        match bytes.compare_exchange_weak(current, next, Relaxed, Relaxed) {
            Ok(_) => return true,
            Err(actual) => current = actual,
        }
    }
}

/// Takes the first upload of `resource`'s levels from `first` on, `there` of
/// whose bytes are mapped (`u64::MAX`: not known). `None`: the list's.
pub(crate) fn take(
    resource: This,
    first: u32,
    there: u64,
    before_send: impl FnOnce(&Arc<Job>),
) -> Option<Taken> {
    let taken = if on() { claim(resource, first, there) } else { None };
    match &taken {
        Some(Taken::New(job)) => {
            let dispatch = SendOnDrop(job);
            before_send(job);
            drop(dispatch);
        }
        Some(Taken::Known(job)) => before_send(job),
        None => {}
    }
    taken
}

fn claim(resource: This, first: u32, there: u64) -> Option<Taken> {
    let mut claiming = Claiming::new();
    workers()?;
    let turned_down = || {
        STATS[4].fetch_add(1, Relaxed);
        None
    };
    let copy = crate::resource::host_copy(resource)?;
    if copy.ahead.load(Relaxed) == PENDING {
        let way = ON_THEIR_WAY.lock().unwrap_or_else(|e| e.into_inner());
        return way.iter().find(|(serial, _)| *serial == copy.serial).map(|(_, job)| Taken::Known(job.clone()));
    }
    claiming.copy = Some(copy.clone());
    let most = if crate::residency::critical_commit() {
        16 << 20
    } else if crate::residency::limited_host_ram() {
        64 << 20
    } else {
        MOST
    };
    if !crate::residency::allow_staging_growth(false)
        || BYTES.load(Relaxed) >= most
        || copy.flags() & 0x7 != 0
        || copy.state.load(Relaxed) != 0
        || copy.grown.load(Relaxed)
        || copy.tiled.is_some()
        || copy.holds.lock().unwrap_or_else(|e| e.into_inner()).is_some()
        || !crate::pool::fresh(&copy.texture)
        || super::host_wrote(resource as usize)
        || crate::resource::alias_of(resource).is_some()
    {
        return turned_down();
    }
    if copy.ahead.compare_exchange(NONE, PENDING, Relaxed, Relaxed).is_err() {
        return turned_down();
    }
    claiming.owns_pending = true;
    super::PICKING.set(Some(there));
    let staging = super::staging(resource, &copy, first);
    super::PICKING.set(None);
    let Some(staging) = staging.filter(|s| {
        !s.on_demand && s.first == s.level0 && !s.uploaded.load(Relaxed) && s.once.load(Relaxed)
    }) else {
        return turned_down();
    };
    if !try_reserve_bytes(&BYTES, staging.read as u64, most) {
        return turned_down();
    }
    if super::no_wait() && super::fill_unlocked() {
        staging.expected.store(if there == u64::MAX { super::mapped_bytes(staging.memory, staging.read) } else { there }, Relaxed);
    }
    let job = Arc::new(Job { staging, copy, asked: std::time::Instant::now(), then: Mutex::new(Completion::default()) });
    {
        let mut way = ON_THEIR_WAY.lock().unwrap_or_else(|e| e.into_inner());
        way.push((job.copy.serial, job.clone()));
        IN_FLIGHT.store(way.len(), std::sync::atomic::Ordering::Release);
        claiming.owns_pending = false;
        LANDED.notify_all();
    }
    Some(Taken::New(job))
}

/// Sends a newly claimed job to a copy worker.
pub(crate) fn send(job: &Arc<Job>) {
    let mut queue = QUEUE.0.lock().unwrap_or_else(|e| e.into_inner());
    queue.push_back(job.clone());
    QUEUED.fetch_add(1, Relaxed);
    drop(queue);
    QUEUE.1.notify_one();
}

/// Ensures a newly claimed job is sent even if callback setup unwinds.
struct SendOnDrop<'a>(&'a Arc<Job>);

impl Drop for SendOnDrop<'_> {
    fn drop(&mut self) {
        send(self.0);
    }
}

/// Waits until every upload currently on its way here has finished copying
/// and run its completion callbacks (queuing slot flips into `FLIPS`).
/// Returns how many jobs were waited for.
pub(crate) fn drain() -> usize {
    let way = ON_THEIR_WAY.lock().unwrap_or_else(|e| e.into_inner());
    let waiting = way.len();
    let _way = wait_while(&LANDED, way, |way| {
        !way.is_empty() || CLAIMING.load(std::sync::atomic::Ordering::Acquire) != 0
    });
    waiting
}

/// A list is about to record an upload into `copy`: one on its way here runs
/// first, and no other is taken after it.
pub(crate) fn listed(copy: &HostTexture) {
    if copy.ahead.compare_exchange(NONE, LISTED, Relaxed, Relaxed) != Err(PENDING) {
        return;
    }
    STATS[5].fetch_add(1, Relaxed);
    let way = ON_THEIR_WAY.lock().unwrap_or_else(|e| e.into_inner());
    let _way = wait_while(&LANDED, way, |_| copy.ahead.load(Relaxed) == PENDING);
}

struct Claiming {
    copy: Option<Arc<HostTexture>>,
    owns_pending: bool,
}

impl Claiming {
    fn new() -> Claiming {
        let _way = ON_THEIR_WAY.lock().unwrap_or_else(|e| e.into_inner());
        CLAIMING.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        Claiming { copy: None, owns_pending: false }
    }
}

impl Drop for Claiming {
    fn drop(&mut self) {
        let _way = ON_THEIR_WAY.lock().unwrap_or_else(|e| e.into_inner());
        if self.owns_pending
            && let Some(copy) = &self.copy
            && copy.ahead.load(Relaxed) == PENDING
        {
            copy.ahead.store(LISTED, Relaxed);
        }
        CLAIMING.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
        LANDED.notify_all();
    }
}

/// Waits until `condition` is false, tolerating spurious notifications and
/// poisoned mutexes. Callers hold the same lock used by `notify_all`, so a
/// completion cannot be lost between checking the condition and sleeping.
fn wait_while<'a, T>(
    changed: &Condvar,
    mut guard: std::sync::MutexGuard<'a, T>,
    mut condition: impl FnMut(&T) -> bool,
) -> std::sync::MutexGuard<'a, T> {
    while condition(&guard) {
        guard = changed.wait(guard).unwrap_or_else(|error| error.into_inner());
    }
    guard
}

/// The copy queue and its threads, made on first use.
fn workers() -> Option<&'static ID3D12CommandQueue> {
    /// Free-threaded.
    struct Queue(ID3D12CommandQueue);
    // SAFETY: a command queue is free-threaded.
    unsafe impl Send for Queue {}
    // SAFETY: as above.
    unsafe impl Sync for Queue {}
    static WORKERS: OnceLock<Option<Queue>> = OnceLock::new();
    WORKERS
        .get_or_init(|| {
            let host = crate::host::host()?;
            // SAFETY: plain object creation.
            let queue: ID3D12CommandQueue = unsafe {
                host.device
                    .CreateCommandQueue(&D3D12_COMMAND_QUEUE_DESC {
                        Type: D3D12_COMMAND_LIST_TYPE_COPY,
                        ..Default::default()
                    })
                    .ok()?
            };
            let mut started = 0;
            for n in 0..4 {
                let worker = match Worker::new(&host.device, queue.clone()) {
                    Ok(worker) => worker,
                    Err(error) => {
                        tracing::warn!(worker = n, error = %error, "copy-ahead worker creation stopped");
                        break;
                    }
                };
                match std::thread::Builder::new().name(format!("uploads ahead {n}")).spawn(move || worker.work()) {
                    Ok(_) => started += 1,
                    Err(error) => {
                        tracing::warn!(worker = n, error = %error, "copy-ahead worker startup stopped");
                        break;
                    }
                }
            }
            if started == 0 {
                return None;
            }
            tracing::info!(workers = started, requested = 4, "copy-ahead workers ready");
            Some(Queue(queue))
        })
        .as_ref()
        .map(|q| &q.0)
}

struct Worker {
    queue: ID3D12CommandQueue,
    allocator: ID3D12CommandAllocator,
    list: ID3D12GraphicsCommandList,
    fence: ID3D12Fence,
}

// SAFETY: a worker's objects are its thread's own; the queue is free-threaded.
unsafe impl Send for Worker {}

#[derive(Debug, PartialEq, Eq)]
enum FenceProgress {
    Pending,
    Complete,
    DeviceRemoved,
}

fn fence_progress(completed: u64, value: u64) -> FenceProgress {
    if completed == u64::MAX {
        FenceProgress::DeviceRemoved
    } else if completed >= value {
        FenceProgress::Complete
    } else {
        FenceProgress::Pending
    }
}

impl Worker {
    fn new(device: &ID3D12Device, queue: ID3D12CommandQueue) -> windows::core::Result<Worker> {
        // SAFETY: plain object creation.
        unsafe {
            let allocator: ID3D12CommandAllocator = device.CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_COPY)?;
            let list: ID3D12GraphicsCommandList =
                device.CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_COPY, &allocator, None)?;
            list.Close()?;
            Ok(Worker { queue, allocator, list, fence: device.CreateFence(0, D3D12_FENCE_FLAG_NONE)? })
        }
    }

    fn work(self) {
        let mut value = 0;
        loop {
            let mut jobs = Vec::new();
            {
                let mut queue = QUEUE.0.lock().unwrap_or_else(|e| e.into_inner());
                while queue.is_empty() {
                    queue = QUEUE.1.wait(queue).unwrap_or_else(|e| e.into_inner());
                }
                let mut bytes = 0;
                while bytes < BATCH.0 && jobs.len() < BATCH.1
                    && let Some(job) = queue.pop_front()
                {
                    bytes += job.staging.read as u64;
                    jobs.push(job);
                }
                QUEUED.fetch_sub(jobs.len(), Relaxed);
            }
            value += 1;
            match self.copy(&jobs, value) {
                Ok(()) => finish(jobs),
                Err(e) => fail(jobs, &e),
            }
        }
    }

    fn copy(&self, jobs: &[Arc<Job>], value: u64) -> windows::core::Result<()> {
        for job in jobs {
            job.staging.refresh();
        }
        // SAFETY: this worker's allocator and list, whose last submission has
        // run; the jobs hold what the list names until after the wait.
        unsafe {
            self.allocator.Reset()?;
            self.list.Reset(&self.allocator, None)?;
            for job in jobs {
                job.record(&self.list);
            }
            self.list.Close()?;
            self.queue.ExecuteCommandLists(&[Some(self.list.cast()?)]);
        }
        self.signal_and_wait(value)
    }

    /// Keep the jobs and their staging resources alive until the submitted
    /// copy is known complete. A queue signal can fail after the command list
    /// has already been submitted, and a failed null-event wait registration
    /// does not prove that the fence was reached.
    fn signal_and_wait(&self, value: u64) -> windows::core::Result<()> {
        let mut reported_signal_error = false;
        loop {
            // SAFETY: the queue and fence are this worker's, and `value`
            // advances once for each submission on this queue.
            if let Err(error) = unsafe { self.queue.Signal(&self.fence, value) } {
                // SAFETY: this is the fence owned by this worker.
                let completed = unsafe { self.fence.GetCompletedValue() };
                match fence_progress(completed, value) {
                    FenceProgress::Complete => return Ok(()),
                    FenceProgress::DeviceRemoved => return Err(error),
                    FenceProgress::Pending => {
                        if !reported_signal_error {
                            tracing::warn!(error = %error, value, "copy queue signal failed after submission; retrying while retaining upload resources");
                            reported_signal_error = true;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(10));
                        continue;
                    }
                }
            }
            break;
        }

        // With a null event, SetEventOnCompletion blocks until this value is
        // reached. If its registration fails, poll the fence instead of
        // treating the still-running copy as failed and retrying its texture.
        // SAFETY: a valid fence value; the null event requests a blocking wait.
        match unsafe {
            self.fence
                .SetEventOnCompletion(value, windows::Win32::Foundation::HANDLE::default())
        } {
            Ok(()) => Ok(()),
            Err(error) => {
                tracing::warn!(error = %error, value, "copy fence wait failed; polling completion before releasing upload resources");
                loop {
                    // SAFETY: this is the fence owned by this worker.
                    let completed = unsafe { self.fence.GetCompletedValue() };
                    match fence_progress(completed, value) {
                        FenceProgress::Complete => return Ok(()),
                        FenceProgress::DeviceRemoved => return Err(error),
                        FenceProgress::Pending => std::thread::sleep(std::time::Duration::from_millis(10)),
                    }
                }
            }
        }
    }
}

impl Job {
    /// # Safety
    /// `list` is an open copy list, and the job lives until it has run.
    unsafe fn record(&self, list: &ID3D12GraphicsCommandList) {
        let (s, texture) = (&self.staging, &self.copy.texture);
        for (i, footprint) in s.footprints.iter().enumerate() {
            let to = D3D12_TEXTURE_COPY_LOCATION {
                // SAFETY: a borrowed pointer the location never releases.
                pResource: unsafe { std::mem::transmute_copy(texture) },
                Type: D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX,
                Anonymous: D3D12_TEXTURE_COPY_LOCATION_0 { SubresourceIndex: s.first - s.level0 + i as u32 },
            };
            let from = D3D12_TEXTURE_COPY_LOCATION {
                // SAFETY: as above.
                pResource: unsafe { std::mem::transmute_copy(&s.buffer) },
                Type: D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT,
                Anonymous: D3D12_TEXTURE_COPY_LOCATION_0 {
                    PlacedFootprint: D3D12_PLACED_SUBRESOURCE_FOOTPRINT { Offset: s.base + footprint.Offset, ..*footprint },
                },
            };
            // SAFETY: the caller's.
            unsafe { list.CopyTextureRegion(&to, 0, 0, 0, &from, None) };
        }
    }
}

/// The jobs' copies have run and the queue/fence completed successfully.
fn finish(jobs: Vec<Arc<Job>>) {
    for job in &jobs {
        job.staging.uploaded.store(true, Relaxed);
        job.staging.dirty.store(false, Relaxed);
        job.staging.note_held();
        job.copy.ahead.store(DONE, Relaxed);
        BYTES.fetch_sub(job.staging.read as u64, Relaxed);
    }
    for job in &jobs {
        let us = job.asked.elapsed().as_micros() as u64;
        let n = STATS[0].fetch_add(1, Relaxed) + 1;
        let bytes = STATS[1].fetch_add(job.staging.read as u64, Relaxed) + job.staging.read as u64;
        let all = STATS[2].fetch_add(us, Relaxed) + us;
        let most = STATS[3].fetch_max(us, Relaxed).max(us);
        if n == 1 || n.is_multiple_of(5000) {
            tracing::info!(
                "textures uploaded ahead of the lists (VICTORY_UPLOAD_AHEAD=1), since the start: {n}, {} MB, {:.1} ms from the asking until they were there, the longest {:.0}; {} turned down, {} waited for by lists",
                bytes >> 20,
                all as f64 / n as f64 / 1e3,
                most as f64 / 1e3,
                STATS[4].load(Relaxed),
                STATS[5].load(Relaxed)
            );
        }
        complete(job, true);
    }
    landed(&jobs);
    crate::descriptor::host::flip_now();
}

/// A failed copy must leave the texture eligible for the command-list upload
/// path. In particular, do not mark its staging data uploaded or run the
/// descriptor-flip callbacks that would expose an unfilled texture.
fn fail(jobs: Vec<Arc<Job>>, error: &windows::core::Error) {
    let failures = FAILURES.fetch_add(jobs.len() as u64, Relaxed) + jobs.len() as u64;
    tracing::warn!(jobs = jobs.len(), total_failed = failures, error = %error,
        "copy-ahead texture upload failed; keeping slots on the neutral texture for retry");
    for job in &jobs {
        job.staging.dirty.store(true, Relaxed);
        job.copy.ahead.store(LISTED, Relaxed);
        BYTES.fetch_sub(job.staging.read as u64, Relaxed);
        complete(job, false);
    }
    landed(&jobs);
}

fn complete(job: &Job, result: bool) {
    let callbacks = job.then.lock().unwrap_or_else(|e| e.into_inner()).resolve(result);
    for callback in callbacks {
        callback(result);
    }
}

fn landed(jobs: &[Arc<Job>]) {
    // Remove jobs only after their callbacks have queued any descriptor flips
    // or retry notices, so drain() observes all completion work.
    let mut way = ON_THEIR_WAY.lock().unwrap_or_else(|e| e.into_inner());
    way.retain(|(serial, _)| !jobs.iter().any(|job| job.copy.serial == *serial));
    IN_FLIGHT.store(way.len(), std::sync::atomic::Ordering::Release);
    LANDED.notify_all();
}

/// A small snapshot for the periodic runtime diagnostics.
pub(crate) fn queue_status() -> (usize, usize, u64) {
    (QUEUED.load(Relaxed), IN_FLIGHT.load(std::sync::atomic::Ordering::Acquire), BYTES.load(Relaxed))
}

pub(crate) fn failure_count() -> u64 {
    FAILURES.load(Relaxed)
}

/// Whether `resource`'s host copy was filled here: no list still brings what
/// it shows.
pub(crate) fn there(resource: This) -> bool {
    crate::resource::made_copy(resource).is_some_and(|copy| copy.ahead.load(Relaxed) == DONE)
}

/// The state of [`HostTexture::ahead`] of a new host copy.
pub(crate) fn fresh() -> AtomicU8 {
    AtomicU8::new(NONE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fence_progress_only_releases_resources_after_completion_or_removal() {
        assert_eq!(fence_progress(6, 7), FenceProgress::Pending);
        assert_eq!(fence_progress(7, 7), FenceProgress::Complete);
        assert_eq!(fence_progress(8, 7), FenceProgress::Complete);
        assert_eq!(fence_progress(u64::MAX, 7), FenceProgress::DeviceRemoved);
    }

    #[test]
    fn failed_completion_runs_waiters_as_failed_and_late_waiters_see_failure() {
        let mut completion = Completion::default();
        let (sent, received) = std::sync::mpsc::channel();
        assert!(completion.register(Box::new(move |ok| sent.send(ok).unwrap())).is_none());
        for callback in completion.resolve(false) {
            callback(false);
        }
        assert!(!received.recv().unwrap());
        let (sent, received) = std::sync::mpsc::channel();
        let (callback, result) = completion.register(Box::new(move |ok| sent.send(ok).unwrap())).unwrap();
        callback(result);
        assert!(!received.recv().unwrap());
    }

    #[test]
    fn byte_reservation_is_bounded_and_releases_for_retries() {
        let bytes = AtomicU64::new(0);
        assert!(try_reserve_bytes(&bytes, 7, 10));
        assert!(!try_reserve_bytes(&bytes, 4, 10));
        assert_eq!(bytes.load(Relaxed), 7);
        bytes.fetch_sub(7, Relaxed);
        assert!(try_reserve_bytes(&bytes, 12, 10), "one oversized texture may make progress alone");
        assert!(!try_reserve_bytes(&bytes, 1, 10));
        assert_eq!(bytes.load(Relaxed), 12);
    }

    #[test]
    fn concurrent_byte_reservations_do_not_oversubscribe() {
        let bytes = Arc::new(AtomicU64::new(0));
        let gate = Arc::new(std::sync::Barrier::new(17));
        let workers: Vec<_> = (0..16)
            .map(|_| {
                let bytes = bytes.clone();
                let gate = gate.clone();
                std::thread::spawn(move || {
                    gate.wait();
                    try_reserve_bytes(&bytes, 4, 16)
                })
            })
            .collect();
        gate.wait();
        let reserved = workers.into_iter().map(|worker| worker.join().unwrap()).filter(|&reserved| reserved).count();
        assert_eq!(reserved, 4);
        assert_eq!(bytes.load(Relaxed), 16);
    }

    /// The texels of a placed texture arrive by the copy queue, all levels of
    /// them, and what waits for them is called then; a second asking finds the
    /// first on its way, and a later one is the list's.
    #[test]
    fn a_placed_texture_is_filled_ahead_of_the_lists() {
        use windows_sys::Win32::System::Memory::{MEM_COMMIT, MEM_RESERVE, PAGE_READWRITE, VirtualAlloc};
        let Some(host) = crate::host::host() else { return };
        // 256x256 BC7, nine levels.
        let desc = [3u32, 0, 0, 0, 256, 0, 256, 0x9_0001, 98, 1, 0, 0x105, 0, 0];
        let whole = crate::resource::placed_bytes(&desc).unwrap() as usize;
        // SAFETY: memory of our own that stays.
        let at = unsafe { VirtualAlloc(std::ptr::null(), whole, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE) }.cast::<u8>();
        // SAFETY: as above.
        unsafe { (0..whole).for_each(|i| at.add(i).write((i * 13 + i / 509) as u8)) };
        let texture = crate::resource::texture_at(at as u64, &desc).unwrap();
        crate::resource::want_level(texture, 0);
        let copy = crate::resource::host_copy(texture).unwrap();
        if !crate::pool::fresh(&copy.texture) {
            return;
        }
        assert!(!there(texture));
        let Some(Taken::New(job)) = claim(texture, 0, u64::MAX) else { panic!("not taken") };
        let (told, heard) = std::sync::mpsc::channel();
        let also = told.clone();
        let Some(Taken::Known(same)) = claim(texture, 0, u64::MAX) else { panic!("not known") };
        assert!(Arc::ptr_eq(&job, &same));
        job.then(move |_| told.send(1).unwrap());
        same.then(move |_| also.send(2).unwrap());
        send(&job);
        let wait = std::time::Duration::from_secs(20);
        assert_eq!((heard.recv_timeout(wait), heard.recv_timeout(wait)), (Ok(1), Ok(2)));
        assert!(there(texture) && claim(texture, 0, u64::MAX).is_none());
        // Level 0 as the card has it, and as the layout says.
        let layout = crate::resource::texture_memory(texture)
            .and_then(|(_, d)| crate::resource::texture_layout(&d).map(|t| t.planes[0].layout.clone()))
            .unwrap();
        let (pitch, rows) = (1024usize, 64usize);
        let mut expected = vec![0u8; pitch * rows];
        // SAFETY: the memory above.
        let tiled = unsafe { std::slice::from_raw_parts(at, whole) };
        layout.detile(tiled, 0, 0, &mut expected, pitch, pitch * rows).unwrap();
        let back = host.read_back_buffer((pitch * rows) as u64).unwrap();
        let list = host.new_list().unwrap();
        list.close();
        list.reset();
        let footprint = D3D12_PLACED_SUBRESOURCE_FOOTPRINT {
            Offset: 0,
            Footprint: D3D12_SUBRESOURCE_FOOTPRINT {
                Format: windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT(98),
                Width: 256,
                Height: 256,
                Depth: 1,
                RowPitch: pitch as u32,
            },
        };
        let to = D3D12_TEXTURE_COPY_LOCATION {
            // SAFETY: a borrowed pointer the location never releases.
            pResource: unsafe { std::mem::transmute_copy(&back) },
            Type: D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT,
            Anonymous: D3D12_TEXTURE_COPY_LOCATION_0 { PlacedFootprint: footprint },
        };
        let from = D3D12_TEXTURE_COPY_LOCATION {
            // SAFETY: as above.
            pResource: unsafe { std::mem::transmute_copy(&copy.texture) },
            Type: D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX,
            Anonymous: D3D12_TEXTURE_COPY_LOCATION_0 { SubresourceIndex: 0 },
        };
        // SAFETY: an open list, live resources; the mapping spans the buffer.
        unsafe {
            list.list.CopyTextureRegion(&to, 0, 0, 0, &from, None);
            list.close();
            host.execute(&[&list]);
            let mut data = std::ptr::null_mut();
            back.Map(0, None, Some(&mut data)).unwrap();
            let seen = std::slice::from_raw_parts(data.cast::<u8>(), pitch * rows);
            assert!(seen == expected.as_slice(), "level 0's blocks");
            back.Unmap(0, None);
        }
    }

    #[test]
    fn drain_waits_until_then_callbacks_have_run() {
        use std::sync::atomic::AtomicBool;
        use windows_sys::Win32::System::Memory::{MEM_COMMIT, MEM_RESERVE, PAGE_READWRITE, VirtualAlloc};
        let Some(_host) = crate::host::host() else { return };
        let desc = [3u32, 0, 0, 0, 128, 0, 128, 0x8_0001, 98, 1, 0, 0x105, 0, 0];
        let whole = crate::resource::placed_bytes(&desc).unwrap() as usize;
        // SAFETY: memory of our own that stays for the test.
        let at = unsafe { VirtualAlloc(std::ptr::null(), whole, MEM_RESERVE | MEM_COMMIT, PAGE_READWRITE) }.cast::<u8>();
        // SAFETY: as above.
        unsafe { std::ptr::write_bytes(at, 0x5a, whole) };
        let texture = crate::resource::texture_at(at as u64, &desc).unwrap();
        crate::resource::want_level(texture, 0);
        let copy = crate::resource::host_copy(texture).unwrap();
        if !crate::pool::fresh(&copy.texture) {
            return;
        }
        let Some(Taken::New(job)) = claim(texture, 0, u64::MAX) else { panic!("not taken") };
        let ran = Arc::new(AtomicBool::new(false));
        let flag = ran.clone();
        job.then(move |_| flag.store(true, std::sync::atomic::Ordering::Release));
        send(&job);
        assert!(drain() >= 1);
        assert!(ran.load(std::sync::atomic::Ordering::Acquire), "job.then callback must run before drain() returns");
        assert_eq!(drain(), 0);
    }

    #[test]
    fn listed_copy_wait_does_not_abandon_after_the_old_one_second_timeout() {
        use std::sync::mpsc;

        let pending = Arc::new((Mutex::new(()), Condvar::new(), AtomicU8::new(PENDING)));
        let waiting = pending.clone();
        let (started_tx, started_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let waiter = std::thread::spawn(move || {
            let (lock, changed, state) = &*waiting;
            let guard = lock.lock().unwrap();
            started_tx.send(()).unwrap();
            let _guard = wait_while(changed, guard, |_| state.load(Relaxed) == PENDING);
            done_tx.send(()).unwrap();
        });

        started_rx.recv().unwrap();
        // A notification without a state change must not release the waiter.
        pending.1.notify_all();
        let stayed_pending = done_rx.recv_timeout(std::time::Duration::from_millis(1100)).is_err();
        {
            let _guard = pending.0.lock().unwrap();
            pending.2.store(LISTED, Relaxed);
        }
        pending.1.notify_all();
        done_rx.recv_timeout(std::time::Duration::from_secs(1)).unwrap();
        waiter.join().unwrap();
        assert!(stayed_pending, "a pending copy must not be abandoned after the old one-second timeout");
    }

    #[test]
    fn bake_drain_does_not_abandon_after_the_old_two_second_timeout() {
        use std::sync::mpsc;

        let pending = Arc::new((Mutex::new(vec![()]), Condvar::new()));
        let waiting = pending.clone();
        let (started_tx, started_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let waiter = std::thread::spawn(move || {
            let (lock, changed) = &*waiting;
            let guard = lock.lock().unwrap();
            started_tx.send(()).unwrap();
            let _guard = wait_while(changed, guard, |pending| !pending.is_empty());
            done_tx.send(()).unwrap();
        });

        started_rx.recv().unwrap();
        pending.1.notify_all();
        let stayed_pending = done_rx.recv_timeout(std::time::Duration::from_millis(2100)).is_err();
        pending.0.lock().unwrap().clear();
        pending.1.notify_all();
        done_rx.recv_timeout(std::time::Duration::from_secs(1)).unwrap();
        waiter.join().unwrap();
        assert!(stayed_pending, "bake drain must not report completion before its jobs land");
    }

    #[test]
    fn bake_drain_waits_for_a_claim_before_its_job_is_registered() {
        use std::sync::mpsc;

        let claiming = Arc::new((
            Mutex::new(Vec::<()>::new()),
            Condvar::new(),
            std::sync::atomic::AtomicUsize::new(1),
        ));
        let waiting = claiming.clone();
        let (started_tx, started_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let waiter = std::thread::spawn(move || {
            let (lock, changed, active) = &*waiting;
            let guard = lock.lock().unwrap();
            started_tx.send(()).unwrap();
            let _guard = wait_while(changed, guard, |way| {
                !way.is_empty() || active.load(std::sync::atomic::Ordering::Acquire) != 0
            });
            done_tx.send(()).unwrap();
        });

        started_rx.recv().unwrap();
        let stayed_pending = done_rx.recv_timeout(std::time::Duration::from_millis(2100)).is_err();
        {
            let _guard = claiming.0.lock().unwrap();
            claiming.2.store(0, std::sync::atomic::Ordering::Release);
        }
        claiming.1.notify_all();
        done_rx.recv_timeout(std::time::Duration::from_secs(1)).unwrap();
        waiter.join().unwrap();
        assert!(stayed_pending, "bake drain must include claims not yet present in the job list");
    }
}
