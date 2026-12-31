//! Local model runtime: model cache and verified downloads, idle-evicting model slots,
//! ONNX device policy, embedding, reranking and Silero voice activity detection.
//!
//! The crate compiles and tests its pure logic with default features. Real ONNX inference
//! lives behind the `onnx` feature; `directml` and `cuda` opt into GPU execution providers.

pub mod cache;
pub mod device;
pub mod download;
pub mod embedder;
pub mod lane;
#[cfg(feature = "onnx")]
pub mod onnx;
pub mod reranker;
pub mod slot;
pub mod vad;
