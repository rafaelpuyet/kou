use kou_local_runtime::device::{
    DevicePolicy, OnnxDevice, global_device_policy, preferred_onnx_device,
};
use kou_local_runtime::lane::lock_lane;
use kou_local_runtime::slot::{DEFAULT_TTL, ModelSlot};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::{Duration, Instant};

fn wait_until(mut predicate: impl FnMut() -> bool, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if predicate() {
            return true;
        }
        thread::sleep(Duration::from_millis(5));
    }
    predicate()
}

#[test]
fn device_policy_prefers_platform_accelerator_and_honors_env() {
    assert_eq!(
        preferred_onnx_device(None, "windows", "x86_64", false),
        OnnxDevice::Auto
    );
    assert_eq!(
        preferred_onnx_device(Some("cpu"), "windows", "x86_64", false),
        OnnxDevice::Cpu
    );
    assert_eq!(
        preferred_onnx_device(Some(" CPU "), "windows", "x86_64", false),
        OnnxDevice::Cpu
    );
    assert_eq!(
        preferred_onnx_device(None, "linux", "x86_64", true),
        OnnxDevice::Auto
    );
    assert_eq!(
        preferred_onnx_device(None, "linux", "x86_64", false),
        OnnxDevice::Cpu
    );
    assert_eq!(
        preferred_onnx_device(None, "linux", "aarch64", true),
        OnnxDevice::Cpu
    );
    assert_eq!(
        preferred_onnx_device(None, "macos", "aarch64", true),
        OnnxDevice::Cpu
    );
    assert_eq!(
        preferred_onnx_device(None, "linux", "x64", true),
        OnnxDevice::Auto
    );
}

#[test]
fn device_fallback_is_sticky_per_lane() {
    let policy = DevicePolicy::with_probe(None, "windows", "x86_64", false);
    let lane = "embedder:onnx-community/Qwen3-Embedding-0.6B-ONNX";
    assert_eq!(policy.device_for(lane), OnnxDevice::Auto);
    assert!(!policy.is_fallen_back(lane));
    policy.fall_back_to_cpu(lane);
    assert!(policy.is_fallen_back(lane));
    assert_eq!(policy.device_for(lane), OnnxDevice::Cpu);
    assert_eq!(
        policy.device_for("reranker:onnx-community/Qwen3-Reranker-0.6B-ONNX"),
        OnnxDevice::Auto,
        "fallback is scoped to the lane that failed"
    );
    assert!(Arc::ptr_eq(
        &global_device_policy(),
        &global_device_policy()
    ));
    assert_eq!(DEFAULT_TTL, Duration::from_secs(60));
}

struct DropFlag(Arc<AtomicUsize>);

