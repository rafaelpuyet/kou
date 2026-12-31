// Local semantic model provisioning state: progress, errors, retries, non-blocking prepare
// and cached startup without touching the network.
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kou::memory::{
    DEFAULT_EMBEDDING_MODEL, DEFAULT_RERANKER_MODEL, EnsureOptions, LocalModelState, MemoryError,
    MemoryPrepareOptions, MemoryProvisioner, MemoryProvisionerDeps,
};
use tempfile::tempdir;

fn wait_until(mut condition: impl FnMut() -> bool) {
    for _ in 0..200 {
        if condition() {
            return;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    panic!("condition was not met in time");
}

#[test]
fn provisioning_tracks_progress_errors_prepare_and_cache() {
    let dir = tempdir().unwrap();
    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_clone = Arc::clone(&attempts);
    let signaled = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
    let signaled_clone = Arc::clone(&signaled);
    let deps = MemoryProvisionerDeps::default()
        .with_warm_embedder(
            move |_model: &str, on_progress: &(dyn Fn(f64) + Send + Sync)| {
                let attempt = attempts_clone.fetch_add(1, Ordering::SeqCst);
                if attempt == 0 {
                    return Err(MemoryError::Other("network down".to_owned()));
                }
                on_progress(0.42);
                on_progress(2.0);
                let (lock, cvar) = &*signaled_clone;
                let mut fired = lock.lock().unwrap();
                *fired = true;
                cvar.notify_all();
                while *fired {
                    fired = cvar.wait(fired).unwrap();
                }
                Ok(())
            },
        )
        .with_warm_reranker(|_model: &str, _on_progress: &(dyn Fn(f64) + Send + Sync)| Ok(()));
    let provisioner = MemoryProvisioner::new(dir.path(), deps);
    provisioner.ensure_embedder();
    let status = provisioner.snapshot().embedder;
    assert_eq!(status.state, LocalModelState::Error);
    assert_eq!(status.progress, None);
    assert_eq!(status.model, DEFAULT_EMBEDDING_MODEL);
    assert_eq!(status.error.as_deref(), Some("network down"));
    let worker = provisioner.clone();
    let thread = std::thread::spawn(move || worker.ensure_embedder());
    wait_until(|| {
        let (lock, _) = &*signaled;
        *lock.lock().unwrap()
    });
    let status = provisioner.snapshot().embedder;
    assert_eq!(status.state, LocalModelState::Downloading);
    assert_eq!(status.progress, Some(1.0));
    {
        let (lock, cvar) = &*signaled;
        *lock.lock().unwrap() = false;
        cvar.notify_all();
    }
    thread.join().unwrap();
    assert_eq!(
        provisioner.snapshot().embedder.state,
        LocalModelState::Ready
    );
    assert_eq!(provisioner.snapshot().embedder.progress, Some(1.0));

    let loaded = Arc::new(Mutex::new(Vec::<String>::new()));
    let embed_loaded = Arc::clone(&loaded);
    let rerank_loaded = Arc::clone(&loaded);
    let deps = MemoryProvisionerDeps::default()
        .with_warm_embedder(move |model, _| {
            embed_loaded
                .lock()
                .unwrap()
                .push(format!("embedder:{model}"));
            Ok(())
        })
        .with_warm_reranker(move |model, _| {
            rerank_loaded
                .lock()
                .unwrap()
                .push(format!("reranker:{model}"));
            Ok(())
        });
    let provisioner = MemoryProvisioner::new(dir.path(), deps);
    // The model cannot finish loading while its list is held.
    let loading = loaded.lock().unwrap();
    let status = provisioner.prepare(MemoryPrepareOptions {
        embedder_model: Some("custom/embedder".to_owned()),
        ..MemoryPrepareOptions::default()
    });
    drop(loading);
    assert_eq!(status.embedder.state, LocalModelState::Downloading);
    assert_eq!(status.embedder.model, "custom/embedder");
    assert_eq!(status.reranker.state, LocalModelState::Idle);
    wait_until(|| loaded.lock().unwrap().len() == 1);
    assert_eq!(
        loaded.lock().unwrap().as_slice(),
        ["embedder:custom/embedder"]
    );
    provisioner.prepare(MemoryPrepareOptions {
        reranker: Some(true),
        ..MemoryPrepareOptions::default()
    });
    wait_until(|| loaded.lock().unwrap().len() == 2);
    assert_eq!(
        loaded.lock().unwrap().as_slice(),
        [
            "embedder:custom/embedder",
            &format!("reranker:{DEFAULT_RERANKER_MODEL}")
        ]
    );
    loaded.lock().unwrap().clear();
    provisioner.prepare(MemoryPrepareOptions {
        reranker: Some(false),
        ..MemoryPrepareOptions::default()
    });
    std::thread::sleep(Duration::from_millis(20));
    assert!(loaded.lock().unwrap().is_empty());
    provisioner.ensure_reranker_model("custom/reranker", EnsureOptions::default());
    assert_eq!(provisioner.snapshot().reranker.model, "custom/reranker");
    assert_eq!(
        provisioner
            .status_for_reranker(Some("other/reranker"))
            .state,
        LocalModelState::Idle
    );

    let starts = Arc::new(Mutex::new(Vec::<String>::new()));
    let embed_starts = Arc::clone(&starts);
    let rerank_starts = Arc::clone(&starts);
    let deps = MemoryProvisionerDeps::default()
        .with_warm_embedder(move |model, _| {
            embed_starts
                .lock()
                .unwrap()
                .push(format!("embedder:{model}"));
            Ok(())
        })
        .with_warm_reranker(move |model, _| {
            rerank_starts
                .lock()
                .unwrap()
                .push(format!("reranker:{model}"));
            Ok(())
        })
        .with_is_cached(|_, model| model == "cached/embedder");
    let provisioner = MemoryProvisioner::new(dir.path(), deps);
    provisioner.start(Some("cached/embedder"), Some("missing/reranker"));
    let ready = provisioner.status_for_embedder(None);
    assert_eq!(
        (ready.state, ready.progress, ready.model.as_str()),
        (LocalModelState::Ready, Some(1.0), "cached/embedder")
    );
    wait_until(|| starts.lock().unwrap().len() == 1);
    assert_eq!(
        starts.lock().unwrap().as_slice(),
        ["reranker:missing/reranker"]
    );
    assert_eq!(
        provisioner.status_for_reranker(None).state,
        LocalModelState::Ready
    );
    starts.lock().unwrap().clear();
    let prepared = provisioner.prepare(MemoryPrepareOptions {
        embedder_model: Some("cached/embedder".to_owned()),
        reranker: Some(false),
        ..MemoryPrepareOptions::default()
    });
    assert_eq!(prepared.embedder.state, LocalModelState::Ready);
    std::thread::sleep(Duration::from_millis(20));
    assert!(starts.lock().unwrap().is_empty());

    #[cfg(not(feature = "onnx"))]
    {
        let defaults = MemoryProvisioner::with_defaults(dir.path());
        defaults.ensure_embedder();
        assert!(
            defaults
                .snapshot()
                .embedder
                .error
                .unwrap_or_default()
                .contains("local model runtime disabled")
        );
    }
}
