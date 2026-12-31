use std::sync::{Mutex, OnceLock};

use tokio::sync::oneshot;

use crate::voice::cohere_transcribe::BoxFuture;

type LoadFuture = BoxFuture<'static, Result<(), String>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadKind {
    Tts,
    Stt,
    Embedder,
    Reranker,
}

impl DownloadKind {
    fn rank(self) -> usize {
        match self {
            Self::Tts => 0,
            Self::Stt => 1,
            Self::Embedder => 2,
            Self::Reranker => 3,
        }
    }
}

struct QueueJob {
    rank: usize,
    sequence: u64,
    load: Box<dyn FnOnce() -> LoadFuture + Send>,
    reply: oneshot::Sender<Result<(), String>>,
}

struct QueueState {
    waiting: Vec<QueueJob>,
    running: bool,
    sequence: u64,
}

static QUEUE: OnceLock<Mutex<QueueState>> = OnceLock::new();

fn queue() -> &'static Mutex<QueueState> {
    QUEUE.get_or_init(|| {
        Mutex::new(QueueState {
            waiting: Vec::new(),
            running: false,
            sequence: 0,
        })
    })
}

async fn drive_queue() {
    tokio::task::yield_now().await;
    loop {
        let job = {
            let mut state = queue()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.waiting.is_empty() {
                state.running = false;
                return;
            }
            state.waiting.sort_by_key(|job| (job.rank, job.sequence));
            state.waiting.remove(0)
        };
        let result = (job.load)().await;
        let _ = job.reply.send(result);
    }
}

/// Automatic downloads run one at a time, ordered by usefulness.
pub async fn download_in_order<F>(kind: DownloadKind, load: F) -> Result<(), String>
where
    F: FnOnce() -> LoadFuture + Send + 'static,
{
    let (sender, receiver) = oneshot::channel();
    let start_driver = {
        let mut state = queue()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.sequence += 1;
        let sequence = state.sequence;
        state.waiting.push(QueueJob {
            rank: kind.rank(),
            sequence,
            load: Box::new(load),
            reply: sender,
        });
        let was_running = state.running;
        if !was_running {
            state.running = true;
        }
        !was_running
    };
    if start_driver {
        tokio::spawn(drive_queue());
    }
    receiver
        .await
        .unwrap_or_else(|_| Err("the download queue closed".to_owned()))
}