impl Drop for DropFlag {
    fn drop(&mut self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

#[test]
fn slot_loads_once_and_failed_loads_are_not_cached() {
    let slot = ModelSlot::<u32>::new("test");
    let loads = AtomicUsize::new(0);
    let first = slot
        .get(|| {
            loads.fetch_add(1, Ordering::SeqCst);
            Ok::<_, &'static str>(7)
        })
        .unwrap();
    let second = slot
        .get(|| {
            loads.fetch_add(1, Ordering::SeqCst);
            Ok::<_, &'static str>(9)
        })
        .unwrap();
    assert_eq!(*first, 7);
    assert!(Arc::ptr_eq(&first, &second));
    assert_eq!(loads.load(Ordering::SeqCst), 1);
    assert!(slot.loaded());

    let failing = ModelSlot::<u32>::new("failing");
    let error = failing.get(|| Err::<u32, _>("boom")).unwrap_err();
    assert_eq!(error, "boom");
    assert!(!failing.loaded());
    let value = failing.get(|| Ok::<u32, &'static str>(11)).unwrap();
    assert_eq!(*value, 11);
    assert!(failing.loaded());
}

#[test]
fn slot_evicts_after_idle_ttl_and_reloads_on_demand() {
    let drops = Arc::new(AtomicUsize::new(0));
    let slot = ModelSlot::with_ttl("ttl", Duration::from_millis(40));
    let loads = AtomicUsize::new(0);
    let load = |drops: &Arc<AtomicUsize>, loads: &AtomicUsize| {
        loads.fetch_add(1, Ordering::SeqCst);
        Ok::<DropFlag, &'static str>(DropFlag(Arc::clone(drops)))
    };
    let value = slot.get(|| load(&drops, &loads)).unwrap();
    assert!(slot.loaded());
    let kept_alive_by_caller = Arc::clone(&value);
    drop(value);
    assert!(wait_until(|| !slot.loaded(), Duration::from_secs(2)));
    assert_eq!(loads.load(Ordering::SeqCst), 1);
    assert_eq!(drops.load(Ordering::SeqCst), 0, "caller still owns an Arc");
    drop(kept_alive_by_caller);
    assert_eq!(
        drops.load(Ordering::SeqCst),
        1,
        "eviction releases native memory"
    );

    let value = slot.get(|| load(&drops, &loads)).unwrap();
    assert_eq!(loads.load(Ordering::SeqCst), 2);
    drop(value);
    assert!(wait_until(|| !slot.loaded(), Duration::from_secs(2)));
    assert_eq!(drops.load(Ordering::SeqCst), 2);
}

#[test]
fn slot_hold_blocks_eviction_until_release() {
    let drops = Arc::new(AtomicUsize::new(0));
    let slot = ModelSlot::with_ttl("hold", Duration::from_millis(30));
    let loads = AtomicUsize::new(0);
    let load = || {
        loads.fetch_add(1, Ordering::SeqCst);
        Ok::<DropFlag, &'static str>(DropFlag(Arc::clone(&drops)))
    };
    let guard = slot.hold();
    let value = slot.get(load).unwrap();
    drop(value);
    thread::sleep(Duration::from_millis(90));
    assert!(slot.loaded(), "held slot is never evicted by TTL");
    slot.evict();
    assert!(slot.loaded(), "eviction waits for in-flight holders");
    guard.release();
    assert!(!slot.loaded(), "release completes the pending eviction");
    assert_eq!(drops.load(Ordering::SeqCst), 1);

    let value = slot.get(load).unwrap();
    drop(value);
    let guard = slot.hold();
    let guard2 = slot.hold();
    slot.evict();
    drop(guard);
    assert!(slot.loaded(), "one holder remains");
    drop(guard2);
    assert!(!slot.loaded());
    assert_eq!(loads.load(Ordering::SeqCst), 2);

    let value = slot.get(load).unwrap();
    drop(value);
    slot.evict();
    assert!(!slot.loaded());
    assert_eq!(drops.load(Ordering::SeqCst), 3);
}

#[test]
fn slot_with_zero_ttl_keeps_value_until_explicit_evict() {
    let slot = ModelSlot::with_ttl("no-ttl", Duration::ZERO);
    let value = slot.get(|| Ok::<u32, &'static str>(1)).unwrap();
    drop(value);
    thread::sleep(Duration::from_millis(40));
    assert!(slot.loaded());
    slot.evict();
    assert!(!slot.loaded());
}

#[test]
fn slot_loads_once_under_concurrent_access() {
    let slot = Arc::new(ModelSlot::<u32>::new("concurrent"));
    let loads = Arc::new(AtomicUsize::new(0));
    let barrier = Arc::new(Barrier::new(4));
    let mut handles = Vec::new();
    for _ in 0..4 {
        let slot = Arc::clone(&slot);
        let loads = Arc::clone(&loads);
        let barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            barrier.wait();
            let value = slot
                .get(|| {
                    loads.fetch_add(1, Ordering::SeqCst);
                    thread::sleep(Duration::from_millis(20));
                    Ok::<u32, &'static str>(42)
                })
                .unwrap();
            *value
        }));
    }
    for handle in handles {
        assert_eq!(handle.join().unwrap(), 42);
    }
    assert_eq!(loads.load(Ordering::SeqCst), 1);
}

#[test]
fn lane_lock_serializes_inference_per_lane() {
    let first = lock_lane("test:lane");
    let other = lock_lane("test:other");
    drop(other);

    let (acquired_tx, acquired_rx) = std::sync::mpsc::channel();
    let handle = thread::spawn(move || {
        let _guard = lock_lane("test:lane");
        let _ = acquired_tx.send(());
    });
    assert!(
        acquired_rx.recv_timeout(Duration::from_millis(40)).is_err(),
        "same lane waits for the current inference"
    );
    drop(first);
    acquired_rx.recv_timeout(Duration::from_secs(1)).unwrap();
    handle.join().unwrap();
}
