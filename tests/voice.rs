// Voice flows: audio decoding/chunking, verified downloads, Cohere sidecar, Phonon and settings.
#[rustfmt::skip]
mod voice {
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use kou::config::{Voice, VoiceFormat, parse_tolerant};
use kou::voice::asr_local::resolve_local_stt_model;
use kou::voice::audio::{AudioContainer, decode_audio, detect_container, encode_wav16};
use kou::voice::audio_chunks::{ChunkLimits, MAX_AUDIO_CHUNK_BYTES, split_audio_for_transcription};
use kou::voice::cohere_release::{COHERE_BIG_MODEL, COHERE_NANO_MODEL, CohereServerArgs, RuntimeVariant, cohere_server_args, current_arch, current_platform, model_spec, runtime_release};
use kou::voice::cohere_runtime::{existing_binary, is_cohere_cached, model_dir};
use kou::voice::cohere_server::{CohereServer, CohereServerConfig, CohereServerDeps, HealthProbe, PrepareFn, SidecarProcess, SidecarSpawner};
use kou::voice::cohere_transcribe::{BoxFuture, CohereRequestOpts, HttpPost, HttpReply, HttpTransport, transcribe_cohere_samples};
use kou::voice::download::{DownloadRequest, download_verified, hex_sha256};
use kou::voice::phonon_release::{PHONON_RELEASE, phonon_choice, phonon_model_spec, phonon_runtime_release, phonon_voice_names, phonon_voice_spec};
use kou::voice::phonon_runtime::{PhononTarget, binary_path, model_dir as phonon_model_dir, phonon_args, phonon_assets_cached, phonon_duration_delta, run_phonon_binary, voice_file_path};
use kou::voice::settings::{DEFAULT_SPEECH_LANGUAGE, OpenAiVoiceSettings, normalize_openai_base_url, openai_endpoint, speech_format, validate_voice};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
fn pcm16_wav(rate: u32, channels: u16, samples: &[i16]) -> Vec<u8> {
    let (block, data) = (channels * 2, samples.len() * 2);
    let mut out = Vec::with_capacity(44 + data);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((36 + data) as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&[16, 0, 0, 0, 1, 0]);
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * block as u32).to_le_bytes());
    out.extend_from_slice(&block.to_le_bytes());
    out.extend_from_slice(&[16, 0, b'd', b'a', b't', b'a']);
    out.extend_from_slice(&(data as u32).to_le_bytes());
    for sample in samples { out.extend_from_slice(&sample.to_le_bytes()); }
    out
}
fn wav_frames(bytes: &[u8]) -> usize {
    u32::from_le_bytes(bytes[40..44].try_into().unwrap()) as usize / (u16::from_le_bytes([bytes[22], bytes[23]]) as usize * 2)
}

fn argument_after<'a>(args: &'a [String], flag: &str) -> &'a str {
    args[args.iter().position(|arg| arg == flag).unwrap() + 1].as_str()
}

#[test]
fn wav_is_decoded_to_mono_16khz_with_linear_resampling() {
    let stereo: Vec<i16> = (0..800).flat_map(|_| [1000i16, 3000]).collect();
    assert_eq!(detect_container(&pcm16_wav(8_000, 1, &[0])), Some(AudioContainer::Wav));
    let samples = decode_audio(&pcm16_wav(8_000, 2, &stereo)).unwrap();
    assert_eq!(samples.len(), 1600);
    assert!(samples.iter().all(|s| (s - 2000.0 / 32_768.0).abs() < 1e-6));
    let roundtrip = decode_audio(&encode_wav16(&[0.5, -0.5], 16_000)).unwrap();
    assert!((roundtrip[0] - 0.5).abs() < 1e-4 && (roundtrip[1] + 0.5).abs() < 1e-4);
}

