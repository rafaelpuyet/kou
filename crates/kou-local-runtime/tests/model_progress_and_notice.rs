use kou_local_runtime::cache::{model_notice, sha256_hex};
use kou_local_runtime::download::{
    CancelToken, DownloadError, DownloadProgress, ModelTransport, ResolvedModelFile,
    TransportError, download_file_with, part_path,
};
use serde_json::json;
use std::fs;
use std::io::Write;
use std::sync::{Arc, Mutex};
use tempfile::TempDir;

struct ChunkedTransport {
    data: Vec<u8>,
    chunk_size: usize,
    fail: Option<String>,
}

impl ModelTransport for ChunkedTransport {
    fn fetch(&self, _url: &str) -> Result<Vec<u8>, TransportError> {
        if let Some(message) = &self.fail {
            return Err(TransportError::new(message.clone()));
        }
        Ok(self.data.clone())
    }

    fn fetch_streaming(&self, _url: &str, sink: &mut dyn Write) -> Result<u64, TransportError> {
        if let Some(message) = &self.fail {
            return Err(TransportError::new(message.clone()));
        }
        for chunk in self.data.chunks(self.chunk_size.max(1)) {
            sink.write_all(chunk).map_err(TransportError::Io)?;
        }
        Ok(self.data.len() as u64)
    }
}

fn resolved_file(data: &[u8]) -> ResolvedModelFile {
    ResolvedModelFile {
        path: "onnx/model_quantized.onnx".to_string(),
        url: "https://example.test/weights".to_string(),
        size: Some(data.len() as u64),
        sha256: Some(sha256_hex(data)),
    }
}

#[test]
fn model_download_reports_progress_and_cancels_or_fails_cleanly() {
    let temp = TempDir::new().unwrap();
    let target = temp.path().join("models").join("weights.bin");
    let data = vec![3u8; 100];
    let file = resolved_file(&data);
    let transport = ChunkedTransport {
        data: data.clone(),
        chunk_size: 10,
        fail: None,
    };
    let progress = Arc::new(Mutex::new(Vec::<DownloadProgress>::new()));
    let captured = Arc::clone(&progress);
    fs::create_dir_all(target.parent().unwrap()).unwrap();
    fs::write(part_path(&target), b"stale partial").unwrap();
    download_file_with(
        &transport,
        &file,
        &target,
        Some(&move |update: DownloadProgress| captured.lock().unwrap().push(update)),
        None,
    )
    .unwrap();
    assert_eq!(fs::read(&target).unwrap(), data);
    assert!(!part_path(&target).exists());
    let progress = progress.lock().unwrap().clone();
    assert_eq!(progress.first().unwrap().loaded, 0);
    assert_eq!(progress.last().unwrap().loaded, data.len() as u64);
    assert_eq!(progress.last().unwrap().total, Some(data.len() as u64));
    assert!(
        progress
            .windows(2)
            .all(|pair| pair[0].loaded <= pair[1].loaded)
    );
    assert!(progress.len() > 2, "progress arrives per chunk");

    let cancel_target = temp.path().join("models").join("cancelled.bin");
    let cancel = CancelToken::new();
    let cancel_in_callback = cancel.clone();
    let error = download_file_with(
        &transport,
        &file,
        &cancel_target,
        Some(&move |update| {
            if update.loaded > 0 {
                cancel_in_callback.cancel();
            }
        }),
        Some(&cancel),
    )
    .unwrap_err();
    assert!(matches!(error, DownloadError::Cancelled));
    assert!(!cancel_target.exists());
    assert!(!part_path(&cancel_target).exists());

    let failed_target = temp.path().join("models").join("failed.bin");
    let failing = ChunkedTransport {
        data: data.clone(),
        chunk_size: 10,
        fail: Some("connection reset".to_string()),
    };
    let error = download_file_with(&failing, &file, &failed_target, None, None).unwrap_err();
    assert!(matches!(error, DownloadError::Transport(_)));
    assert!(!failed_target.exists());
    assert!(!part_path(&failed_target).exists());

    let cancelled_before = target.clone();
    let pre_cancelled = CancelToken::new();
    pre_cancelled.cancel();
    let error = download_file_with(
        &transport,
        &file,
        &cancelled_before,
        None,
        Some(&pre_cancelled),
    )
    .unwrap_err();
    assert!(matches!(error, DownloadError::Cancelled));
}

#[test]
fn model_notice_aggregates_progress_and_announces_first_weights_download() {
    let values = Arc::new(Mutex::new(Vec::<f64>::new()));
    let captured = Arc::clone(&values);
    let mut notice = model_notice(
        "example/model",
        100,
        false,
        Some(Box::new(move |progress| {
            captured.lock().unwrap().push(progress);
        })),
    );
    assert!(notice.notice().is_none());
    notice.progress_callback(&json!({"status": "initiate", "file": "config.json"}));
    notice.progress_callback(&json!({"status": "initiate", "file": "onnx/model.onnx"}));
    notice.progress_callback(&json!({
        "status": "progress", "file": "config.json", "total": 100, "loaded": 50
    }));
    assert_eq!(notice.notice(), None);
    notice.progress_callback(&json!({
        "status": "download", "file": "onnx/model.onnx", "total": 300, "loaded": 50
    }));
    assert!(notice.announced());
    assert_eq!(
        notice.notice(),
        Some("[kou] downloading model example/model (~100MB, first run only)...")
    );
    notice.progress_callback(&json!({"status": "done", "file": "config.json", "total": 100}));
    notice.progress_callback(&json!({
        "status": "done", "file": "onnx/model.onnx", "total": 300
    }));
    let values = values.lock().unwrap().clone();
    let expected = [0.5, 0.25, 0.375, 1.0];
    assert_eq!(values.len(), expected.len());
    for (actual, expected) in values.iter().zip(expected) {
        assert!((actual - expected).abs() < 1e-9, "{actual} != {expected}");
    }

    let cached = model_notice("example/model", 0, true, None);
    assert_eq!(
        cached.notice(),
        Some("[kou] loaded local model example/model")
    );
    assert!(!cached.announced());
    let mut cached = cached;
    cached.progress_callback(&json!({
        "status": "download", "file": "MODEL.ONNX", "total": 1048576
    }));
    assert_eq!(
        cached.notice(),
        Some("[kou] loaded local model example/model")
    );

    let mut derived = model_notice("example/model", 0, false, None);
    derived.progress_callback(&json!({
        "status": "progress", "file": "weights.safetensors", "total": 11_010_048u64, "loaded": 1
    }));
    assert_eq!(
        derived.notice(),
        Some("[kou] downloading model example/model (~11MB, first run only)...")
    );
    let mut tiny = model_notice("example/model", 0, false, None);
    tiny.progress_callback(&json!({
        "status": "download", "file": "weights.gguf", "total": 1000, "loaded": 1
    }));
    assert!(tiny.notice().is_none());
}
