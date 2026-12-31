# kou-local-runtime

Local ONNX model runtime: verified model cache and downloads, idle-evicting model slots,
device policy, embeddings, reranking and Silero voice activity detection.

The crate is a member of the workspace. Default features compile the pure logic and a loader
stub that returns `BackendUnavailable`; real ONNX inference is behind the `onnx` feature.

Enable `onnx` in the consumer's `Cargo.toml`:

| Feature | Effect |
| :--- | :--- |
| `onnx` | Adds `ort` (ONNX Runtime) and `tokenizers`. On Windows it links DirectML automatically. |
| `cuda` | Enables the CUDA execution provider for Linux builds (requires the CUDA toolkit). |

```rust
use kou_local_runtime::cache::configure_model_cache;
use kou_local_runtime::embedder::{Embedder, LocalEmbedder};
use kou_local_runtime::reranker::{Reranker, LocalReranker};

configure_model_cache(std::path::Path::new("data"));
let embedder = LocalEmbedder::new();
let vectors = embedder.embed(&["hello".to_string()])?;
let reranker = LocalReranker::new();
let ranked = reranker.rerank("query", &["document".to_string()], Some(5))?;
```

## Cache and downloads

- Layout: `<dataDir>/models/<repo>/<file>` for revision `main`. A pinned revision uses
  `<dataDir>/models/<repo>@<revision>/<file>`, so it never shares files with `main`.
- Default repositories: `onnx-community/Qwen3-Embedding-0.6B-ONNX` and
  `onnx-community/Qwen3-Reranker-0.6B-ONNX`, dtype `q8` → `onnx/model_quantized.onnx`.
  Files per model: `config.json`, `tokenizer.json`, `tokenizer_config.json`, weights.
  Custom (non-default) repositories assume single-file `onnx/model.onnx` weights.
- Downloads resolve expected size/SHA-256 from the Hugging Face metadata API
  (`/api/models/<repo>/revision/<revision>?blobs=true`) and fetch files from
  `https://huggingface.co/<repo>/resolve/<revision>/<file>`. Weights require LFS metadata;
  any transport can be injected through the `ModelTransport` trait for offline tests.
- Each file streams into `<file>.part`, is verified (size when declared, SHA-256 when
  declared, required for `.onnx`), then renamed atomically onto the final path. Failures
  remove the partial file.
- Cached files are checked structurally before loading: `.onnx` files must parse as a
  complete top-level ONNX protobuf (every field header and payload ends at EOF), `.json`
  must parse, and leftover `.part` files are incomplete. Any broken file purges the whole
  model directory; a valid cache loads without network access.

## Local runtime provisioning

- Layout: `<dataDir>/runtime/<version>/` holds the installed runtime tree with the required
  package files under `node_modules`; `<dataDir>/runtime/current.json` points to the active
  directory with `dir`, `sha256` and `productVersion`. Pointer directories must resolve inside
  the runtime root and be complete; pointer writes use a sibling temp file, fsync and atomic
  rename, retrying transient Windows locks.
- Release feeds are parsed strictly (`localRuntime` asset: file, sha256, size) and verified
  with Ed25519 over the published JSON without its `signature` field, preserving field order.
  Asset URLs follow the feed layout (`/latest/download/` maps to
  `/download/v<version>/<file>`; other feeds resolve relative to the manifest). The asset
  streams to a temporary `.part` with progress and cancellation, is checked against declared
  length, size and SHA-256, extracted safely (`.zip` or tar.gz; absolute paths, `..` components,
  links and symlinks are rejected) and swapped in only once complete. Temporary files and stale
  `.tmp-*`/`.backup-*` paths are cleaned.
- Updates commit the new directory and pointer atomically, then remove previous 64-hex version
  directories. If verification, extraction, swap or pointer write fails, the previous pointer
  and runtime stay active and partial trees are removed. Without a usable feed or runtime asset
  a valid previous pointer is reused; a valid installed version or matching pointer needs no
  network.
- A package manifest lists `dir`, `resolved` (HTTPS only) and `integrity` (sha512 base64)
  entries. Its canonical compact JSON hashes to the version directory; each archive is fetched
  with the same progress/cancellation path, checked by integrity, extracted, and assembled
  under `stage/node_modules/<dir>`. Manifest shape and relative `dir` paths are validated.
- Automatic downloads use the ordered queue (`Tts`, `Stt`, `Embedder`, `Reranker`), one at a
  time, most useful first. A job silent for 10 minutes releases the slot for the next one; the
  `Alive` handle refreshes that timeout. Model file downloads support chunk progress and
  cancellation with `.part` + atomic rename; `ModelNotice` aggregates per-file events into a
  0..1 fraction and emits the one-time weights notice.
