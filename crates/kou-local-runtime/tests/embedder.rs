use kou_local_runtime::device::{DevicePolicy, OnnxDevice};
use kou_local_runtime::embedder::{
    EmbedError, Embedder, EmbeddingBatch, FeatureExtractor, LocalEmbedder, l2_normalize, mean_pool,
    normalize_rows, pool_and_normalize,
};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

fn cpu_policy() -> Arc<DevicePolicy> {
    Arc::new(DevicePolicy::with_probe(
        Some("cpu"),
        "windows",
        "x86_64",
        false,
    ))
}

fn auto_policy() -> Arc<DevicePolicy> {
    Arc::new(DevicePolicy::with_probe(None, "windows", "x86_64", false))
}

struct FakeExtractor {
    dim: usize,
    calls: Arc<Mutex<Vec<Vec<String>>>>,
    fail_next: Arc<AtomicBool>,
    active: Option<Arc<AtomicUsize>>,
    max_active: Option<Arc<AtomicUsize>>,
    delay: Option<Duration>,
}

impl FeatureExtractor for FakeExtractor {
    fn extract(&self, texts: &[String]) -> Result<EmbeddingBatch, EmbedError> {
        if let (Some(active), Some(max_active)) = (&self.active, &self.max_active) {
            let now = active.fetch_add(1, Ordering::SeqCst) + 1;
            max_active.fetch_max(now, Ordering::SeqCst);
        }
        if let Some(delay) = self.delay {
            thread::sleep(delay);
        }
        self.calls.lock().unwrap().push(texts.to_vec());
        let result = if self.fail_next.swap(false, Ordering::SeqCst) {
            Err(EmbedError::Inference("synthetic failure".to_string()))
        } else {
            let mut data = Vec::with_capacity(texts.len() * self.dim);
            for (index, text) in texts.iter().enumerate() {
                let base: f32 = text.parse().unwrap_or((index + 1) as f32);
                let mut row = vec![0.0f32; self.dim];
                row[0] = base;
                if self.dim > 1 {
                    row[1] = base * 2.0;
                }
                if self.dim > 2 {
                    row[2] = 1.0;
                }
                data.extend(row);
            }
            Ok(EmbeddingBatch {
                data,
                dims: vec![texts.len(), self.dim],
            })
        };
        if let Some(active) = &self.active {
            active.fetch_sub(1, Ordering::SeqCst);
        }
        result
    }
}