#[test]
fn corrupt_containers_are_refused_with_a_clear_message() {
    let cases: [(&[u8], &str); 4] = [
        (b"OggS\0\0\0\0\0\0\0\0", "Ogg/Opus audio"),
        (b"ID3\x04\0\0\0\0\0\0", "MP3 audio"),
        (b"\0\0\0\x18ftypM4A ", "M4A/MP4 (AAC) audio"),
        (&[0xff, 0xf1, 0, 0, 0, 0], "AAC (ADTS) audio"),
    ];
    for (bytes, label) in cases {
        let error = decode_audio(bytes).unwrap_err();
        assert!(error.contains("could not decode") && error.contains(label), "{error}");
    }
    assert!(decode_audio(b"junkjunk").unwrap_err().contains("unrecognised container"));
}

#[test]
fn long_pcm_wav_is_split_in_the_quietest_pause() {
    let samples: Vec<i16> = (0..32_000).map(|i| match i {
        12_000..16_000 | 24_000..28_800 => 0,
        _ if i % 2 == 0 => 10_000,
        _ => -10_000,
    }).collect();
    let wav = pcm16_wav(8_000, 1, &samples);
    let limits = ChunkLimits { max_seconds: Some(2.0), max_bytes: None };
    let chunks = split_audio_for_transcription(&wav, "meeting.ogg", &limits, None);
    let lengths: Vec<usize> = chunks.iter().map(|c| wav_frames(&c.bytes)).collect();
    assert_eq!(lengths, vec![12_800, 12_800, 6_400]);
    assert!(chunks.iter().all(|c| c.filename == "meeting.ogg" && &c.bytes[0..4] == b"RIFF"));
    assert_eq!(&chunks[0].bytes[chunks[0].bytes.len() - 2..], &[0, 0]);
    assert_eq!(&chunks[1].bytes[chunks[1].bytes.len() - 2..], &[0, 0]);
    assert_eq!(&chunks[2].bytes[44..46], &[0, 0]);
}

async fn serve_once(body: Vec<u8>, status: u16) -> String {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut buffer = [0u8; 4096];
        let _ = stream.read(&mut buffer).await;
        let head = format!("HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
        stream.write_all(head.as_bytes()).await.unwrap();
        stream.write_all(&body).await.unwrap();
        let _ = stream.shutdown().await;
    });
    format!("http://{addr}/file")
}

async fn download(url: &str, dest: &Path, bytes: u64, sha: Option<&str>) -> Result<(), String> {
    download_verified(&reqwest::Client::new(), DownloadRequest {
        url, dest, expected_bytes: bytes, expected_sha256: sha, timeout: None, label: "test", on_progress: None,
    }).await
}

#[tokio::test]
async fn downloads_are_verified_and_removed_on_mismatch() {
    let dir = TempDir::new().unwrap();
    let payload = b"verified audio payload".to_vec();
    let digest = hex_sha256(&payload);
    let dest = dir.path().join("models").join("file.bin");
    let url = serve_once(payload.clone(), 200).await;
    download(&url, &dest, payload.len() as u64, Some(&digest)).await.unwrap();
    assert_eq!(fs::read(&dest).unwrap(), payload);
    assert!(!dir.path().join("models").join("file.bin.part").exists());
    let bad_hash = dir.path().join("bad-hash.bin");
    let url = serve_once(payload.clone(), 200).await;
    let error = download(&url, &bad_hash, payload.len() as u64, Some(&"0".repeat(64))).await.unwrap_err();
    assert!(error.contains("checksum mismatch") && !bad_hash.exists());
    assert!(!dir.path().join("bad-hash.bin.part").exists());
    let bad_size = dir.path().join("bad-size.bin");
    let url = serve_once(payload.clone(), 200).await;
    let error = download(&url, &bad_size, 5, None).await.unwrap_err();
    assert!(error.contains(&format!("got {} bytes, expected 5", payload.len())) && !bad_size.exists());
    let missing = dir.path().join("missing.bin");
    let url = serve_once(payload.clone(), 404).await;
    assert!(download(&url, &missing, payload.len() as u64, None).await.unwrap_err().contains("HTTP 404"));
}

