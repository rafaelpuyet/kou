//! Shared ONNX Runtime plumbing: one process environment, session creation honoring the
//! device policy, tensor extraction and a metadata inspector for model input/output contracts.
//! Windows links DirectML automatically with the `onnx` feature; CUDA on Linux requires `cuda`.

use crate::device::OnnxDevice;
use ort::environment::Environment;
use ort::session::builder::SessionBuilder;
use ort::session::{Session, SessionOutputs};
use ort::value::DynValue;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OnnxTensorInfo {
    pub name: String,
    pub dtype: String,
    pub shape: Vec<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OnnxModelIo {
    pub inputs: Vec<OnnxTensorInfo>,
    pub outputs: Vec<OnnxTensorInfo>,
}

/// The process-wide ONNX Runtime environment. ONNX Runtime allows only one per process, so
/// creation is guarded against concurrent first loads.
pub fn environment() -> Result<&'static Environment, String> {
    static ENV: OnceLock<Environment> = OnceLock::new();
    static INIT: Mutex<()> = Mutex::new(());
    if let Some(env) = ENV.get() {
        return Ok(env);
    }
    let guard = INIT.lock().unwrap_or_else(|err| err.into_inner());
    if let Some(env) = ENV.get() {
        return Ok(env);
    }
    let env = runtime_builder()?
        .with_name("kou-local-runtime")
        .with_telemetry(false)
        .build()
        .map_err(|err| format!("cannot initialize ONNX Runtime: {err}"))?;
    let _ = ENV.set(env);
    drop(guard);
    ENV.get()
        .ok_or_else(|| "ONNX Runtime environment was not initialized".to_string())
}

#[cfg(windows)]
fn runtime_builder() -> Result<ort::environment::EnvironmentBuilder, String> {
    Ok(ort::init())
}

/// Loads `libonnxruntime` from `ORT_DYLIB_PATH`, the server's own folder or the system.
#[cfg(not(windows))]
fn runtime_builder() -> Result<ort::environment::EnvironmentBuilder, String> {
    let name = format!(
        "{}onnxruntime{}",
        std::env::consts::DLL_PREFIX,
        std::env::consts::DLL_SUFFIX
    );
    let beside_server = std::env::current_exe()
        .ok()
        .map(|exe| exe.with_file_name(&name))
        .filter(|path| path.is_file());
    let path = std::env::var_os("ORT_DYLIB_PATH")
        .filter(|path| !path.is_empty())
        .map(std::path::PathBuf::from)
        .or(beside_server)
        .unwrap_or_else(|| name.into());
    ort::init_from(&path)
        .map_err(|err| format!("cannot load ONNX Runtime from {}: {err}", path.display()))
}

/// Execution providers requested for `Auto`: DirectML on Windows (linked automatically with
/// `onnx`), CUDA on Linux when the opt-in `cuda` feature is enabled, CPU elsewhere.
pub fn preferred_execution_providers(
    device: OnnxDevice,
) -> Vec<ort::ep::ExecutionProviderDispatch> {
    if device != OnnxDevice::Auto {
        return Vec::new();
    }
    #[cfg(target_os = "windows")]
    {
        return vec![
            ort::ep::DirectML::default().build(),
            ort::ep::CPU::default().build(),
        ];
    }
    #[cfg(all(target_os = "linux", feature = "cuda"))]
    {
        return vec![
            ort::ep::CUDA::default().build(),
            ort::ep::CPU::default().build(),
        ];
    }
    #[allow(unreachable_code)]
    Vec::new()
}

/// Builds a session from a model file. With `Auto`, requested GPU providers are registered
/// ahead of CPU; a failure here is what triggers the caller's sticky CPU fallback.
pub fn build_session(path: &Path, device: OnnxDevice) -> Result<Session, String> {
    session_builder(device)?
        .commit_from_file(path)
        .map_err(|err| format!("{}: {err}", path.display()))
}

/// Builds a CPU session from a model that ships inside the binary.
pub fn build_embedded_session(model: &[u8]) -> Result<Session, String> {
    session_builder(OnnxDevice::Cpu)?
        .commit_from_memory(model)
        .map_err(|err| err.to_string())
}

fn session_builder(device: OnnxDevice) -> Result<SessionBuilder, String> {
    let env = environment()?;
    let mut builder = Session::builder(env).map_err(|err| err.to_string())?;
    let providers = preferred_execution_providers(device);
    if !providers.is_empty() {
        builder = builder
            .with_execution_providers(providers)
            .map_err(|err| format!("cannot register execution providers: {err}"))?;
    }
    Ok(builder)
}

pub fn has_input(session: &Session, name: &str) -> bool {
    session.inputs().iter().any(|input| input.name() == name)
}

pub fn has_output(session: &Session, name: &str) -> bool {
    session.outputs().iter().any(|output| output.name() == name)
}

/// Graph inputs for the KV cache (`past_key_values.<n>.key/value`). A plain forward pass
/// feeds them as empty f32 tensors. Dynamic dimensions resolve to the batch at dim 0 and to
/// a zero-length past sequence elsewhere.
pub fn empty_past_inputs(session: &Session) -> Vec<(String, Vec<i64>)> {
    session
        .inputs()
        .iter()
        .filter_map(|input| {
            let name = input.name();
            if !name.starts_with("past_key_values.") {
                return None;
            }
            let shape = input.dtype().tensor_shape()?.to_vec();
            Some((name.to_string(), shape))
        })
        .collect()
}

pub fn resolve_past_shape(shape: &[i64], batch: usize) -> Vec<usize> {
    shape
        .iter()
        .enumerate()
        .map(|(index, &dim)| {
            if dim >= 0 {
                dim as usize
            } else if index == 0 {
                batch
            } else {
                0
            }
        })
        .collect()
}

/// Borrows an f32 tensor output as flat data plus its dimensions.
pub fn output_f32<'a>(
    outputs: &'a SessionOutputs<'_>,
    name: &str,
) -> Result<(Vec<usize>, &'a [f32]), String> {
    let value: &DynValue = outputs
        .get(name)
        .ok_or_else(|| format!("model has no output named {name:?}"))?;
    let (shape, data) = value
        .try_extract_tensor::<f32>()
        .map_err(|err| format!("output {name:?} is not an f32 tensor: {err}"))?;
    let dims = shape
        .iter()
        .map(|&dim| usize::try_from(dim).unwrap_or(0))
        .collect();
    Ok((dims, data))
}

/// Reads only the graph metadata: input/output names, dtypes and shapes. Used to verify the
/// assumed contracts of downloaded models without running inference.
pub fn inspect_model(path: &Path) -> Result<OnnxModelIo, String> {
    let session = build_session(path, OnnxDevice::Cpu)?;
    let describe = |outlet: &ort::value::Outlet| OnnxTensorInfo {
        name: outlet.name().to_string(),
        dtype: format!("{}", outlet.dtype()),
        shape: outlet
            .dtype()
            .tensor_shape()
            .map(|shape| shape.iter().copied().collect())
            .unwrap_or_default(),
    };
    Ok(OnnxModelIo {
        inputs: session.inputs().iter().map(describe).collect(),
        outputs: session.outputs().iter().map(describe).collect(),
    })
}
