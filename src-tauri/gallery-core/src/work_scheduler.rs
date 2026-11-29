//! Bounded priority queue for image work.
//!
//! Interactive jobs always run before background. Same [`WorkKey`] coalesces
//! onto one execution; a later Interactive submit upgrades a queued Background
//! job.
//!
//! [`begin_generation`] cancels **queued** work from a previous folder and bumps
//! the generation. In-flight decodes from the old folder keep running so a
//! protocol waiter can still receive `Ok`, but they do not count against
//! [`ImageWorkScheduler::max_workers`]. A worker checks the generation before
//! polling a job and drops it unstarted when the folder has already changed.
//! Current-generation admission never exceeds the cap, and the worker tasks
//! themselves stay within it.

use crate::models::{GalleryError, PhotoMetadata, Result};
use crate::work::{
    recommended_background_slots, recommended_pool_size, StaleCheck, WorkKey, WorkPriority,
};
use futures::FutureExt;
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{oneshot, Mutex, Notify};

type JobFuture = Pin<Box<dyn Future<Output = Result<PhotoMetadata>> + Send>>;
type Reply = oneshot::Sender<std::result::Result<PhotoMetadata, JobError>>;

/// Internal scheduler outcome. Cloneable so successful decodes and terminal
/// failures can fan out to every coalesced waiter.
#[derive(Debug, Clone)]
enum JobError {
    Cancelled,
    Panicked,
    Failed(String),
}

impl JobError {
    fn into_gallery(self) -> GalleryError {
        match self {
            JobError::Cancelled => GalleryError::Cancelled,
            JobError::Panicked => GalleryError::Unknown("image job panicked".to_string()),
            JobError::Failed(message) => GalleryError::Unknown(message),
        }
    }
}

struct Job {
    key: WorkKey,
    priority: WorkPriority,
    /// Folder session that submitted this job. Compared with [`Inner::generation`]
    /// before the future is polled.
    generation: u64,
    work: JobFuture,
}

struct State {
    interactive: VecDeque<Job>,
    background: VecDeque<Job>,
    /// Keys queued or running → current priority.
    active: HashMap<WorkKey, WorkPriority>,
    waiters: HashMap<WorkKey, Vec<Reply>>,
    /// In-flight jobs whose generation is still current.
    running_current: usize,
    /// In-flight jobs from older folders. They keep decoding to populate the
    /// cache but count against `max_workers` together with `running_current`:
    /// `live = running_current + running_stale <= max_workers`.
    running_stale: usize,
    /// Current-generation background jobs. Not a reservation against visible work.
    running_background: usize,
    workers_started: usize,
}

struct Inner {
    generation: Arc<AtomicU64>,
    state: Mutex<State>,
    notify: Notify,
    max_workers: usize,
    max_background: usize,
}

/// Shared scheduler for protocol, viewer, and folder indexing.
pub struct ImageWorkScheduler {
    inner: Arc<Inner>,
}

impl Default for ImageWorkScheduler {
    fn default() -> Self {
        Self::new()
    }
}

impl ImageWorkScheduler {
    pub fn new() -> Self {
        let max_workers = recommended_pool_size();
        Self::with_limits(max_workers, recommended_background_slots(max_workers))
    }

    pub fn with_limits(max_workers: usize, max_background: usize) -> Self {
        let max_workers = max_workers.max(1);
        let max_background = max_background.clamp(1, max_workers);
        Self {
            inner: Arc::new(Inner {
                generation: Arc::new(AtomicU64::new(0)),
                state: Mutex::new(State {
                    interactive: VecDeque::new(),
                    background: VecDeque::new(),
                    active: HashMap::new(),
                    waiters: HashMap::new(),
                    running_current: 0,
                    running_stale: 0,
                    running_background: 0,
                    workers_started: 0,
                }),
                notify: Notify::new(),
                max_workers,
                max_background,
            }),
        }
    }

    pub fn max_workers(&self) -> usize {
        self.inner.max_workers
    }

    /// How many worker tasks have been spawned (for tests / diagnostics).
    pub async fn workers_started(&self) -> usize {
        self.inner.state.lock().await.workers_started
    }

    /// Live decode bodies: current + stale. Invariant: `<= max_workers`.
    pub async fn live_bodies(&self) -> usize {
        let state = self.inner.state.lock().await;
        live_bodies(&state)
    }

    /// Bump the generation and cancel **queued** work from a previous folder.
    ///
    /// In-flight jobs stay coalesce targets until they finish and keep counting
    /// against [`Self::max_workers`] together with current work, so
    /// `live = running_current + running_stale <= max_workers`. Queued backlog
    /// from the old folder is dropped so the new folder is admitted as soon as
    /// running bodies free slots. Worker tasks are not spawned past the cap.
    /// Callers gate UI emits with [`Self::is_current`].
    pub async fn begin_generation(&self) -> u64 {
        let mut state = self.inner.state.lock().await;
        let next = self.inner.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let mut cancelled_keys: Vec<WorkKey> =
            state.interactive.drain(..).map(|job| job.key).collect();
        cancelled_keys.extend(state.background.drain(..).map(|job| job.key));
        // Queued only — in-flight keys were already popped and stay in `active`
        // until the worker finishes, so later submits can still coalesce.
        for key in cancelled_keys {
            state.active.remove(&key);
            if let Some(waiters) = state.waiters.remove(&key) {
                for waiter in waiters {
                    let _ = waiter.send(Err(JobError::Cancelled));
                }
            }
        }
        // Everything still inside `work` belongs to an older folder now.
        state.running_stale = state.running_stale.saturating_add(state.running_current);
        state.running_current = 0;
        state.running_background = 0;
        drop(state);
        self.inner.notify.notify_waiters();
        next
    }