#[test]
fn cache_layout_matches_the_baseline_directories() {
    let dir = TempDir::new().unwrap();
    let data = dir.path();
    let nano = model_spec(COHERE_NANO_MODEL).unwrap();
    assert_eq!((nano.size_mb, model_spec(COHERE_BIG_MODEL).unwrap().size_mb), (500, 2200));
    assert_eq!(model_dir(data, COHERE_NANO_MODEL), data.join("models").join(COHERE_NANO_MODEL));
    let release = runtime_release("win32", RuntimeVariant::Cpu, "arm64").unwrap();
    assert_eq!((release.dir, release.binary), ("llama-b13385", "llama-server.exe"));
    assert_eq!(runtime_release("win32", RuntimeVariant::Vulkan, "x64").unwrap().dir, "llama-b13385-vulkan");
    assert!(runtime_release("linux-x64", RuntimeVariant::Vulkan, "x64").is_err());
    let binary = model_dir(data, COHERE_NANO_MODEL).join(release.dir).join(release.binary);
    fs::create_dir_all(binary.parent().unwrap()).unwrap();
    fs::write(&binary, b"fake").unwrap();
    assert_eq!(existing_binary(data, &release).unwrap(), binary);
    assert!(!is_cohere_cached(data, COHERE_NANO_MODEL));
    let args = cohere_server_args(&CohereServerArgs { decoder_path: "d".into(), mmproj_path: "m".into(), port: 9, threads: 2, variant: RuntimeVariant::Vulkan });
    assert_eq!((argument_after(&args, "-ngl"), argument_after(&args, "-t")), ("99", "2"));
    assert_eq!((PHONON_RELEASE, phonon_runtime_release("win32", "x64").is_some()), ("0.9.0", true));
    assert_eq!(phonon_model_dir(data, "es").unwrap(), data.join("voice/phonon/models/phonon-40m-es"));
    assert!(binary_path(data, "win32", "x64").unwrap().ends_with("ptts-0.9.0-x86_64-pc-windows-msvc/ptts.exe"));
    assert!(voice_file_path(data, "es", "Lucía-Sol").unwrap().ends_with("voices/es/3p0eIGbkmny71GlA.safetensors"));
    let target = PhononTarget { language: "es".into(), voice: "Noa".into() };
    assert!(!phonon_assets_cached(data, &target));
}

struct FakeTransport { requests: Mutex<Vec<HttpPost>>, status: u16, body: String }
impl HttpTransport for FakeTransport {
    fn post<'a>(&'a self, request: HttpPost) -> BoxFuture<'a, Result<HttpReply, String>> {
        self.requests.lock().unwrap().push(request);
        let reply = HttpReply { status: self.status, body: self.body.clone() };
        Box::pin(async move { Ok(reply) })
    }
}
fn multipart_text(post: &HttpPost) -> String { String::from_utf8_lossy(&post.body).into_owned() }
fn taken_requests(transport: &FakeTransport) -> Vec<HttpPost> { transport.requests.lock().unwrap().clone() }