- `RuntimeTransport` is the network seam; `HttpRuntimeTransport` uses blocking HTTPS and
  system proxy settings. Tests inject an in-memory transport and never touch the network.

## Model slots and devices

- `ModelSlot<T>` keeps one loaded value with a 60 s idle TTL, resets the timer on each
  `get`, `hold()`/`release()` keeps a value loaded across usage, and `evict()` drops it now
  or as soon as the last holder releases. A failed load is not cached. Access is
  thread-safe (`Arc` + `Mutex` + `Condvar` reaper thread); `lane::lock_lane` serializes
  inference per model lane.
- `KOU_ONNX_DEVICE=cpu` forces CPU (case-insensitive, trimmed). Otherwise Windows prefers
  DirectML, Linux x64 with `/dev/nvidia0` prefers CUDA, and other platforms use CPU. A
  failed auto-device load or inference marks the lane as sticky CPU: later calls skip the
  accelerator and the slot is evicted after inference failures.

## Embeddings and reranking

- Embeddings: tokenizer padding (batch longest) and truncation (model
  `max_position_embeddings`, default 32768), mean pooling over non-zero `attention_mask`
  positions, L2 normalization per row, default width 1024. Batches default to 4; CPU lanes
  cap batches at 2. Graph inputs: `input_ids` i64, `attention_mask` i64 and `position_ids`
  i64 when declared, zero `token_type_ids` when declared, and empty f32
  `past_key_values.<n>.key/value` tensors (`[batch, kv_heads, 0, head_dim]`) when the export
  keeps a KV cache in its graph.
- Reranker: chat prompt with instruction, blank-line separators, `<Query>`, `<Document>`
  and the empty think block documented by the export, tokenizer truncation at 512 tokens,
  one document per forward pass, `sigmoid(yes - no)` from the last-position logits, stable
  descending order and optional `topN`. Graph inputs: `input_ids`, `attention_mask`,
  `position_ids` and empty `past_key_values` tensors when declared; output `logits`
  `[1, seq, vocab]` f32.
- `onnx::inspect_model(path)` prints input/output names, dtypes and shapes for a model file.

## VAD

- Call format: 16 kHz mono 16-bit PCM, 512-sample (32 ms) frames; pure state machine with
  speech threshold 0.65, negative threshold 0.45, 25 redemption frames, 20 pre-speech pad
  frames, 3 minimum speech frames and a 30 s utterance cut. `VadDetector` works from
  synthetic probabilities and `SpeechModel` is the model seam.
- `vad::onnx::SileroVad` runs Silero VAD from `input` `[1, 512]` f32 and scalar `sr` int64
  16000, detecting the graph contract: legacy `h`/`c` `[2, 1, 64]` f32 → `output`, `hn`,
  `cn`, or current `state` `[2, 1, 128]` f32 → `output`, `stateN`, where each frame is fed
  with the last 64 samples of the previous frame as context. The caller supplies the model
  path; the crate does not bundle it. `vad::audio` ports PCM conversions, WAV framing and
  clip buffering.

## Verified vs assumed

Verified on 2026-12-29 with real downloads into a temporary data directory outside the
repository (weights removed after the checks):

- Real HTTPS transport and cache path (`configure_model_cache`, `HttpTransport`,
  `ensure_model_cached`, `LocalEmbedder::embed`, `LocalReranker::rerank`) downloaded both
  default repositories. Sizes and SHA-256 matched the API metadata: embedding weights
  613,527,631 bytes
  (`sha256 87cd124e0ef1fd1f223ebc283efccbaeac386d0b08344701c46975d0657b591f`), reranker
  weights 1,219,344,796 bytes
  (`sha256 c9428382bb48bb31e01a6034647c86d6270761781735cafbf6d5cb4a396d0450`).
  `config.json` reports `hidden_size` 1024 and `vocab_size` 151669 for both;
  `max_position_embeddings` is 32768 (embedding) and 40960 (reranker).
- Embedder graph (CPU): inputs `input_ids` i64 `[batch, seq]`, `attention_mask` i64,
  `position_ids` i64 and 56 `past_key_values.<n>.key/value` f32 `[batch, 8, past, 128]`;
  outputs `last_hidden_state` f32 `[batch, seq, 1024]` plus 56 `present.*` outputs. Empty
  KV history and `position_ids` are required by the graph. Four sample texts returned
  1024-wide finite unit vectors (L2 norm 1.000000): cosine 0.7565 between two similar
  sentences and 0.3671 against an unrelated physics sentence. Repeating the same input is
  bit-identical; a single-text pass and a padded batch pass agree to cosine 0.988 because
  quantized kernels depend on the matrix shape.
