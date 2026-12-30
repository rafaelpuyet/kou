use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

pub const ONNX_DEVICE_ENV: &str = "KOU_ONNX_DEVICE";

/// Device preference for an in-process ONNX lane. `Auto` asks the session builder for the
/// platform accelerator (DirectML on Windows, CUDA on Linux x64 with an NVIDIA device).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OnnxDevice {
    Auto,
    Cpu,
}

/// Pure device policy: `KOU_ONNX_DEVICE=cpu` forces CPU; otherwise Windows prefers DirectML,
/// Linux x64 with `/dev/nvidia0` prefers CUDA, and every other platform uses CPU.
pub fn preferred_onnx_device(
    env_value: Option<&str>,
    os: &str,
    arch: &str,
    has_nvidia_device: bool,
) -> OnnxDevice {
    let forced_cpu = env_value
        .map(|value| value.trim().eq_ignore_ascii_case("cpu"))
        .unwrap_or(false);
    if forced_cpu {
        return OnnxDevice::Cpu;
    }
    if os == "windows" {
        return OnnxDevice::Auto;
    }
    if os == "linux" && matches!(arch, "x86_64" | "x64") && has_nvidia_device {
        return OnnxDevice::Auto;
    }
    OnnxDevice::Cpu
}

pub struct DevicePolicy {
    env_value: Option<String>,
    os: String,
    arch: String,
    has_nvidia_device: bool,
    cpu_fallbacks: Mutex<HashSet<String>>,
}

impl DevicePolicy {
    /// Policy for this process, reading the environment once.
    pub fn from_env() -> Self {
        let env_value = std::env::var(ONNX_DEVICE_ENV).ok();
        Self::with_probe(
            env_value.as_deref(),
            std::env::consts::OS,
            std::env::consts::ARCH,
            Path::new("/dev/nvidia0").exists(),
        )
    }

    /// Policy with an explicit probe, so platform rules and sticky fallback can be tested
    /// without the matching hardware or execution provider.
    pub fn with_probe(
        env_value: Option<&str>,
        os: impl Into<String>,
        arch: impl Into<String>,
        has_nvidia_device: bool,
    ) -> Self {
        Self {
            env_value: env_value.map(str::to_string),
            os: os.into(),
            arch: arch.into(),
            has_nvidia_device,
            cpu_fallbacks: Mutex::new(HashSet::new()),
        }
    }

    pub fn device_for(&self, lane: &str) -> OnnxDevice {
        let fallbacks = self.cpu_fallbacks.lock().unwrap_or_else(|e| e.into_inner());
        if fallbacks.contains(lane) {
            return OnnxDevice::Cpu;
        }
        drop(fallbacks);
        preferred_onnx_device(
            self.env_value.as_deref(),
            &self.os,
            &self.arch,
            self.has_nvidia_device,
        )
    }

    /// Keeps later loads of this lane on CPU after a GPU load or inference failure.
    pub fn fall_back_to_cpu(&self, lane: &str) {
        self.cpu_fallbacks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(lane.to_string());
    }

    pub fn is_fallen_back(&self, lane: &str) -> bool {
        self.cpu_fallbacks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(lane)
    }
}

static GLOBAL_POLICY: OnceLock<Arc<DevicePolicy>> = OnceLock::new();

pub fn global_device_policy() -> Arc<DevicePolicy> {
    Arc::clone(GLOBAL_POLICY.get_or_init(|| Arc::new(DevicePolicy::from_env())))
}