#[tokio::test]
async fn cohere_transcription_splits_35s_chunks_and_sends_multipart_fields() {
    let transport = FakeTransport { requests: Mutex::new(Vec::new()), status: 200, body: r#"{"text":" hola "}"#.into() };
    let opts = CohereRequestOpts { base_url: "http://127.0.0.1:9/", model: "cohere-transcribe-2.0-nano", transport: &transport };
    assert_eq!(transcribe_cohere_samples(&vec![0.0f32; 40 * 16_000], Some(" es "), &opts).await.unwrap(), "hola hola");
    let requests = taken_requests(&transport);
    assert_eq!(requests.len(), 2);
    let fields = [
        r#"name="file"; filename="audio.wav""#, "Content-Type: audio/wav",
        "name=\"model\"\r\n\r\ncohere-transcribe-2.0-nano", "name=\"response_format\"\r\n\r\njson",
        "name=\"temperature\"\r\n\r\n0", "name=\"language\"\r\n\r\nes",
    ];
    for request in &requests {
        assert_eq!(request.url, "http://127.0.0.1:9/v1/audio/transcriptions");
        assert!(request.content_type.starts_with("multipart/form-data; boundary="));
        let body = multipart_text(request);
        assert!(fields.iter().all(|field| body.contains(field)), "{body}");
        let start = request.body.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
        let size = u32::from_le_bytes(request.body[start + 40..start + 44].try_into().unwrap()) as usize + 44;
        assert!(size <= 44 + 35 * 16_000 * 2);
    }
    let no_language = FakeTransport { requests: Mutex::new(Vec::new()), status: 200, body: r#"{"text":"ok"}"#.into() };
    let opts = CohereRequestOpts { base_url: "http://127.0.0.1:9", model: "m", transport: &no_language };
    assert_eq!(transcribe_cohere_samples(&[0.0; 16], None, &opts).await.unwrap(), "ok");
    assert!(!multipart_text(&taken_requests(&no_language)[0]).contains("name=\"language\""));
    let failing = FakeTransport { requests: Mutex::new(Vec::new()), status: 500, body: "boom".into() };
    let opts = CohereRequestOpts { base_url: "http://127.0.0.1:9", model: "m", transport: &failing };
    assert_eq!(transcribe_cohere_samples(&[0.0; 16], None, &opts).await.unwrap_err(), "Local Cohere STT HTTP 500: boom");
}

struct FakeProcess { running: Arc<AtomicBool>, kills: Arc<AtomicUsize>, exit_code: Option<i32>, stderr: String }
impl SidecarProcess for FakeProcess {
    fn is_running(&self) -> bool { self.running.load(Ordering::SeqCst) }
    fn exit_code(&self) -> Option<i32> { (!self.running.load(Ordering::SeqCst)).then(|| self.exit_code.unwrap_or(-1)) }
    fn stderr_tail(&self) -> String { self.stderr.clone() }
    fn kill(&self) {
        if self.running.swap(false, Ordering::SeqCst) { self.kills.fetch_add(1, Ordering::SeqCst); }
    }
}
#[derive(Clone)]
struct SpawnRecord { binary: PathBuf, args: Vec<String>, cwd: PathBuf, running: Arc<AtomicBool>, kills: Arc<AtomicUsize> }
#[derive(Default)]
struct FakeSpawner { records: Mutex<Vec<SpawnRecord>>, exit_immediately: Option<i32>, stderr: String }
impl FakeSpawner {
    fn records(&self) -> Vec<SpawnRecord> { self.records.lock().unwrap().clone() }
}
impl SidecarSpawner for FakeSpawner {
    fn spawn(&self, binary: &Path, args: &[String], cwd: &Path) -> Result<Box<dyn SidecarProcess>, String> {
        let running = Arc::new(AtomicBool::new(self.exit_immediately.is_none()));
        let kills = Arc::new(AtomicUsize::new(0));
        self.records.lock().unwrap().push(SpawnRecord {
            binary: binary.to_path_buf(), args: args.to_vec(), cwd: cwd.to_path_buf(),
            running: running.clone(), kills: kills.clone(),
        });
        Ok(Box::new(FakeProcess { running, kills, exit_code: self.exit_immediately, stderr: self.stderr.clone() }))
    }
}
struct FakeProbe { calls: Arc<AtomicUsize>, fail_times: usize }
impl FakeProbe {
    fn after_failures(fail_times: usize) -> Self {
        Self { calls: Arc::new(AtomicUsize::new(0)), fail_times }
    }
}
impl HealthProbe for FakeProbe {
    fn check<'a>(&'a self, _base_url: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async move { self.calls.fetch_add(1, Ordering::SeqCst) + 1 > self.fail_times })
    }
}
fn noop_prepare() -> PrepareFn {
    Arc::new(|_: String, _: RuntimeVariant| -> BoxFuture<'static, Result<(), String>> { Box::pin(async { Ok(()) }) })
}
fn dummy_binary(data: &Path, model: &str, variant: RuntimeVariant) -> PathBuf {
    let release = runtime_release(current_platform(), variant, current_arch()).unwrap();
    let path = model_dir(data, model).join(release.dir).join(release.binary);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, b"fake").unwrap();
    path
}
fn test_config(dir: &TempDir) -> CohereServerConfig {
    let mut config = CohereServerConfig::new(dir.path());
    config.threads = Some(2);
    config.idle_timeout = Duration::from_millis(60);
    config.start_timeout = Duration::from_millis(400);
    config.poll_interval = Duration::from_millis(2);
    config
}
async fn wait_until(mut condition: impl FnMut() -> bool) {
    for _ in 0..400 {
        if condition() { return; }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("condition not reached");
}

#[tokio::test]
async fn cohere_sidecar_starts_serves_reuses_switches_and_cleans_up() {
    let dir = TempDir::new().unwrap();
    let nano_binary = dummy_binary(dir.path(), COHERE_NANO_MODEL, RuntimeVariant::Cpu);
    dummy_binary(dir.path(), COHERE_BIG_MODEL, RuntimeVariant::Cpu);
    let spawner = Arc::new(FakeSpawner::default());
    let probe = Arc::new(FakeProbe::after_failures(1));
    let deps = CohereServerDeps { spawner: spawner.clone(), probe: probe.clone(), prepare: Some(noop_prepare()) };
    let server = CohereServer::new(test_config(&dir), Some(deps));
    let base_url = server.ensure_server(COHERE_NANO_MODEL).await.unwrap();
    let hold = server.hold();
    let port = base_url.strip_prefix("http://127.0.0.1:").unwrap();
    let records = spawner.records();
    assert_eq!(records.len(), 1, "starts one process");
    assert_eq!((records[0].binary.as_path(), records[0].cwd.as_path()), (nano_binary.as_path(), nano_binary.parent().unwrap()));
    let nano = model_spec(COHERE_NANO_MODEL).unwrap();
    let nano_dir = model_dir(dir.path(), COHERE_NANO_MODEL);
    assert_eq!(argument_after(&records[0].args, "-m"), nano_dir.join(nano.decoder).to_string_lossy());
    assert_eq!(argument_after(&records[0].args, "--mmproj"), nano_dir.join(nano.mmproj).to_string_lossy());
    assert_eq!((argument_after(&records[0].args, "--host"), argument_after(&records[0].args, "--port"), argument_after(&records[0].args, "-t")), ("127.0.0.1", port, "2"));
    assert!(!records[0].args.iter().any(|arg| arg == "-ngl"));
    assert_eq!(probe.calls.load(Ordering::SeqCst), 2);
    assert_eq!(server.ensure_server(COHERE_NANO_MODEL).await.unwrap(), base_url);
    assert_eq!(spawner.records().len(), 1, "same model reuses the process");
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert!(spawner.records()[0].running.load(Ordering::SeqCst), "hold prevents idle cleanup");
    drop(hold);
    wait_until(|| !spawner.records()[0].running.load(Ordering::SeqCst)).await;
    assert_eq!(spawner.records()[0].kills.load(Ordering::SeqCst), 1);
    server.ensure_server(COHERE_NANO_MODEL).await.unwrap();
    assert!(server.ensure_server(COHERE_BIG_MODEL).await.unwrap().starts_with("http://127.0.0.1:"));
    let records = spawner.records();
    assert_eq!(records.len(), 3);
    assert_eq!(records[2].binary, nano_binary, "one extracted runtime serves every model");
    assert_eq!(argument_after(&records[2].args, "-m"), model_dir(dir.path(), COHERE_BIG_MODEL).join(model_spec(COHERE_BIG_MODEL).unwrap().decoder).to_string_lossy());
    assert_eq!(records[1].kills.load(Ordering::SeqCst), 1, "model switch kills the old process");
    drop(server);
    wait_until(|| records[2].kills.load(Ordering::SeqCst) == 1).await;
    assert!(!records[2].running.load(Ordering::SeqCst));
}

#[tokio::test]
async fn cohere_sidecar_reports_startup_exit_and_timeout_and_kills_orphans() {
    let dir = TempDir::new().unwrap();
    dummy_binary(dir.path(), COHERE_NANO_MODEL, RuntimeVariant::Cpu);
    let spawner = Arc::new(FakeSpawner { exit_immediately: Some(7), stderr: "fatal: no device\n".into(), ..Default::default() });
    let probe = Arc::new(FakeProbe::after_failures(usize::MAX));
    let deps = CohereServerDeps { spawner, probe: probe.clone(), prepare: Some(noop_prepare()) };
    let error = CohereServer::new(test_config(&dir), Some(deps)).ensure_server(COHERE_NANO_MODEL).await.unwrap_err();
    assert!(error.contains("local Cohere STT server exited with code 7") && error.contains("fatal: no device"));
    assert_eq!(probe.calls.load(Ordering::SeqCst), 0);
    let spawner = Arc::new(FakeSpawner::default());
    let deps = CohereServerDeps { spawner: spawner.clone(), probe: Arc::new(FakeProbe::after_failures(usize::MAX)), prepare: Some(noop_prepare()) };
    let mut config = test_config(&dir);
    config.start_timeout = Duration::from_millis(25);
    let error = CohereServer::new(config, Some(deps)).ensure_server(COHERE_NANO_MODEL).await.unwrap_err();
    assert!(error.contains("local Cohere STT server did not become ready within"));
    let records = spawner.records();
    assert_eq!((records[0].kills.load(Ordering::SeqCst), records[0].running.load(Ordering::SeqCst)), (1, false));
}

fn fake_phonon_command(dir: &Path, output: &Path, log: &Path, fail: bool) -> (PathBuf, Vec<String>) {
    if cfg!(windows) {
        let script = dir.join(if fail { "fake-fail.cmd" } else { "fake-ok.cmd" });
        let content = if fail { "@echo off\r\necho first line 1>&2\r\necho last failure 1>&2\r\nexit /b 3\r\n".to_owned() }
            else { format!("@echo off\r\necho %* > \"{}\"\r\necho fake-audio> \"{}\"\r\n", log.display(), output.display()) };
        fs::write(&script, content).unwrap();
        (PathBuf::from("cmd.exe"), vec!["/C".into(), script.to_string_lossy().into_owned()])
    } else {
        let script = dir.join(if fail { "fake-fail.sh" } else { "fake-ok.sh" });
        let content = if fail { "#!/bin/sh\necho 'first line' >&2\necho 'last failure' >&2\nexit 3\n".to_owned() }
            else { format!("#!/bin/sh\nprintf '%s\\n' \"$*\" > '{}'\nprintf 'fake-audio' > '{}'\n", log.display(), output.display()) };
        fs::write(&script, content).unwrap();
        #[cfg(unix)] {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
            (script, Vec::new())
        }
        #[cfg(not(unix))] { (PathBuf::from("/bin/sh"), vec![script.to_string_lossy().into_owned()]) }
    }
}
async fn invoke_fake_phonon(dir: &Path, output: &Path, log: &Path, fail: bool, phonon: &[String]) -> Result<(), String> {
    let (program, mut args) = fake_phonon_command(dir, output, log, fail);
    args.extend_from_slice(phonon);
    run_phonon_binary(&program, &args, dir, Duration::from_secs(30)).await
}