    pub fn current_generation(&self) -> u64 {
        self.inner.generation.load(Ordering::SeqCst)
    }

    pub fn is_current(&self, generation: u64) -> bool {
        self.current_generation() == generation
    }

    /// A handle for a submitted job to notice that its folder is no longer open.
    ///
    /// Long stages (decode) use this to run demoted instead of competing with
    /// the folder the user is actually looking at.
    pub fn stale_check(&self, submitted: u64) -> StaleCheck {
        StaleCheck::new(self.inner.generation.clone(), submitted)
    }

    /// True while interactive work is queued or running (background alone is idle).
    pub async fn has_interactive_work(&self) -> bool {
        let state = self.inner.state.lock().await;
        interactive_busy(&state)
    }

    /// Wait until interactive work has been quiet for `quiet_for`, or `max_wait` elapses.
    /// Used so full-folder background indexing yields to on-screen protocol work.
    pub async fn wait_until_interactive_idle(&self, quiet_for: Duration, max_wait: Duration) {
        let deadline = Instant::now() + max_wait;
        let mut quiet_since: Option<Instant> = None;
        loop {
            if Instant::now() >= deadline {
                return;
            }
            if self.has_interactive_work().await {
                quiet_since = None;
            } else {
                let since = *quiet_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= quiet_for {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    /// Run `work` at `priority`, coalescing on `key`.
    ///
    /// If another caller already submitted the same key, `work` is not polled
    /// and this future waits for that result. Successful decodes fan out `Ok`
    /// to every waiter (including ones that attached under an older generation)
    /// so URI-protocol callers are not stuck with a cached 404. Returns
    /// [`GalleryError::Cancelled`] when this submit's generation is already
    /// stale before enqueue, or when a queued job is drained by
    /// [`Self::begin_generation`]. `work` is constructed outside the scheduler
    /// lock so a panicking constructor cannot poison `active`/`waiters`.
    pub async fn run<F, Fut>(
        &self,
        priority: WorkPriority,
        key: WorkKey,
        generation: u64,
        work: F,
    ) -> Result<PhotoMetadata>
    where
        F: FnOnce() -> Fut + Send + 'static,
        Fut: Future<Output = Result<PhotoMetadata>> + Send + 'static,
    {
        if !self.is_current(generation) {
            return Err(GalleryError::Cancelled);
        }

        // Construction happens before any scheduler state is touched. A panic
        // here never inserts `active`/`waiters`, so the key stays retryable.
        // `AssertUnwindSafe` is required because `F` is only `Send`; the future
        // itself is still only polled inside the worker.
        let future = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)) {
            Ok(fut) => fut,
            Err(_) => {
                return Err(GalleryError::Unknown("image job panicked".to_string()));
            }
        };
        let boxed: JobFuture = Box::pin(async move {
            // Await the user future directly; poll-time panics are handled in
            // the worker via `catch_unwind`.
            future.await
        });

        let (tx, rx) = oneshot::channel();
        {
            let mut state = self.inner.state.lock().await;
            // Re-check under the lock. A folder switch can land between the
            // early return above and this enqueue.
            if self.inner.generation.load(Ordering::SeqCst) != generation {
                return Err(GalleryError::Cancelled);
            }
            if state.active.contains_key(&key) {
                // `boxed` is dropped here: a coalesced waiter never polls its
                // own closure. Construction must therefore stay side-effect-free.
                drop(boxed);
                if priority == WorkPriority::Interactive {
                    if let Some(existing) = state.active.get_mut(&key) {
                        if *existing == WorkPriority::Background {
                            *existing = WorkPriority::Interactive;
                            if let Some(idx) =
                                state.background.iter().position(|job| job.key == key)
                            {
                                let mut job = state.background.remove(idx).expect("index");
                                job.priority = WorkPriority::Interactive;
                                state.interactive.push_front(job);
                            }
                        }
                    }
                }
                state.waiters.entry(key).or_default().push(tx);
            } else {
                state.active.insert(key.clone(), priority);
                state.waiters.entry(key.clone()).or_default().push(tx);
                let job = Job {
                    key,
                    priority,
                    generation,
                    work: boxed,
                };
                match priority {
                    WorkPriority::Interactive => state.interactive.push_back(job),
                    WorkPriority::Background => state.background.push_back(job),
                }
                self.ensure_workers(&mut state);
            }
        }
        self.inner.notify.notify_one();

        match rx.await {
            Ok(Ok(photo)) => Ok(photo),
            Ok(Err(job_err)) => Err(job_err.into_gallery()),
            Err(_) => Err(GalleryError::Cancelled),
        }
    }

    fn ensure_workers(&self, state: &mut State) {
        while state.workers_started < self.inner.max_workers {
            state.workers_started += 1;
            let inner = self.inner.clone();
            tokio::spawn(async move {
                worker_loop(inner).await;
            });
        }
    }
}

fn interactive_busy(state: &State) -> bool {
    !state.interactive.is_empty() || state.running_current > state.running_background
}

fn live_bodies(state: &State) -> usize {
    state.running_current.saturating_add(state.running_stale)
}

fn cancel_unstarted(state: &mut State, job: Job) {
    state.active.remove(&job.key);
    if let Some(waiters) = state.waiters.remove(&job.key) {
        for waiter in waiters {
            let _ = waiter.send(Err(JobError::Cancelled));
        }
    }
}

fn claim_job(state: &mut State, inner: &Inner) -> Option<Job> {
    let current = inner.generation.load(Ordering::SeqCst);
    while state
        .interactive
        .front()
        .is_some_and(|job| job.generation != current)
    {
        let job = state.interactive.pop_front().expect("stale interactive");
        cancel_unstarted(state, job);
    }
    while state
        .background
        .front()
        .is_some_and(|job| job.generation != current)
    {
        let job = state.background.pop_front().expect("stale background");
        cancel_unstarted(state, job);
    }

    // Visible work may use every slot while live bodies stay within the cap.
    // A background job already running keeps its one slot; a new one waits
    // until visible is idle. Stale bodies count against the same cap so rapid
    // folder switches cannot oversubscribe decode: `live <= max_workers`.
    if !state.interactive.is_empty() && live_bodies(state) < inner.max_workers {
        let job = state.interactive.pop_front().expect("interactive");
        state.running_current += 1;
        return Some(job);
    }

    let interactive_running = state
        .running_current
        .saturating_sub(state.running_background);
    let visible_idle = state.interactive.is_empty() && interactive_running == 0;
    if visible_idle
        && state.running_background < inner.max_background
        && live_bodies(state) < inner.max_workers
        && !state.background.is_empty()
    {
        let job = state.background.pop_front().expect("background");
        state.running_current += 1;
        state.running_background += 1;
        return Some(job);
    }
    None
}

async fn settle_job(
    inner: &Inner,
    generation: u64,
    is_background: bool,
    key: WorkKey,
    outcome: std::result::Result<PhotoMetadata, JobError>,
) {
    let mut state = inner.state.lock().await;
    if generation == inner.generation.load(Ordering::SeqCst) {
        state.running_current = state.running_current.saturating_sub(1);
        if is_background {
            state.running_background = state.running_background.saturating_sub(1);
        }
    } else {
        // `begin_generation` already moved this slot from current to stale.
        state.running_stale = state.running_stale.saturating_sub(1);
    }
    state.active.remove(&key);
    if let Some(waiters) = state.waiters.remove(&key) {
        for waiter in waiters {
            let _ = waiter.send(outcome.clone());
        }
    }
}

async fn worker_loop(inner: Arc<Inner>) {
    loop {
        let job = {
            let mut state = inner.state.lock().await;
            loop {
                if let Some(job) = claim_job(&mut state, &inner) {
                    break job;
                }
                drop(state);
                inner.notify.notified().await;
                state = inner.state.lock().await;
            }
        };

        // Detach the decode from the worker task so one blocked body cannot
        // hold the dispatcher. Admission is still bounded by `live <=
        // max_workers` in `claim_job`, so detached bodies cannot oversubscribe
        // decode; a new folder waits at most for already-running bodies, never
        // for the old queued backlog.
        let inner_job = inner.clone();
        tokio::spawn(async move {
            let generation = job.generation;
            let is_background = job.priority == WorkPriority::Background;
            let key = job.key.clone();
            if inner_job.generation.load(Ordering::SeqCst) != generation {
                // Cooperative cancel: do not poll a job the folder switch
                // already invalidated. Dropping the future skips the decode.
                settle_job(
                    &inner_job,
                    generation,
                    is_background,
                    key,
                    Err(JobError::Cancelled),
                )
                .await;
                inner_job.notify.notify_waiters();
                return;
            }
            let outcome = match std::panic::AssertUnwindSafe(job.work).catch_unwind().await {
                Ok(Ok(photo)) => Ok(photo),
                Ok(Err(err)) => Err(JobError::Failed(err.to_string())),
                Err(_) => {
                    // A panicking decode must not keep the admission slot or
                    // strand coalesced waiters: release both, then let callers
                    // retry or surface the error. Without this, a few panics
                    // exhaust `max_workers` and the grid stops filling.
                    log::error!(
                        "Image work panicked for {}; releasing its slot and waiters",
                        key.path
                    );
                    Err(JobError::Panicked)
                }
            };
            settle_job(&inner_job, generation, is_background, key, outcome).await;
            inner_job.notify.notify_waiters();
        });
    }
}

impl Clone for ImageWorkScheduler {
    fn clone(&self) -> Self {
        Self {
            inner: self.inner.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::FileMetadata;
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
    use std::time::Duration;

    fn photo(path: &str) -> PhotoMetadata {
        PhotoMetadata {
            metadata: FileMetadata {
                name: path.to_string(),
                modified: 1,
                created: 1,
                size: 1,
            },
            thumbnail_path: "t".into(),
            path: path.to_string(),
            sidecar_path: None,
            preview_path: None,
            exif: None,
            is_raw: false,
        }
    }

    #[tokio::test]
    async fn interactive_runs_before_queued_background() {
        let sched = ImageWorkScheduler::with_limits(1, 1);
        let gen = sched.begin_generation().await;
        let order = Arc::new(std::sync::Mutex::new(Vec::new()));

        let (release_tx, release_rx) = oneshot::channel::<()>();
        let release_rx = Arc::new(Mutex::new(Some(release_rx)));

        let gate = release_rx.clone();
        let block_handle = tokio::spawn({
            let sched = sched.clone();
            let order = order.clone();
            async move {
                sched
                    .run(
                        WorkPriority::Background,
                        WorkKey::materialize("/block", 1, 1),
                        gen,
                        move || {
                            let gate = gate;
                            let order = order;
                            async move {
                                order.lock().unwrap().push("block-start");
                                if let Some(rx) = gate.lock().await.take() {
                                    let _ = rx.await;
                                }
                                order.lock().unwrap().push("block-end");
                                Ok(photo("/block"))
                            }
                        },
                    )
                    .await
            }
        });

        tokio::time::sleep(Duration::from_millis(20)).await;

        let bg_handle = tokio::spawn({
            let sched = sched.clone();
            let order = order.clone();
            async move {
                sched
                    .run(
                        WorkPriority::Background,
                        WorkKey::materialize("/bg", 1, 1),
                        gen,
                        move || {
                            let order = order;
                            async move {
                                order.lock().unwrap().push("bg");
                                Ok(photo("/bg"))
                            }
                        },
                    )
                    .await
            }
        });

        tokio::time::sleep(Duration::from_millis(20)).await;

        let int_handle = tokio::spawn({
            let sched = sched.clone();
            let order = order.clone();
            async move {
                sched
                    .run(
                        WorkPriority::Interactive,
                        WorkKey::materialize("/int", 1, 1),
                        gen,
                        move || {
                            let order = order;
                            async move {
                                order.lock().unwrap().push("int");
                                Ok(photo("/int"))
                            }
                        },
                    )
                    .await
            }
        });

        tokio::time::sleep(Duration::from_millis(20)).await;
        let _ = release_tx.send(());

        let _ = block_handle.await.unwrap();
        let _ = int_handle.await.unwrap();
        let _ = bg_handle.await.unwrap();

        let seen = order.lock().unwrap().clone();
        let int_pos = seen.iter().position(|s| *s == "int").unwrap();
        let bg_pos = seen.iter().position(|s| *s == "bg").unwrap();
        assert!(
            int_pos < bg_pos,
            "interactive should run before background, got {seen:?}"
        );
    }

    #[tokio::test]
    async fn coalesce_runs_work_once() {
        let sched = ImageWorkScheduler::with_limits(2, 1);
        let gen = sched.begin_generation().await;
        let runs = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::new();
        for _ in 0..5 {
            let sched = sched.clone();
            let runs = runs.clone();
            handles.push(tokio::spawn(async move {
                sched
                    .run(
                        WorkPriority::Interactive,
                        WorkKey::materialize("/same", 5, 9),
                        gen,
                        move || {
                            let runs = runs;
                            async move {
                                runs.fetch_add(1, AtomicOrdering::SeqCst);
                                tokio::time::sleep(Duration::from_millis(30)).await;
                                Ok(photo("/same"))
                            }
                        },
                    )
                    .await
            }));
        }

        for handle in handles {
            let result = handle.await.unwrap().unwrap();
            assert_eq!(result.path, "/same");
        }
        assert_eq!(runs.load(AtomicOrdering::SeqCst), 1);
    }

    #[tokio::test]
    async fn stale_generation_cancels() {
        let sched = ImageWorkScheduler::with_limits(2, 1);
        let old = sched.begin_generation().await;
        let _new = sched.begin_generation().await;

        let err = sched
            .run(
                WorkPriority::Background,
                WorkKey::materialize("/x", 1, 1),
                old,
                || async { Ok(photo("/x")) },
            )
            .await
            .unwrap_err();
        assert!(
            matches!(err, crate::models::GalleryError::Cancelled),
            "stale submit must be typed Cancelled, got {err:?}"
        );
    }

    #[tokio::test]
    async fn construction_panic_does_not_poison_key() {
        let sched = ImageWorkScheduler::with_limits(2, 1);
        let gen = sched.begin_generation().await;

        let err = sched
            .run(
                WorkPriority::Interactive,
                WorkKey::materialize("/ctor-panic.jpg", 1, 1),
                gen,
                || -> std::pin::Pin<Box<dyn std::future::Future<Output = crate::models::Result<crate::models::PhotoMetadata>> + Send>> {
                    panic!("constructor exploded");
                },
            )
            .await
            .unwrap_err();
        assert!(
            !matches!(err, crate::models::GalleryError::Cancelled),
            "construction panic is not cancellation, got {err:?}"
        );

        // The key must still be usable: no `active`/`waiters` leak.
        let ok = tokio::time::timeout(
            Duration::from_secs(2),
            sched.run(
                WorkPriority::Interactive,
                WorkKey::materialize("/ctor-panic.jpg", 1, 1),
                gen,
                || async { Ok(photo("/ctor-panic.jpg")) },
            ),
        )
        .await
        .expect("scheduler deadlocked after construction panic")
        .expect("retry after construction panic must run");
        assert_eq!(ok.path, "/ctor-panic.jpg");
        assert_eq!(sched.live_bodies().await, 0);
    }

    #[tokio::test]
    async fn background_upgrade_to_interactive_coalesces() {
        let sched = ImageWorkScheduler::with_limits(1, 1);
        let gen = sched.begin_generation().await;
        let runs = Arc::new(AtomicUsize::new(0));

        let (release_tx, release_rx) = oneshot::channel::<()>();
        let release_rx = Arc::new(Mutex::new(Some(release_rx)));

        let gate = release_rx.clone();
        let block = tokio::spawn({
            let sched = sched.clone();
            async move {
                sched
                    .run(
                        WorkPriority::Interactive,
                        WorkKey::materialize("/hold", 1, 1),
                        gen,
                        move || {
                            let gate = gate;
                            async move {
                                if let Some(rx) = gate.lock().await.take() {
                                    let _ = rx.await;
                                }
                                Ok(photo("/hold"))
                            }
                        },
                    )
                    .await
            }
        });

        tokio::time::sleep(Duration::from_millis(15)).await;

        let runs_bg = runs.clone();
        let bg = tokio::spawn({
            let sched = sched.clone();
            async move {
                sched
                    .run(
                        WorkPriority::Background,
                        WorkKey::materialize("/up", 1, 1),
                        gen,
                        move || {
                            let runs = runs_bg;
                            async move {
                                runs.fetch_add(1, AtomicOrdering::SeqCst);
                                Ok(photo("/up"))
                            }
                        },
                    )
                    .await
            }
        });

        tokio::time::sleep(Duration::from_millis(15)).await;

        let runs_int = runs.clone();
        let int = tokio::spawn({
            let sched = sched.clone();
            async move {
                sched
                    .run(
                        WorkPriority::Interactive,
                        WorkKey::materialize("/up", 1, 1),
                        gen,
                        move || {
                            let runs = runs_int;
                            async move {
                                runs.fetch_add(1, AtomicOrdering::SeqCst);
                                Ok(photo("/up"))
                            }
                        },
                    )
                    .await
            }
        });

        let _ = release_tx.send(());
        let _ = block.await.unwrap();
        assert_eq!(bg.await.unwrap().unwrap().path, "/up");
        assert_eq!(int.await.unwrap().unwrap().path, "/up");
        assert_eq!(runs.load(AtomicOrdering::SeqCst), 1);
    }

    #[tokio::test]
    async fn in_flight_survives_generation_bump_and_serves_new_waiter() {
        let sched = ImageWorkScheduler::with_limits(1, 1);
        let old_gen = sched.begin_generation().await;
        let (release_tx, release_rx) = oneshot::channel::<()>();
        let gate = Arc::new(Mutex::new(Some(release_rx)));
        let runs = Arc::new(AtomicUsize::new(0));

        let old = tokio::spawn({
            let sched = sched.clone();
            let gate = gate.clone();
            let runs = runs.clone();
            async move {
                sched
                    .run(
                        WorkPriority::Background,
                        WorkKey::materialize("/a.jpg", 1, 1),
                        old_gen,
                        move || {
                            let gate = gate;
                            let runs = runs;
                            async move {
                                runs.fetch_add(1, AtomicOrdering::SeqCst);
                                if let Some(rx) = gate.lock().await.take() {
                                    let _ = rx.await;
                                }
                                Ok(photo("/a.jpg"))
                            }
                        },
                    )
                    .await
            }
        });

        tokio::time::sleep(Duration::from_millis(30)).await;
        let new_gen = sched.begin_generation().await;
        assert_ne!(old_gen, new_gen);

        let new_handle = tokio::spawn({
            let sched = sched.clone();
            async move {
                sched
                    .run(
                        WorkPriority::Interactive,
                        WorkKey::materialize("/a.jpg", 1, 1),
                        new_gen,
                        move || async move {
                            panic!("coalesced waiter must not run a second closure");
                        },
                    )
                    .await
            }
        });

        tokio::time::sleep(Duration::from_millis(20)).await;
        let _ = release_tx.send(());

        let old_result = old.await.unwrap();
        let new_result = new_handle.await.unwrap();
        assert!(
            old_result.is_ok(),
            "in-flight starter must still receive Ok so protocol can serve bytes, got {old_result:?}"
        );
        assert!(
            new_result.is_ok(),
            "new session waiter should receive Ok, got {new_result:?}"
        );
        assert_eq!(runs.load(AtomicOrdering::SeqCst), 1);
        assert!(sched.is_current(new_gen));
        assert!(!sched.is_current(old_gen));
    }

    /// Protocol-shaped regression: a folder switch must not turn an in-flight
    /// successful decode into a cancelled error for the waiter that started it.
    #[tokio::test]
    async fn successful_in_flight_decode_is_not_cancelled_after_generation_bump() {
        let sched = ImageWorkScheduler::with_limits(1, 1);
        let old_gen = sched.begin_generation().await;
        let (release_tx, release_rx) = oneshot::channel::<()>();
        let gate = Arc::new(Mutex::new(Some(release_rx)));

        let started = tokio::spawn({
            let sched = sched.clone();
            let gate = gate.clone();
            async move {
                sched
                    .run(
                        WorkPriority::Interactive,
                        WorkKey::materialize("/thumb.jpg", 1, 1),
                        old_gen,
                        move || {
                            let gate = gate;
                            async move {
                                if let Some(rx) = gate.lock().await.take() {
                                    let _ = rx.await;
                                }
                                Ok(photo("/thumb.jpg"))
                            }
                        },
                    )
                    .await
            }
        });

        tokio::time::sleep(Duration::from_millis(20)).await;
        let _new_gen = sched.begin_generation().await;
        let _ = release_tx.send(());

        let result = started.await.unwrap();
        assert!(
            result.is_ok(),
            "protocol waiter would 404 if this were Cancelled: {result:?}"
        );
    }

    /// Hard bound: running stale bodies keep their slots, so a new folder
    /// waits at most for already-running decodes — never for the old queued
    /// backlog. `live = running_current + running_stale <= max_workers`.
    #[tokio::test]
    async fn stale_in_flight_holds_bound_and_queued_backlog_is_dropped() {
        let sched = ImageWorkScheduler::with_limits(1, 1);
        let old_gen = sched.begin_generation().await;
        let (release_tx, release_rx) = oneshot::channel::<()>();
        let gate = Arc::new(Mutex::new(Some(release_rx)));
        let stale_entered = Arc::new(AtomicUsize::new(0));
        let fresh_entered = Arc::new(AtomicUsize::new(0));
        let queued_runs = Arc::new(AtomicUsize::new(0));

        let stale = tokio::spawn({
            let sched = sched.clone();
            let gate = gate.clone();
            let stale_entered = stale_entered.clone();
            async move {
                sched
                    .run(
                        WorkPriority::Background,
                        WorkKey::materialize("/old.jpg", 1, 1),
                        old_gen,
                        move || {
                            let gate = gate;
                            let stale_entered = stale_entered;
                            async move {
                                stale_entered.fetch_add(1, AtomicOrdering::SeqCst);
                                if let Some(rx) = gate.lock().await.take() {
                                    let _ = rx.await;
                                }
                                Ok(photo("/old.jpg"))
                            }
                        },
                    )
                    .await
            }
        });

        let fill_deadline = Instant::now() + Duration::from_secs(2);
        while stale_entered.load(AtomicOrdering::SeqCst) == 0 {
            assert!(
                Instant::now() < fill_deadline,
                "stale job never entered its body"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        let queued_runs_bg = queued_runs.clone();
        let queued = tokio::spawn({
            let sched = sched.clone();
            async move {
                sched
                    .run(
                        WorkPriority::Interactive,
                        WorkKey::materialize("/queued.jpg", 1, 1),
                        old_gen,
                        move || {
                            let queued_runs = queued_runs_bg;
                            async move {
                                queued_runs.fetch_add(1, AtomicOrdering::SeqCst);
                                Ok(photo("/queued.jpg"))
                            }
                        },
                    )
                    .await
            }
        });
        tokio::time::sleep(Duration::from_millis(20)).await;

        let new_gen = sched.begin_generation().await;
        let fresh = tokio::spawn({
            let sched = sched.clone();
            let fresh_entered = fresh_entered.clone();
            async move {
                sched
                    .run(
                        WorkPriority::Interactive,
                        WorkKey::materialize("/new.jpg", 1, 1),
                        new_gen,
                        move || {
                            let fresh_entered = fresh_entered;
                            async move {
                                fresh_entered.fetch_add(1, AtomicOrdering::SeqCst);
                                Ok(photo("/new.jpg"))
                            }
                        },
                    )
                    .await
            }
        });

        // New work must wait for the running stale body under the hard bound,
        // but the old queued backlog is already gone.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            fresh_entered.load(AtomicOrdering::SeqCst),
            0,
            "fresh job must wait while the stale body holds the only slot"
        );
        assert!(
            sched.live_bodies().await <= 1,
            "live bodies must stay within the cap"
        );
        assert!(
            sched.workers_started().await <= 1,
            "workers_started exceeded max_workers"
        );

        let _ = release_tx.send(());
        let fresh_result = tokio::time::timeout(Duration::from_secs(2), fresh)
            .await
            .expect("new generation decode did not finish after stale release")
            .unwrap();
        assert!(
            fresh_result.is_ok(),
            "new generation job failed: {fresh_result:?}"
        );

        assert!(stale.await.unwrap().is_ok());
        let queued_result = queued.await.unwrap();
        assert!(
            queued_result.is_err(),
            "queued stale job should be cancelled, got {queued_result:?}"
        );
        assert_eq!(
            queued_runs.load(AtomicOrdering::SeqCst),
            0,
            "cancelled queued job must not be decoded"
        );
        assert_eq!(sched.live_bodies().await, 0);
    }

    /// Folder switches keep `live <= max_workers` and `workers_started` within
    /// the cap. New generations wait for running stale bodies, then run.
    #[tokio::test]
    async fn rapid_generation_bumps_stay_bounded_and_new_work_completes() {
        let max_workers = 2;
        let sched = ImageWorkScheduler::with_limits(max_workers, 1);
        let gen = sched.begin_generation().await;
        let concurrent = Arc::new(AtomicUsize::new(0));
        let max_observed = Arc::new(AtomicUsize::new(0));
        let mut release_txs = Vec::new();
        let mut stale_handles = Vec::new();

        for i in 0..max_workers {
            let (release_tx, release_rx) = oneshot::channel::<()>();
            let gate = Arc::new(Mutex::new(Some(release_rx)));
            release_txs.push(release_tx);
            let path = format!("/stale-{i}.jpg");
            let sched = sched.clone();
            let concurrent = concurrent.clone();
            let max_observed = max_observed.clone();
            stale_handles.push(tokio::spawn(async move {
                sched
                    .run(
                        // Interactive so we fill the whole pool (background alone
                        // is capped by max_background).
                        WorkPriority::Interactive,
                        WorkKey::materialize(path.clone(), 1, 1),
                        gen,
                        move || {
                            let gate = gate;
                            let concurrent = concurrent;
                            let max_observed = max_observed;
                            async move {
                                let now = concurrent.fetch_add(1, AtomicOrdering::SeqCst) + 1;
                                max_observed.fetch_max(now, AtomicOrdering::SeqCst);
                                if let Some(rx) = gate.lock().await.take() {
                                    let _ = rx.await;
                                }
                                concurrent.fetch_sub(1, AtomicOrdering::SeqCst);
                                Ok(photo(&path))
                            }
                        },
                    )
                    .await
            }));
        }

        let fill_deadline = Instant::now() + Duration::from_millis(500);
        while concurrent.load(AtomicOrdering::SeqCst) < max_workers {
            assert!(
                Instant::now() < fill_deadline,
                "timed out waiting for {max_workers} in-flight bodies, have {}",
                concurrent.load(AtomicOrdering::SeqCst)
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        let mut interactive_handles = Vec::new();
        for bump in 0..8 {
            let new_gen = sched.begin_generation().await;
            let path = format!("/new-{bump}.jpg");
            let sched = sched.clone();
            interactive_handles.push(tokio::spawn(async move {
                sched
                    .run(
                        WorkPriority::Interactive,
                        WorkKey::materialize(path.clone(), 1, 1),
                        new_gen,
                        move || {
                            let path = path.clone();
                            async move {
                                tokio::time::sleep(Duration::from_millis(5)).await;
                                Ok(photo(&path))
                            }
                        },
                    )
                    .await
            }));
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        // Under the hard bound new work waits for running bodies. Release the
        // stale gates, then everything must complete within the cap.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            sched.live_bodies().await <= max_workers,
            "live bodies exceeded max_workers during generation bumps"
        );
        for tx in release_txs {
            let _ = tx.send(());
        }
        for handle in stale_handles {
            let _ = handle.await.unwrap();
        }

        for handle in interactive_handles {
            let joined = tokio::time::timeout(Duration::from_secs(5), handle)
                .await
                .expect("new generation did not finish after stale release");
            let result = joined.unwrap();
            assert!(
                result.is_ok() || matches!(result, Err(crate::models::GalleryError::Cancelled)),
                "new generation job failed unexpectedly: {result:?}"
            );
        }
        assert!(
            sched.workers_started().await <= max_workers,
            "workers_started exceeded max_workers during generation bumps"
        );
        assert!(
            max_observed.load(AtomicOrdering::SeqCst) <= max_workers,
            "concurrent decode bodies exceeded the cap"
        );
        assert_eq!(sched.live_bodies().await, 0);
    }

    /// Detaching slots and spawning overflow workers on each bump was the hang:
    /// workers_started climbed past the cap while stale decode still ran.
    #[tokio::test]
    async fn generation_bumps_do_not_spawn_past_max_workers() {
        let max_workers = 3;
        let sched = ImageWorkScheduler::with_limits(max_workers, 1);
        let gen = sched.begin_generation().await;
        let mut release_txs = Vec::new();
        let mut handles = Vec::new();

        for i in 0..max_workers {
            let (release_tx, release_rx) = oneshot::channel::<()>();
            let gate = Arc::new(Mutex::new(Some(release_rx)));
            release_txs.push(release_tx);
            let path = format!("/hold-{i}.jpg");
            let sched = sched.clone();
            handles.push(tokio::spawn(async move {
                sched
                    .run(
                        WorkPriority::Interactive,
                        WorkKey::materialize(path.clone(), 1, 1),
                        gen,
                        move || {
                            let gate = gate;
                            async move {
                                if let Some(rx) = gate.lock().await.take() {
                                    let _ = rx.await;
                                }
                                Ok(photo(&path))
                            }
                        },
                    )
                    .await
            }));
        }

        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(sched.workers_started().await, max_workers);

        for _ in 0..10 {
            let _ = sched.begin_generation().await;
        }

        let started = sched.workers_started().await;
        assert!(
            started <= max_workers,
            "workers_started={started} exceeded max_workers={max_workers} after generation bumps"
        );

        for tx in release_txs {
            let _ = tx.send(());
        }
        for handle in handles {
            let _ = handle.await.unwrap();
        }
    }

    /// Visible decodes use every worker. Background does not take a free slot
    /// while any interactive job is still running, and a freed slot goes to
    /// queued visible work first.
    #[tokio::test]
    async fn visible_work_is_admitted_ahead_of_background() {
        let sched = ImageWorkScheduler::with_limits(2, 1);
        let gen = sched.begin_generation().await;
        let interactive_entered = Arc::new(AtomicUsize::new(0));
        let mut releases = Vec::new();
        let mut interactive = Vec::new();

        for i in 0..2 {
            let (release_tx, release_rx) = oneshot::channel::<()>();
            releases.push(release_tx);
            let gate = Arc::new(Mutex::new(Some(release_rx)));
            let sched = sched.clone();
            let interactive_entered = interactive_entered.clone();
            let path = format!("/visible-{i}.jpg");
            interactive.push(tokio::spawn(async move {
                sched
                    .run(
                        WorkPriority::Interactive,
                        WorkKey::materialize(path.clone(), 1, 1),
                        gen,
                        move || {
                            let gate = gate;
                            let interactive_entered = interactive_entered;
                            async move {
                                interactive_entered.fetch_add(1, AtomicOrdering::SeqCst);
                                if let Some(rx) = gate.lock().await.take() {
                                    let _ = rx.await;
                                }
                                Ok(photo(&path))
                            }
                        },
                    )
                    .await
            }));
        }

        let fill_deadline = Instant::now() + Duration::from_secs(2);
        while interactive_entered.load(AtomicOrdering::SeqCst) < 2 {
            assert!(
                Instant::now() < fill_deadline,
                "visible jobs did not fill both workers"
            );
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        let background_entered = Arc::new(AtomicUsize::new(0));
        let background = {
            let sched = sched.clone();
            let background_entered = background_entered.clone();
            tokio::spawn(async move {
                sched
                    .run(
                        WorkPriority::Background,
                        WorkKey::materialize("/bg.jpg", 1, 1),
                        gen,
                        move || {
                            let background_entered = background_entered;
                            async move {
                                background_entered.fetch_add(1, AtomicOrdering::SeqCst);
                                Ok(photo("/bg.jpg"))
                            }
                        },
                    )
                    .await
            })
        };

        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(
            background_entered.load(AtomicOrdering::SeqCst),
            0,
            "background took a worker while visible decodes were running"
        );

        // One visible job finishes and one is still running. The freed slot
        // must not start background.
        let _ = releases.remove(0).send(());
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(
            background_entered.load(AtomicOrdering::SeqCst),
            0,
            "background started while a visible job was still in flight"
        );

        let _ = releases.remove(0).send(());
        let bg_result = tokio::time::timeout(Duration::from_secs(2), background)
            .await
            .expect("background was not admitted after visible work went idle")
            .unwrap();
        assert!(bg_result.is_ok());
        assert_eq!(background_entered.load(AtomicOrdering::SeqCst), 1);
        for handle in interactive {
            let _ = handle.await.unwrap();
        }
    }

    #[tokio::test]
    async fn panicking_job_releases_its_slot_and_waiters() {
        let sched = ImageWorkScheduler::with_limits(1, 1);
        let gen = sched.begin_generation().await;

        let failed = sched
            .run(
                WorkPriority::Interactive,
                WorkKey::materialize("/panic.jpg", 1, 1),
                gen,
                || async { panic!("decode exploded") },
            )
            .await;
        assert!(failed.is_err(), "a panicking job must answer its waiter");

        // The only admission slot must be free again. Before the catch_unwind
        // fix this timed out: `running_current` never dropped and `active`
        // kept the poisoned key, so every later job waited forever.
        let ok = tokio::time::timeout(
            Duration::from_secs(2),
            sched.run(
                WorkPriority::Interactive,
                WorkKey::materialize("/ok.jpg", 1, 1),
                gen,
                || async { Ok(photo("/ok.jpg")) },
            ),
        )
        .await
        .expect("scheduler deadlocked after a panicking job")
        .expect("the next job must run");
        assert_eq!(ok.path, "/ok.jpg");
    }

    #[tokio::test]
    async fn stale_check_tracks_begin_generation() {
        let sched = ImageWorkScheduler::with_limits(2, 1);
        let first = sched.begin_generation().await;
        let check = sched.stale_check(first);
        assert!(!check.is_stale());
        let _second = sched.begin_generation().await;
        assert!(check.is_stale());
        assert!(!sched.stale_check(sched.current_generation()).is_stale());
    }
}