- Reranker graph (CPU): inputs `input_ids`, `attention_mask`, `position_ids` i64 and 56
  `past_key_values.*` f32; outputs `logits` f32 `[1, seq, 151669]` plus 56 `present.*`
  outputs. For "What is the capital of France?" over four documents the scores were 0.893
  (Paris), 0.006 (France), 0.0004 (Berlin) and 0.000025 (bananas), bit-identical on repeat.
  The prompt without the empty think block scored the relevant document 0.001, so the
  prompt follows the export's documented format.
- Auto device on this Windows x64 machine ran both models through DirectML: embedder cosine
  0.7808 for the similar pair and 0.3496 for the unrelated one; reranker scores 0.980,
  0.024, 0.0008 and 0.000018, with warm inference around 0.17 s per document.
- Both `tokenizer.json` files load with `tokenizers` 0.23.2 offline; `token_to_id("yes")`
  is 9693 and `token_to_id("no")` is 2152, `<|endoftext|>` is 151643, embedding batch
  padding produces `attention_mask` zeros, and an 84-token sample rerank prompt and
  512-token truncation behave as expected.
- Silero VAD with real files: legacy v4.0 (`input` `[batch, seq]`, scalar `sr` i64, `h`/`c`
  `[2, batch, 64]` → `output` `[batch, 1]`, `hn`, `cn`) scored 0.03–0.04 on silent frames
  and up to 0.57 on a synthetic voiced signal; current v5 (`state` `[2, batch, 128]` →
  `output`, `stateN`, 64 samples of previous-frame context) scored 0.01–0.03 on silence
  and up to 0.96 on the same signal, restoring zero state on `reset`.
- `onnx` and DirectML features compile, link and run the ONNX Runtime environment on
  Windows x64; all unit/integration tests and clippy with `-D warnings` pass with and
  without `onnx`.
- The pure cache, download, slot, device, pooling, reranker, VAD and audio logic is covered
  by tests.
- Runtime provisioning is covered offline: pointer/layout detection, signed feed manifests,
  size/hash/content-length rejection, cancellation `.part` cleanup, safe tar.gz/zip extraction
  rejecting traversal and absolute paths, package manifest integrity/canonical hash/offline
  reuse, update cleanup and rollback, ordered queue with stall/alive, model download progress
  and cancellation, cache purge and 60 s slot TTL.

Assumed:

- External-data ONNX models (`*.onnx_data`) are not supported; the default quantized files
  are single-file.
- The CUDA provider path on Linux was not executed (no NVIDIA/CUDA toolchain here). DirectML
  was exercised on this Windows machine; sticky CPU fallback is tested with fake loaders.
- Embedding and reranker quality was checked on a few sample pairs, not benchmarked against
  reference vectors from another runtime. VAD was exercised with silent and synthetic voiced
  frames, not recorded speech.
- Real HTTPS feed/asset requests for the runtime installer, proxy environment handling and
  TLS were not exercised against the network; model HTTPS downloads were (above). The
  transport seam is tested with a fake transport and the real transport delegates to the
  blocking HTTPS client with system proxies enabled by default.
- Ed25519 verification was tested with a synthetic key pair. Archive extraction was tested
  with synthetic tar.gz and zip files; link/symlink rejection is implemented but not covered
  by a dedicated test. The real release runtime archive was not downloaded.
- Resumption is file/version-level: verified files, installed runtime directories and matching
  pointers are reused, and stale temporaries are removed; HTTP range requests are not used.
- Dynamic loading of a package entry point is not ported; the installer provisions files and
  the crate loads models through its own ONNX backend.
- The pointer's default `productVersion` is this crate's package version (`0.1.0`); callers
  tracking the product version pass `product_version` in `LocalRuntimeOptions`.
- `default_runtime_manifest_path` assumes `runtime-packages.json` sits next to the current
  executable. The platform gate accepts Windows x64 (`win32`/`windows`, `x64`/`x86_64`).

## Tests

```powershell
cargo test -p kou-local-runtime
cargo test -p kou-local-runtime --features onnx
cargo clippy -p kou-local-runtime --all-targets -- -D warnings
cargo clippy -p kou-local-runtime --features onnx --all-targets -- -D warnings
```