#[tokio::test]
async fn phonon_catalog_arguments_and_fake_process_flow() {
    assert_eq!(phonon_runtime_release("darwin", "arm64").unwrap().binary, "ptts");
    assert_eq!(phonon_model_spec("es").unwrap().repo, "ldenoue/phonon-40m-es");
    assert!(phonon_model_spec("ja").unwrap_err().contains("does not support language"));
    assert_eq!(phonon_voice_spec("es", "lucia-sol").unwrap().file, "3p0eIGbkmny71GlA.safetensors");
    assert_eq!(phonon_voice_names("es"), vec!["Noa", "Lucía-Sol", "Iker", "Marcos"]);
    assert_eq!(phonon_choice("es-MX", "Noa"), ("es".into(), "Noa".into()));
    assert_eq!(phonon_choice("ja", "Noa"), ("en".into(), String::new()));
    assert_eq!([1.0, 2.0, 0.5, 1.002].map(phonon_duration_delta), ["", "-0.50", "0.50", ""]);
    assert_eq!(phonon_duration_delta(f64::NAN), "");
    let dir = TempDir::new().unwrap();
    let (output, log) = (dir.path().join("spoken.wav"), dir.path().join("args.log"));
    let args = phonon_args(dir.path(), "es", "Noa", 2.0, &output, "hola mundo").unwrap();
    assert_eq!((argument_after(&args, "--quant"), argument_after(&args, "--device"), argument_after(&args, "--lang")), ("q8", "cpu", "es"));
    assert_eq!(argument_after(&args, "--voice"), dir.path().join("voice").join("phonon").join("voices").join("es").join("b6FvJAiokjdqIti4.safetensors").to_string_lossy());
    assert_eq!(argument_after(&args, "--condition"), "duration_delta=-0.50");
    assert_eq!((argument_after(&args, "-o"), args[args.len() - 2].as_str(), args.last().unwrap().as_str()), (output.to_string_lossy().as_ref(), "--", "hola mundo"));
    invoke_fake_phonon(dir.path(), &output, &log, false, &args).await.unwrap();
    let log_text = fs::read_to_string(&log).unwrap();
    assert!(log_text.contains("--model") && log_text.contains("hola mundo") && log_text.contains(output.to_string_lossy().as_ref()));
    assert!(fs::read_to_string(&output).unwrap().contains("fake-audio"));
    assert_eq!(invoke_fake_phonon(dir.path(), &output, &log, true, &args).await.unwrap_err(), "ptts exited 3: last failure");
    let no_voice = phonon_args(dir.path(), "en", "", 1.0, &output, "hi").unwrap();
    assert!(!no_voice.iter().any(|arg| arg == "--voice" || arg == "--condition"));
    assert_eq!(resolve_local_stt_model(Some("removed-whisper")), COHERE_NANO_MODEL);
    assert_eq!(resolve_local_stt_model(Some(COHERE_BIG_MODEL)), COHERE_BIG_MODEL);
    assert_eq!(MAX_AUDIO_CHUNK_BYTES, 20 * 1024 * 1024);
}