#[test]
fn pooling_uses_attention_mask_then_l2_normalizes() {
    let hidden = [
        1.0, 2.0, 3.0, 4.0, 100.0, 100.0, // row 0: 2 unmasked tokens, 1 padded
        0.5, 0.5, 0.5, 0.5, 0.0, 0.0, // row 1: 1 unmasked token
    ];
    let mask = [1u32, 1, 0, 1, 0, 0];
    let raw = mean_pool(&hidden, &mask, 2, 3, 2).unwrap();
    assert_eq!(raw, vec![2.0, 3.0, 0.5, 0.5]);
    let pooled = pool_and_normalize(&hidden, &mask, 2, 3, 2).unwrap();
    let norm0 = 13.0f32.sqrt();
    assert!((pooled[0] - 2.0 / norm0).abs() < 1e-6);
    assert!((pooled[1] - 3.0 / norm0).abs() < 1e-6);
    assert!((pooled[2] - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-6);
    assert!((pooled[3] - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-6);
    let length = (pooled[0] * pooled[0] + pooled[1] * pooled[1]).sqrt();
    assert!((length - 1.0).abs() < 1e-6);

    let zero_mask = mean_pool(&[9.0, 9.0, 9.0, 9.0], &[0, 0], 1, 2, 2).unwrap();
    assert_eq!(zero_mask, vec![0.0, 0.0]);
    assert!(mean_pool(&hidden, &mask, 2, 3, 3).is_err());
    assert!(mean_pool(&hidden, &[1, 1], 2, 3, 2).is_err());
}

#[test]
fn default_embedding_width_pooling_normalizes_to_unit_length() {
    let mut hidden = vec![1.0f32; 1024];
    hidden.extend(vec![999.0f32; 1024]);
    let pooled = pool_and_normalize(&hidden, &[1, 0], 1, 2, 1024).unwrap();
    assert_eq!(pooled.len(), 1024);
    let norm: f32 = pooled.iter().map(|value| value * value).sum::<f32>().sqrt();
    assert!((norm - 1.0).abs() < 1e-5);
    assert!((pooled[0] - 1.0 / 32.0).abs() < 1e-6);

    let mut zero = vec![0.0f32; 4];
    l2_normalize(&mut zero);
    assert_eq!(zero, vec![0.0; 4]);
    let mut rows = vec![3.0, 4.0, 0.0, 0.0];
    normalize_rows(&mut rows, 2);
    assert!((rows[0] - 0.6).abs() < 1e-6);
    assert!((rows[1] - 0.8).abs() < 1e-6);
    assert_eq!(&rows[2..], &[0.0, 0.0]);
}

#[test]
fn local_embedder_batches_cpu_requests_and_tracks_dim() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let fail_next = Arc::new(AtomicBool::new(false));
    let loads = Arc::new(AtomicUsize::new(0));
    let loader = {
        let calls = Arc::clone(&calls);
        let fail_next = Arc::clone(&fail_next);
        let loads = Arc::clone(&loads);
        Arc::new(move |_model: &str, _device: OnnxDevice| {
            loads.fetch_add(1, Ordering::SeqCst);
            Ok::<Box<dyn FeatureExtractor>, EmbedError>(Box::new(FakeExtractor {
                dim: 3,
                calls: Arc::clone(&calls),
                fail_next: Arc::clone(&fail_next),
                active: None,
                max_active: None,
                delay: None,
            }))
        })
    };
    let embedder = LocalEmbedder::with_loader("batch-model", 4, loader, cpu_policy());
    assert_eq!(embedder.dim(), 0);
    assert_eq!(embedder.name(), "local:batch-model");
    assert_eq!(embedder.identity(), "local:batch-model");
    assert!(!embedder.is_loaded());

    let texts: Vec<String> = ["1", "2", "3", "4", "5"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    let vectors = embedder.embed(&texts).unwrap();
    assert_eq!(vectors.len(), 5);
    assert_eq!(embedder.dim(), 3);
    assert!(embedder.is_loaded());
    assert_eq!(loads.load(Ordering::SeqCst), 1);
    let batches = calls.lock().unwrap().clone();
    assert_eq!(batches, vec![vec!["1", "2"], vec!["3", "4"], vec!["5"]]);
    assert_eq!(vectors[0], vec![1.0, 2.0, 1.0]);
    assert_eq!(vectors[3], vec![4.0, 8.0, 1.0]);
    assert_eq!(vectors[4], vec![5.0, 10.0, 1.0]);

    embedder.embed(&["6".to_string()]).unwrap();
    assert_eq!(loads.load(Ordering::SeqCst), 1, "reuses the loaded model");
    assert_eq!(calls.lock().unwrap().len(), 4);
    assert!(embedder.embed(&[]).unwrap().is_empty());
    assert_eq!(calls.lock().unwrap().len(), 4);
}

#[test]
fn local_embedder_uses_larger_batches_on_auto_device() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let fail_next = Arc::new(AtomicBool::new(false));
    let loader = {
        let calls = Arc::clone(&calls);
        let fail_next = Arc::clone(&fail_next);
        Arc::new(move |_model: &str, device: OnnxDevice| {
            assert_eq!(device, OnnxDevice::Auto);
            Ok::<Box<dyn FeatureExtractor>, EmbedError>(Box::new(FakeExtractor {
                dim: 2,
                calls: Arc::clone(&calls),
                fail_next: Arc::clone(&fail_next),
                active: None,
                max_active: None,
                delay: None,
            }))
        })
    };
    let embedder = LocalEmbedder::with_loader("gpu-model", 4, loader, auto_policy());
    let texts: Vec<String> = (1..=5).map(|value| value.to_string()).collect();
    let vectors = embedder.embed(&texts).unwrap();
    assert_eq!(vectors.len(), 5);
    let batches = calls.lock().unwrap().clone();
    assert_eq!(batches, vec![vec!["1", "2", "3", "4"], vec!["5"]]);
}

#[test]
fn embedder_inference_failure_evicts_and_sticks_to_cpu() {
    let devices = Arc::new(Mutex::new(Vec::new()));
    let calls = Arc::new(Mutex::new(Vec::new()));
    let fail_next = Arc::new(AtomicBool::new(true));
    let policy = auto_policy();
    let loader = {
        let devices = Arc::clone(&devices);
        let calls = Arc::clone(&calls);
        let fail_next = Arc::clone(&fail_next);
        Arc::new(move |_model: &str, device: OnnxDevice| {
            devices.lock().unwrap().push(device);
            Ok::<Box<dyn FeatureExtractor>, EmbedError>(Box::new(FakeExtractor {
                dim: 2,
                calls: Arc::clone(&calls),
                fail_next: Arc::clone(&fail_next),
                active: None,
                max_active: None,
                delay: None,
            }))
        })
    };
    let embedder = LocalEmbedder::with_loader("fallback-model", 4, loader, Arc::clone(&policy));
    let lane = "embedder:fallback-model";
    let err = embedder.embed(&["1".to_string()]).unwrap_err();
    assert!(matches!(err, EmbedError::Inference(_)));
    assert!(policy.is_fallen_back(lane));
    assert!(!embedder.is_loaded(), "failed inference evicts the model");

    let vectors = embedder.embed(&["2".to_string()]).unwrap();
    assert_eq!(vectors[0], vec![2.0, 4.0]);
    assert_eq!(
        *devices.lock().unwrap(),
        vec![OnnxDevice::Auto, OnnxDevice::Cpu]
    );
    assert!(embedder.is_loaded());
    assert_eq!(calls.lock().unwrap().len(), 2);
}

#[test]
fn embedder_load_failure_on_auto_retries_on_cpu() {
    let devices = Arc::new(Mutex::new(Vec::new()));
    let calls = Arc::new(Mutex::new(Vec::new()));
    let fail_next = Arc::new(AtomicBool::new(false));
    let policy = auto_policy();
    let loader = {
        let devices = Arc::clone(&devices);
        let calls = Arc::clone(&calls);
        let fail_next = Arc::clone(&fail_next);
        Arc::new(move |_model: &str, device: OnnxDevice| {
            devices.lock().unwrap().push(device);
            if device == OnnxDevice::Auto {
                return Err(EmbedError::Load("no DirectML device".to_string()));
            }
            Ok::<Box<dyn FeatureExtractor>, EmbedError>(Box::new(FakeExtractor {
                dim: 2,
                calls: Arc::clone(&calls),
                fail_next: Arc::clone(&fail_next),
                active: None,
                max_active: None,
                delay: None,
            }))
        })
    };
    let embedder = LocalEmbedder::with_loader("load-fallback", 4, loader, Arc::clone(&policy));
    let vectors = embedder.embed(&["3".to_string()]).unwrap();
    assert_eq!(vectors[0], vec![3.0, 6.0]);
    assert_eq!(
        *devices.lock().unwrap(),
        vec![OnnxDevice::Auto, OnnxDevice::Cpu]
    );
    assert!(policy.is_fallen_back("embedder:load-fallback"));
    embedder.embed(&["4".to_string()]).unwrap();
    assert_eq!(
        devices.lock().unwrap().len(),
        2,
        "sticky CPU skips Auto afterwards"
    );
}

#[test]
fn lane_serializes_concurrent_inference_across_instances() {
    let active = Arc::new(AtomicUsize::new(0));
    let max_active = Arc::new(AtomicUsize::new(0));
    let make_loader = || {
        let active = Arc::clone(&active);
        let max_active = Arc::clone(&max_active);
        Arc::new(move |_model: &str, _device: OnnxDevice| {
            Ok::<Box<dyn FeatureExtractor>, EmbedError>(Box::new(FakeExtractor {
                dim: 2,
                calls: Arc::new(Mutex::new(Vec::new())),
                fail_next: Arc::new(AtomicBool::new(false)),
                active: Some(Arc::clone(&active)),
                max_active: Some(Arc::clone(&max_active)),
                delay: Some(Duration::from_millis(30)),
            }))
        })
    };
    let first = Arc::new(LocalEmbedder::with_loader(
        "shared-model",
        4,
        make_loader(),
        cpu_policy(),
    ));
    let second = Arc::new(LocalEmbedder::with_loader(
        "shared-model",
        4,
        make_loader(),
        cpu_policy(),
    ));
    let mut handles = Vec::new();
    for embedder in [Arc::clone(&first), Arc::clone(&second)] {
        handles.push(thread::spawn(move || {
            embedder.embed(&["1".to_string()]).unwrap();
        }));
    }
    for handle in handles {
        handle.join().unwrap();
    }
    assert_eq!(max_active.load(Ordering::SeqCst), 1);
}

#[cfg(not(feature = "onnx"))]
#[test]
fn default_embedder_loader_reports_backend_unavailable_without_onnx_feature() {
    let embedder = LocalEmbedder::with_model(None);
    let err = embedder.embed(&["hello".to_string()]).unwrap_err();
    assert!(matches!(err, EmbedError::BackendUnavailable));
}