#[test]
fn voice_settings_are_parsed_validated_and_normalized() {
    let value = serde_json::json!({
        "voice": { "provider": "custom", "voice": "Noa", "language": "es", "speed": 1.5,
            "providers": { "piper": { "command": "piper", "format": "wav" } } }
    });
    let config = parse_tolerant(value.as_object().unwrap());
    assert_eq!((config.voice.provider.as_str(), config.voice.speed), ("custom", 1.5));
    let provider = &config.voice.providers["piper"];
    assert_eq!((provider.args.clone(), provider.format), (vec!["{text}".to_owned(), "{output}".to_owned()], VoiceFormat::Wav));
    validate_voice(&config.voice).unwrap();
    assert!(validate_voice(&Voice { speed: 0.0, ..config.voice.clone() }).unwrap_err().contains("speed"));
    let defaults = parse_tolerant(&serde_json::Map::new());
    assert_eq!((defaults.voice.provider.as_str(), defaults.voice.language.as_str(), defaults.voice.speed, defaults.voice.providers.len()), ("phonon", DEFAULT_SPEECH_LANGUAGE, 1.0, 0));
    assert_eq!((speech_format("WAV"), speech_format("ogg")), (VoiceFormat::Wav, VoiceFormat::Mp3));
    assert_eq!(normalize_openai_base_url("http://192.0.2.10:8080/"), "http://192.0.2.10:8080/v1");
    assert_eq!(normalize_openai_base_url("http://192.0.2.10:8080/v1/"), "http://192.0.2.10:8080/v1");
    assert_eq!(normalize_openai_base_url("http://192.0.2.10:8080/api"), "http://192.0.2.10:8080/api");
    assert_eq!(openai_endpoint("http://192.0.2.10:8080", "/audio/speech"), "http://192.0.2.10:8080/v1/audio/speech");
    assert_eq!(OpenAiVoiceSettings::default().normalized().voice, "alloy");
}
}
