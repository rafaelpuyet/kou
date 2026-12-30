use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::{Semaphore, watch};

use kou::tools::registry::Tool;
use kou::voice::abort::AbortSignal;
use kou::voice::asr_local::{AsrLoader, AsrPipeline, ProgressCallback, clear_asr_slots};
use kou::voice::audio::encode_wav16;
use kou::voice::cohere_transcribe::BoxFuture as VoiceFuture;
use kou::voice::desktop_input::DesktopInput;
use kou::voice::dictation::{
    DictationDeps, DictationFocusRequest, DictationHandlers, DictationTranscribeOptions,
    DictationTranscribeRequest, DictationTypeOptions, DictationTypeRequest, DictationTypeResult,
    clean_dictation_text, decode_audio_base64, focus_result_json,
};
use kou::voice::http::{VoiceHttp, VoiceHttpRequest, VoiceHttpResponse};
use kou::voice::phonon_resident::{ResidentDeps, ResidentPhonon};
use kou::voice::phonon_runtime::{PhononOutcome, PhononRequest, PhononRunner, PhononTarget};
use kou::voice::provisioning::{
    DownloadKind, EnsureSttOptions, EnsureTtsOptions, StartOptions, VoicePrepareOptions,
    VoiceProvisioner, VoiceProvisionerDeps, download_in_order,
};
use kou::voice::speak::{
    SpeakInput, VoiceRuntimeDeps, VoiceSettings, default_voice_settings, synthesize_voice_bytes,
    test_synthesize,
};
use kou::voice::speak_tool::{SettingsSource, SpeakTool, SpeakToolDeps};
use kou::voice::spoken_text::spoken_text;
use kou::voice::transcribe_core::{
    SttProvider, TranscribeFailureReason, TranscribeOpts, TranscribeResult,
    TranscribeRuntimeSettings, transcribe_audio,
};
use kou::voice::transcribe_tool::{TranscribeTool, TranscribeToolDeps};
use kou::voice::voice_api::{
    VoiceHandlersDeps, VoicePrepareRequest, VoiceTestResult, create_voice_handlers,
    merge_stt_test_settings, merge_voice_test_settings,
};

fn wav_header(rate: u32, data_bytes: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(44);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((36 + data_bytes) as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&[16, 0, 0, 0, 1, 0, 1, 0]);
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&[2, 0, 16, 0, b'd', b'a', b't', b'a']);
    out.extend_from_slice(&(data_bytes as u32).to_le_bytes());
    out
}

fn wav_bytes(samples: usize) -> Vec<u8> {
    let mut bytes = encode_wav16(&vec![0.25; samples], 16_000);
    bytes.truncate(bytes.len());
    bytes
}

type HttpResponder =
    Box<dyn Fn(usize, &VoiceHttpRequest) -> Result<VoiceHttpResponse, String> + Send + Sync>;

struct FakeHttp {
    requests: Mutex<Vec<VoiceHttpRequest>>,
    responder: HttpResponder,
}

impl FakeHttp {
    fn new<F>(responder: F) -> Arc<Self>
    where
        F: Fn(usize, &VoiceHttpRequest) -> Result<VoiceHttpResponse, String>
            + Send
            + Sync
            + 'static,
    {
        Arc::new(Self {
            requests: Mutex::new(Vec::new()),
            responder: Box::new(responder),
        })
    }

    fn requests(&self) -> Vec<VoiceHttpRequest> {
        self.requests.lock().unwrap().clone()
    }
}

impl VoiceHttp for FakeHttp {
    fn send<'a>(
        &'a self,
        request: VoiceHttpRequest,
    ) -> BoxFuture<'a, Result<VoiceHttpResponse, String>> {
        let index = {
            let mut requests = self.requests.lock().unwrap();
            let index = requests.len();
            requests.push(request.clone());
            index
        };
        let response = (self.responder)(index, &request);
        Box::pin(async move { response })
    }
}

fn json_response(body: impl Into<Vec<u8>>) -> Result<VoiceHttpResponse, String> {
    Ok(VoiceHttpResponse {
        status: 200,
        body: body.into(),
    })
}

struct FakeAsrState {
    models: Mutex<Vec<String>>,
    languages: Mutex<Vec<Option<String>>>,
    text: Mutex<Result<Vec<String>, String>>,
    fail_load: Option<String>,
}

impl FakeAsrState {
    fn ok(parts: &[&str]) -> Arc<Self> {
        Arc::new(Self {
            models: Mutex::new(Vec::new()),
            languages: Mutex::new(Vec::new()),
            text: Mutex::new(Ok(parts.iter().map(|part| (*part).to_owned()).collect())),
            fail_load: None,
        })
    }

    fn failing(message: &str) -> Arc<Self> {
        Arc::new(Self {
            models: Mutex::new(Vec::new()),
            languages: Mutex::new(Vec::new()),
            text: Mutex::new(Ok(Vec::new())),
            fail_load: Some(message.to_owned()),
        })
    }
}

struct FakePipeline {
    state: Arc<FakeAsrState>,
}

impl AsrPipeline for FakePipeline {
    fn transcribe<'a>(
        &'a self,
        _samples: &'a [f32],
        language: Option<&'a str>,
        _signal: Option<&'a AbortSignal>,
    ) -> VoiceFuture<'a, Result<Vec<String>, String>> {
        self.state
            .languages
            .lock()
            .unwrap()
            .push(language.map(str::to_owned));
        let result = self.state.text.lock().unwrap().clone();
        Box::pin(async move { result })
    }
}

fn fake_loader(state: Arc<FakeAsrState>) -> AsrLoader {
    Arc::new(move |model, _size, _progress| {
        state.models.lock().unwrap().push(model);
        let result = match &state.fail_load {
            Some(message) => Err(message.clone()),
            None => Ok(Arc::new(FakePipeline {
                state: Arc::clone(&state),
            }) as Arc<dyn AsrPipeline>),
        };
        Box::pin(async move { result })
    })
}

#[tokio::test]
async fn transcription_selects_local_remote_fallback_and_reports_reasons() {
    clear_asr_slots();
    let audio = wav_bytes(1_600);
    let state = FakeAsrState::ok(&["local"]);
    let loader = fake_loader(Arc::clone(&state));
    let remote = FakeHttp::new(|_, _| json_response(r#"{"text":"openai"}"#.to_owned()));

    let local = transcribe_audio(
        &audio,
        &TranscribeOpts {
            provider: Some(SttProvider::Auto),
            env: Some(Default::default()),
            load_asr: Some(loader.clone()),
            ..TranscribeOpts::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        local,
        TranscribeResult::Ok {
            text: "local".to_owned(),
            provider: Some("local".to_owned())
        }
    );

    let auto_remote = transcribe_audio(
        &audio,
        &TranscribeOpts {
            provider: Some(SttProvider::Auto),
            base_url: Some("https://api.example.test".to_owned()),
            model: Some("whisper-1".to_owned()),
            http: Some(remote.clone()),
            load_asr: Some(loader.clone()),
            ..TranscribeOpts::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        auto_remote,
        TranscribeResult::Ok {
            text: "openai".to_owned(),
            provider: Some("openai".to_owned())
        }
    );
    let requests = remote.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(
        requests[0].url,
        "https://api.example.test/v1/audio/transcriptions"
    );
    assert!(
        !requests[0]
            .headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("authorization"))
    );
    let body = String::from_utf8_lossy(&requests[0].body);
    assert!(body.contains("name=\"model\"\r\n\r\nwhisper-1"));
    assert!(body.contains("response_format\"\r\n\r\njson"));
    assert!(body.contains("filename=\"audio.wav\""));
    assert!(!body.contains("name=\"language\""));

    let keyed = FakeHttp::new(|_, _| json_response(r#"{"text":"con clave"}"#.to_owned()));
    let keyed_result = transcribe_audio(
        &audio,
        &TranscribeOpts {
            provider: Some(SttProvider::Openai),
            base_url: Some("https://api.example.test/v1/".to_owned()),
            model: Some("whisper-1".to_owned()),
            api_key: Some("sk-test".to_owned()),
            language: Some("es".to_owned()),
            filename: Some("sample.wav".to_owned()),
            http: Some(keyed.clone()),
            ..TranscribeOpts::default()
        },
    )
    .await
    .unwrap();
    assert!(matches!(keyed_result, TranscribeResult::Ok { .. }));
    let request = &keyed.requests()[0];
    assert!(request.headers.iter().any(|(name, value)| {
        name.eq_ignore_ascii_case("authorization") && value == "Bearer sk-test"
    }));
    let body = String::from_utf8_lossy(&request.body);
    assert!(body.contains("language\"\r\n\r\nes"));
    assert!(body.contains("filename=\"sample.wav\""));

    let down = FakeHttp::new(|_, _| Err("openai down".to_owned()));
    clear_asr_slots();
    let fallback_local = transcribe_audio(
        &audio,
        &TranscribeOpts {
            provider: Some(SttProvider::Openai),
            base_url: Some("https://api.example.test/v1".to_owned()),
            model: Some("whisper-1".to_owned()),
            api_key: Some("k".to_owned()),
            http: Some(down.clone()),
            load_asr: Some(loader.clone()),
            ..TranscribeOpts::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        fallback_local,
        TranscribeResult::Ok {
            text: "local".to_owned(),
            provider: Some("local".to_owned())
        }
    );

    clear_asr_slots();
    let local_down = FakeAsrState::failing("local down");
    let remote_up = FakeHttp::new(|_, _| json_response(r#"{"text":"remoto"}"#.to_owned()));
    let fallback_remote = transcribe_audio(
        &audio,
        &TranscribeOpts {
            provider: Some(SttProvider::Local),
            base_url: Some("https://api.example.test/v1".to_owned()),
            model: Some("whisper-1".to_owned()),
            api_key: Some("k".to_owned()),
            http: Some(remote_up),
            load_asr: Some(fake_loader(Arc::clone(&local_down))),
            ..TranscribeOpts::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        fallback_remote,
        TranscribeResult::Ok {
            text: "remoto".to_owned(),
            provider: Some("openai".to_owned())
        }
    );

    clear_asr_slots();
    let all_down = transcribe_audio(
        &audio,
        &TranscribeOpts {
            provider: Some(SttProvider::Openai),
            base_url: Some("https://api.example.test/v1".to_owned()),
            model: Some("whisper-1".to_owned()),
            api_key: Some("k".to_owned()),
            http: Some(down.clone()),
            load_asr: Some(fake_loader(Arc::clone(&local_down))),
            ..TranscribeOpts::default()
        },
    )
    .await
    .unwrap();
    match all_down {
        TranscribeResult::Degraded { reason, message } => {
            assert_eq!(reason, TranscribeFailureReason::ProviderFailed);
            assert!(message.contains("openai: openai down"));
            assert!(message.contains("local: local down"));
        }
        other => panic!("unexpected result: {other:?}"),
    }

    clear_asr_slots();
    let no_fallback_state = FakeAsrState::ok(&["never"]);
    let no_fallback = transcribe_audio(
        &audio,
        &TranscribeOpts {
            provider: Some(SttProvider::Openai),
            base_url: Some("https://api.example.test/v1".to_owned()),
            model: Some("whisper-1".to_owned()),
            http: Some(down),
            fallback: Some(false),
            load_asr: Some(fake_loader(Arc::clone(&no_fallback_state))),
            ..TranscribeOpts::default()
        },
    )
    .await
    .unwrap();
    assert!(matches!(
        no_fallback,
        TranscribeResult::Degraded {
            reason: TranscribeFailureReason::ProviderFailed,
            ..
        }
    ));
    assert!(no_fallback_state.models.lock().unwrap().is_empty());

    let missing_config = transcribe_audio(
        &audio,
        &TranscribeOpts {
            provider: Some(SttProvider::Openai),
            fallback: Some(false),
            ..TranscribeOpts::default()
        },
    )
    .await
    .unwrap();
    match missing_config {
        TranscribeResult::Degraded { reason, message } => {
            assert_eq!(reason, TranscribeFailureReason::NoKey);
            assert!(message.contains("requires a base URL"));
        }
        other => panic!("unexpected result: {other:?}"),
    }

    let silent = FakeHttp::new(|_, _| json_response(r#"{"text":"   "}"#.to_owned()));
    let no_speech = transcribe_audio(
        &audio,
        &TranscribeOpts {
            provider: Some(SttProvider::Openai),
            base_url: Some("https://api.example.test/v1".to_owned()),
            model: Some("whisper-1".to_owned()),
            http: Some(silent),
            fallback: Some(false),
            ..TranscribeOpts::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        no_speech,
        TranscribeResult::Degraded {
            reason: TranscribeFailureReason::NoSpeech,
            message: "no speech was recognized".to_owned()
        }
    );

    assert!(
        transcribe_audio(&[], &TranscribeOpts::default())
            .await
            .unwrap_err()
            .contains("empty audio")
    );
    let aborted = AbortSignal::new();
    aborted.abort();
    assert_eq!(
        transcribe_audio(
            &audio,
            &TranscribeOpts {
                signal: Some(aborted),
                load_asr: Some(loader),
                ..TranscribeOpts::default()
            }
        )
        .await
        .unwrap_err(),
        "The operation was aborted"
    );
}

#[tokio::test]
async fn transcription_rejects_remote_only_containers_without_remote_and_chunks_long_audio() {
    clear_asr_slots();
    let mut mp4 = vec![0u8; 64];
    mp4[4..8].copy_from_slice(b"ftyp");
    let local_only_state = FakeAsrState::ok(&["never"]);
    let refused = transcribe_audio(
        &mp4,
        &TranscribeOpts {
            provider: Some(SttProvider::Local),
            load_asr: Some(fake_loader(Arc::clone(&local_only_state))),
            ..TranscribeOpts::default()
        },
    )
    .await
    .unwrap();
    match refused {
        TranscribeResult::Degraded { reason, message } => {
            assert_eq!(reason, TranscribeFailureReason::UnsupportedFormat);
            assert!(message.contains("M4A/AAC audio needs an OpenAI-compatible STT provider"));
        }
        other => panic!("unexpected result: {other:?}"),
    }
    assert!(local_only_state.models.lock().unwrap().is_empty());

    let remote = FakeHttp::new(|_, _| json_response(r#"{"text":"remoto"}"#.to_owned()));
    let sent = transcribe_audio(
        &mp4,
        &TranscribeOpts {
            provider: Some(SttProvider::Local),
            base_url: Some("https://api.example.test/v1".to_owned()),
            model: Some("whisper-1".to_owned()),
            api_key: Some("k".to_owned()),
            filename: Some("note.m4a".to_owned()),
            http: Some(remote.clone()),
            load_asr: Some(fake_loader(Arc::clone(&local_only_state))),
            ..TranscribeOpts::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        sent,
        TranscribeResult::Ok {
            text: "remoto".to_owned(),
            provider: Some("openai".to_owned())
        }
    );
    assert!(local_only_state.models.lock().unwrap().is_empty());
    let requests = remote.requests();
    assert_eq!(requests.len(), 1);
    let body = String::from_utf8_lossy(&requests[0].body);
    assert!(body.contains("filename=\"note.m4a\""));
    assert!(body.contains("name=\"model\"\r\n\r\nwhisper-1"));

    let chunks_http =
        FakeHttp::new(|index, _| json_response(format!(r#"{{"text":"parte {}"}}"#, index + 1)));
    let data_bytes = 310 * 16_000 * 2;
    let mut long_wav = wav_header(16_000, data_bytes);
    long_wav.resize(44 + data_bytes, 0);
    let chunked = transcribe_audio(
        &long_wav,
        &TranscribeOpts {
            provider: Some(SttProvider::Openai),
            base_url: Some("https://api.example.test".to_owned()),
            model: Some("whisper-1".to_owned()),
            filename: Some("voice.wav".to_owned()),
            fallback: Some(false),
            http: Some(chunks_http.clone()),
            ..TranscribeOpts::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        chunked,
        TranscribeResult::Ok {
            text: "parte 1 parte 2".to_owned(),
            provider: Some("openai".to_owned())
        }
    );
    let uploads = chunks_http.requests();
    assert_eq!(uploads.len(), 2);
    for upload in &uploads {
        let body = String::from_utf8_lossy(&upload.body);
        assert!(body.contains("filename=\"voice.wav\""));
        assert!(upload.body.len() <= 20 * 1024 * 1024 + 2048);
    }
}

#[tokio::test]
async fn transcription_tool_reads_base64_and_path_and_validates_input() {
    clear_asr_slots();
    let remote = FakeHttp::new(|_, _| json_response(r#"{"text":"hola"}"#.to_owned()));
    let settings = TranscribeRuntimeSettings {
        provider: Some(SttProvider::Openai),
        language: Some("es".to_owned()),
        model: Some("whisper-1".to_owned()),
        base_url: Some("https://api.example.test/v1".to_owned()),
        api_key: Some("k".to_owned()),
        likely_language: None,
    };
    let tool = TranscribeTool::new(TranscribeToolDeps {
        http: Some(remote.clone()),
        settings: Some(Arc::new(move || settings.clone())),
        ..TranscribeToolDeps::default()
    });
    assert_eq!(tool.name(), "transcribe");
    let schema = tool.parameters();
    assert!(schema["properties"].get("path").is_some());
    assert!(schema["properties"].get("audioBase64").is_some());
    let audio = wav_bytes(400);
    let encoded = base64::engine::general_purpose::STANDARD.encode(&audio);
    let output = tool.run(json!({"audioBase64": encoded})).await.unwrap();
    let parsed: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(
        parsed,
        json!({"ok": true, "text": "hola", "provider": "openai"})
    );
    let requests = remote.requests();
    assert!(requests[0].headers.iter().any(|(name, value)| {
        name.eq_ignore_ascii_case("authorization") && value == "Bearer k"
    }));
    let body = String::from_utf8_lossy(&requests[0].body);
    assert!(body.contains("language\"\r\n\r\nes"));

    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("sample.wav");
    std::fs::write(&path, &audio).unwrap();
    let path_tool = TranscribeTool::new(TranscribeToolDeps {
        http: Some(remote.clone()),
        settings: Some(Arc::new(move || TranscribeRuntimeSettings {
            provider: Some(SttProvider::Openai),
            model: Some("whisper-1".to_owned()),
            base_url: Some("https://api.example.test/v1".to_owned()),
            ..TranscribeRuntimeSettings::default()
        })),
        ..TranscribeToolDeps::default()
    });
    let path_output = path_tool
        .run(json!({"path": path.to_string_lossy()}))
        .await
        .unwrap();
    assert!(path_output.content.contains("\"ok\":true"));
    let path_requests = remote.requests();
    let body = String::from_utf8_lossy(&path_requests[1].body);
    assert!(body.contains("filename=\"sample.wav\""));

    let missing = tool
        .run(json!({"path": dir.path().join("no-such.wav").to_string_lossy()}))
        .await
        .unwrap_err();
    assert!(format!("{missing}").contains("audio file not found"));
    let both = tool
        .run(json!({"path": "a.wav", "audioBase64": "AQ=="}))
        .await
        .unwrap_err();
    assert!(format!("{both}").contains("pass either path or audioBase64"));
    let none = tool.run(json!({})).await.unwrap_err();
    assert!(format!("{none}").contains("missing audio"));
}

fn fake_phonon() -> (PhononRunner, Arc<Mutex<Vec<PhononRequest>>>) {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&calls);
    let runner = Arc::new(move |request: PhononRequest| {
        log.lock().unwrap().push(request.clone());
        Box::pin(async move {
            tokio::fs::write(&request.output, [82u8, 73, 70, 70])
                .await
                .map_err(|error| error.to_string())?;
            Ok(PhononOutcome {
                voice: if request.voice.is_empty() {
                    "default".to_owned()
                } else {
                    request.voice.clone()
                },
            })
        }) as BoxFuture<'static, Result<PhononOutcome, String>>
    });
    (runner, calls)
}

fn failing_phonon() -> PhononRunner {
    Arc::new(|_| Box::pin(async { Err("local voice disabled".to_owned()) }))
}

fn fake_engine_script(dir: &Path, fail: bool, slow: bool) -> (String, Vec<String>) {
    let log = dir.join("args.log");
    if cfg!(windows) {
        let script = dir.join(if fail {
            "engine-fail.cmd"
        } else if slow {
            "engine-slow.cmd"
        } else {
            "engine.cmd"
        });
        let content = if fail {
            "@echo off\r\necho bad engine 1>&2\r\nexit /b 3\r\n".to_owned()
        } else if slow {
            "@echo off\r\nping -n 4 127.0.0.1 >nul\r\necho late> \"%~2\"\r\n".to_owned()
        } else {
            format!(
                "@echo off\r\necho %* > \"{}\"\r\necho fake-audio> \"%~2\"\r\n",
                log.display()
            )
        };
        std::fs::write(&script, content).unwrap();
        (
            "cmd.exe".to_owned(),
            vec![
                "/C".to_owned(),
                script.to_string_lossy().into_owned(),
                "{text}".to_owned(),
                "{output}".to_owned(),
            ],
        )
    } else {
        let script = dir.join(if fail {
            "engine-fail.sh"
        } else if slow {
            "engine-slow.sh"
        } else {
            "engine.sh"
        });
        let content = if fail {
            "#!/bin/sh\necho 'bad engine' >&2\nexit 3\n".to_owned()
        } else if slow {
            "#!/bin/sh\nsleep 1\necho late > \"$2\"\n".to_owned()
        } else {
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$*\" > '{}'\nprintf 'fake-audio' > \"$2\"\n",
                log.display()
            )
        };
        std::fs::write(&script, content).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        (
            script.to_string_lossy().into_owned(),
            vec!["{text}".to_owned(), "{output}".to_owned()],
        )
    }
}

#[tokio::test]
async fn speak_uses_phonon_command_engines_fallback_and_limits() {
    let dir = tempfile::TempDir::new().unwrap();
    let (runner, calls) = fake_phonon();
    let settings = default_voice_settings();
    let settings = VoiceSettings {
        provider: "phonon".to_owned(),
        voice: "Noa".to_owned(),
        language: "es".to_owned(),
        ..settings
    };
    let spoke = test_synthesize(
        "hola",
        &settings,
        dir.path(),
        &VoiceRuntimeDeps {
            phonon: Some(runner.clone()),
            ..VoiceRuntimeDeps::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(spoke.format, kou::config::VoiceFormat::Wav);
    assert_eq!(spoke.audio, vec![82, 73, 70, 70]);
    let recorded = calls.lock().unwrap().clone();
    assert_eq!(recorded.len(), 1);
    assert_eq!(recorded[0].text, "hola");
    assert_eq!(recorded[0].language, "es");
    assert_eq!(recorded[0].voice, "Noa");
    assert_eq!(recorded[0].speed, 1.0);
    assert!(recorded[0].output.to_string_lossy().ends_with(".wav"));

    let (command, args) = fake_engine_script(dir.path(), false, false);
    let engine_settings = VoiceSettings {
        provider: "custom".to_owned(),
        providers: HashMap::from([(
            "custom".to_owned(),
            kou::config::VoiceProvider {
                command: command.clone(),
                args: args.clone(),
                format: kou::config::VoiceFormat::Wav,
            },
        )])
        .into_iter()
        .collect(),
        ..default_voice_settings()
    };
    let engine_result = test_synthesize(
        "hola mundo",
        &engine_settings,
        dir.path(),
        &VoiceRuntimeDeps::default(),
    )
    .await
    .unwrap();
    assert_eq!(engine_result.format, kou::config::VoiceFormat::Wav);
    assert!(engine_result.audio.starts_with(b"fake-audio"));
    if cfg!(windows) {
        let log = std::fs::read_to_string(dir.path().join("args.log")).unwrap();
        assert!(log.contains("hola mundo"), "{log}");
    }

    let mp3_settings = VoiceSettings {
        provider: "custom".to_owned(),
        providers: HashMap::from([(
            "custom".to_owned(),
            kou::config::VoiceProvider {
                command,
                args: args.clone(),
                format: kou::config::VoiceFormat::Mp3,
            },
        )])
        .into_iter()
        .collect(),
        ..default_voice_settings()
    };
    let mp3 = test_synthesize(
        "hola mundo",
        &mp3_settings,
        dir.path(),
        &VoiceRuntimeDeps::default(),
    )
    .await
    .unwrap();
    assert_eq!(mp3.format, kou::config::VoiceFormat::Mp3);

    let broken_settings = VoiceSettings {
        provider: "broken".to_owned(),
        providers: HashMap::from([(
            "broken".to_owned(),
            kou::config::VoiceProvider {
                command: fake_engine_script(dir.path(), true, false).0,
                args: fake_engine_script(dir.path(), true, false).1,
                format: kou::config::VoiceFormat::Wav,
            },
        )])
        .into_iter()
        .collect(),
        ..default_voice_settings()
    };
    let error = test_synthesize(
        "hola",
        &broken_settings,
        dir.path(),
        &VoiceRuntimeDeps::default(),
    )
    .await
    .unwrap_err();
    assert!(
        error.contains("exited 3") && error.contains("bad engine"),
        "{error}"
    );

    let no_output_settings = VoiceSettings {
        provider: "noout".to_owned(),
        providers: HashMap::from([(
            "noout".to_owned(),
            kou::config::VoiceProvider {
                command: "cmd.exe".to_owned(),
                args: vec!["/C".to_owned(), "echo".to_owned(), "{text}".to_owned()],
                format: kou::config::VoiceFormat::Wav,
            },
        )])
        .into_iter()
        .collect(),
        ..default_voice_settings()
    };
    let error = test_synthesize(
        "hola",
        &no_output_settings,
        dir.path(),
        &VoiceRuntimeDeps::default(),
    )
    .await
    .unwrap_err();
    assert!(error.contains("must write to {output}"), "{error}");

    let slow_provider = {
        let (command, args) = fake_engine_script(dir.path(), false, true);
        kou::config::VoiceProvider {
            command,
            args,
            format: kou::config::VoiceFormat::Wav,
        }
    };
    let slow_settings = VoiceSettings {
        provider: "slow".to_owned(),
        providers: HashMap::from([("slow".to_owned(), slow_provider)])
            .into_iter()
            .collect(),
        ..default_voice_settings()
    };
    let timeout_error = test_synthesize(
        "hola",
        &slow_settings,
        dir.path(),
        &VoiceRuntimeDeps {
            command_timeout_ms: Some(30),
            ..VoiceRuntimeDeps::default()
        },
    )
    .await
    .unwrap_err();
    assert!(
        timeout_error.contains("failed") && timeout_error.contains("timed out"),
        "{timeout_error}"
    );

    let fallback = test_synthesize(
        "hola",
        &broken_settings,
        dir.path(),
        &VoiceRuntimeDeps {
            phonon: Some(runner.clone()),
            ..VoiceRuntimeDeps::default()
        },
    )
    .await;
    assert!(fallback.is_err(), "test button does not fall back");

    let fallback_settings = VoiceSettings {
        provider: "broken".to_owned(),
        providers: broken_settings.providers.clone(),
        ..settings.clone()
    };
    let tool = SpeakTool::new(SpeakToolDeps {
        data_dir: dir.path().to_path_buf(),
        settings: Some(SettingsSource::Static(fallback_settings.clone())),
        phonon: Some(runner.clone()),
        http: None,
        command_timeout_ms: None,
    })
    .unwrap();
    let output = tool.run(json!({"text": "hola"})).await.unwrap();
    let parsed: Value = serde_json::from_str(&output.content).unwrap();
    assert_eq!(parsed["ok"], true);
    assert_eq!(parsed["provider"], "phonon");
    assert!(parsed["path"].as_str().unwrap().ends_with(".wav"));
    assert_eq!(parsed["voice"], "Noa/es");

    let broken_tool = SpeakTool::new(SpeakToolDeps {
        data_dir: dir.path().to_path_buf(),
        settings: Some(SettingsSource::Static(broken_settings.clone())),
        phonon: Some(failing_phonon()),
        http: None,
        command_timeout_ms: None,
    })
    .unwrap();
    let degraded: Value = serde_json::from_str(
        &broken_tool
            .run(json!({"text": "hola"}))
            .await
            .unwrap()
            .content,
    )
    .unwrap();
    assert_eq!(degraded["ok"], false);
    assert_eq!(degraded["reason"], "provider-failed");
    assert!(
        degraded["message"]
            .as_str()
            .unwrap()
            .contains("Voice synthesis failed")
    );

    let unknown_settings = VoiceSettings {
        provider: "nope".to_owned(),
        ..default_voice_settings()
    };
    let unknown = kou::voice::speak::synthesize(
        "hola",
        &SpeakInput::default(),
        &unknown_settings,
        dir.path(),
        &VoiceRuntimeDeps {
            phonon: Some(failing_phonon()),
            ..VoiceRuntimeDeps::default()
        },
    )
    .await
    .unwrap();
    match unknown {
        kou::voice::speak::TtsResult::Degraded(degraded) => {
            assert_eq!(
                degraded.reason,
                kou::voice::speak::TtsFailureReason::EngineUnavailable
            );
            assert!(degraded.message.contains("no voice engine named \"nope\""));
            assert!(degraded.message.contains("voice.providers"));
        }
        other => panic!("unexpected result: {other:?}"),
    }
    let edge_settings = VoiceSettings {
        provider: "edge".to_owned(),
        ..default_voice_settings()
    };
    let edge = test_synthesize(
        "hola",
        &edge_settings,
        dir.path(),
        &VoiceRuntimeDeps::default(),
    )
    .await
    .unwrap_err();
    assert!(edge.contains("Edge TTS was removed"));
}

#[tokio::test]
async fn speak_remote_requests_and_live_wav() {
    let dir = tempfile::TempDir::new().unwrap();
    let http = FakeHttp::new(|_, _| {
        Ok(VoiceHttpResponse {
            status: 200,
            body: vec![1, 2, 3, 4],
        })
    });
    let settings = VoiceSettings {
        provider: "openai".to_owned(),
        openai: kou::voice::settings::OpenAiVoiceSettings {
            base_url: "https://tts.example.test".to_owned(),
            api_key: "sk-tts".to_owned(),
            model: "gpt-4o-mini-tts".to_owned(),
            voice: "nova".to_owned(),
            format: kou::config::VoiceFormat::Mp3,
        },
        ..default_voice_settings()
    };
    let saved = test_synthesize(
        "hola",
        &settings,
        dir.path(),
        &VoiceRuntimeDeps {
            http: Some(http.clone()),
            ..VoiceRuntimeDeps::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(saved.format, kou::config::VoiceFormat::Mp3);
    assert_eq!(saved.audio, vec![1, 2, 3, 4]);
    let requests = http.requests();
    assert_eq!(requests[0].url, "https://tts.example.test/v1/audio/speech");
    assert!(requests[0].headers.iter().any(|(name, value)| {
        name.eq_ignore_ascii_case("authorization") && value == "Bearer sk-tts"
    }));
    let body: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(
        body,
        json!({"model": "gpt-4o-mini-tts", "input": "hola", "voice": "nova", "response_format": "mp3"})
    );

    let live = synthesize_voice_bytes(
        "hola",
        &settings,
        dir.path(),
        &VoiceRuntimeDeps {
            http: Some(http.clone()),
            ..VoiceRuntimeDeps::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(live.format, kou::config::VoiceFormat::Wav);
    assert_eq!(live.audio, vec![1, 2, 3, 4]);
    let body: Value = serde_json::from_slice(&http.requests()[1].body).unwrap();
    assert_eq!(body["response_format"], "wav");

    let failing = FakeHttp::new(|_, _| {
        Ok(VoiceHttpResponse {
            status: 500,
            body: b"boom".to_vec(),
        })
    });
    let downgraded = test_synthesize(
        "hola",
        &settings,
        dir.path(),
        &VoiceRuntimeDeps {
            http: Some(failing.clone()),
            ..VoiceRuntimeDeps::default()
        },
    )
    .await
    .unwrap_err();
    assert!(downgraded.contains("HTTP 500: boom"));
    let (phonon, _) = fake_phonon();
    let fallback = kou::voice::speak::synthesize(
        "hola",
        &SpeakInput::default(),
        &settings,
        dir.path(),
        &VoiceRuntimeDeps {
            http: Some(failing.clone()),
            phonon: Some(phonon),
            ..VoiceRuntimeDeps::default()
        },
    )
    .await
    .unwrap();
    assert!(
        matches!(fallback, kou::voice::speak::TtsResult::Ok(ref ok) if ok.provider == "phonon")
    );
    let no_seam = kou::voice::speak::synthesize(
        "hola",
        &SpeakInput::default(),
        &settings,
        dir.path(),
        &VoiceRuntimeDeps {
            http: Some(failing),
            phonon: Some(failing_phonon()),
            ..VoiceRuntimeDeps::default()
        },
    )
    .await
    .unwrap();
    match no_seam {
        kou::voice::speak::TtsResult::Degraded(degraded) => {
            assert!(degraded.message.contains("HTTP 500: boom"));
            assert!(degraded.message.contains("local voice disabled"));
        }
        other => panic!("unexpected result: {other:?}"),
    }
}

#[test]
fn spoken_text_strips_media_markdown_emoji_and_controls() {
    assert_eq!(spoken_text("MEDIA:/tmp/photo.png"), "");
    assert_eq!(
        spoken_text("MEDIA:/tmp/a.png mira [la guía](https://example.com)"),
        "mira la guía"
    );
    assert_eq!(spoken_text("# Título\n- **Listo**"), "Título\n**Listo**");
    assert_eq!(spoken_text("hola 😀 mundo"), "hola mundo");
    assert_eq!(spoken_text("a`b|c"), "a b c");
    assert_eq!(spoken_text("uno\u{0000}\tdos\r\ntres"), "uno dos \ntres");
    assert_eq!(spoken_text("🎉 !! ..."), "");
    assert_eq!(
        spoken_text("[enlace](https://example.com/a b)"),
        "[enlace](https://example.com/a b)"
    );
}

#[tokio::test]
async fn provisioning_tracks_progress_errors_and_cached_models() {
    let gate = Arc::new(Semaphore::new(0));
    let report: Arc<Mutex<Option<ProgressCallback>>> = Arc::new(Mutex::new(None));
    let attempts = Arc::new(AtomicU64::new(0));
    let deps = VoiceProvisionerDeps {
        load_stt: Some(Arc::new({
            let gate = Arc::clone(&gate);
            let report = Arc::clone(&report);
            let attempts = Arc::clone(&attempts);
            move |_model, progress| {
                attempts.fetch_add(1, Ordering::SeqCst);
                if attempts.load(Ordering::SeqCst) == 1 {
                    *report.lock().unwrap() = Some(progress);
                    let gate = Arc::clone(&gate);
                    Box::pin(async move {
                        let _ = gate.acquire().await;
                        Err("network down".to_owned())
                    })
                } else {
                    Box::pin(async { Ok(()) })
                }
            }
        })),
        warm_tts: Some(Arc::new(|_| Box::pin(async { Ok(()) }))),
        is_stt_cached: Some(Arc::new(|_| false)),
        is_tts_cached: Some(Arc::new(|_| false)),
        tts_target: None,
    };
    let provisioner = VoiceProvisioner::new("data", deps);
    assert_eq!(
        provisioner.snapshot().stt,
        kou::voice::provisioning::LocalModelStatus {
            state: kou::voice::provisioning::LocalModelState::Idle,
            progress: None,
            queued: None,
            model: Some(kou::voice::asr_local::DEFAULT_STT_MODEL.to_owned()),
            error: None,
        }
    );
    let task = {
        let provisioner = provisioner.clone();
        tokio::spawn(async move {
            provisioner
                .ensure_stt(
                    kou::voice::cohere_release::COHERE_BIG_MODEL,
                    EnsureSttOptions::default(),
                )
                .await;
        })
    };
    wait_until(|| report.lock().unwrap().is_some()).await;
    let callback = report.lock().unwrap().clone().unwrap();
    callback(0.42);
    let status = provisioner.snapshot().stt;
    assert_eq!(
        status.state,
        kou::voice::provisioning::LocalModelState::Downloading
    );
    assert_eq!(status.progress, Some(0.42));
    assert_eq!(
        status.model.as_deref(),
        Some(kou::voice::cohere_release::COHERE_BIG_MODEL)
    );
    gate.add_permits(1);
    task.await.unwrap();
    let failed = provisioner.snapshot().stt;
    assert_eq!(
        failed.state,
        kou::voice::provisioning::LocalModelState::Error
    );
    assert_eq!(failed.error.as_deref(), Some("network down"));
    assert_eq!(
        provisioner.status_for_stt(None).state,
        kou::voice::provisioning::LocalModelState::Error
    );
    assert_eq!(
        provisioner
            .status_for_stt(Some("Xenova/whisper-small"))
            .model
            .as_deref(),
        Some(kou::voice::cohere_release::COHERE_NANO_MODEL)
    );
    provisioner
        .ensure_stt(
            kou::voice::cohere_release::COHERE_BIG_MODEL,
            EnsureSttOptions::default(),
        )
        .await;
    assert_eq!(
        provisioner.snapshot().stt.state,
        kou::voice::provisioning::LocalModelState::Ready
    );
    assert_eq!(attempts.load(Ordering::SeqCst), 2);

    let loaded = Arc::new(Mutex::new(Vec::new()));
    let tts_loads = Arc::new(AtomicU64::new(0));
    let cached = VoiceProvisioner::new(
        "data",
        VoiceProvisionerDeps {
            load_stt: Some(Arc::new({
                let loaded = Arc::clone(&loaded);
                move |model, _| {
                    loaded.lock().unwrap().push(model);
                    Box::pin(async { Ok(()) })
                }
            })),
            warm_tts: Some(Arc::new({
                let tts_loads = Arc::clone(&tts_loads);
                move |_| {
                    tts_loads.fetch_add(1, Ordering::SeqCst);
                    Box::pin(async { Ok(()) })
                }
            })),
            is_stt_cached: Some(Arc::new(|model| {
                model == kou::voice::cohere_release::COHERE_NANO_MODEL
            })),
            is_tts_cached: Some(Arc::new(|_| true)),
            tts_target: None,
        },
    );
    cached.start(StartOptions {
        stt_model: Some(kou::voice::cohere_release::COHERE_BIG_MODEL.to_owned()),
        tts: None,
    });
    wait_until(|| cached.snapshot().stt.state == kou::voice::provisioning::LocalModelState::Ready)
        .await;
    assert_eq!(
        cached
            .status_for_stt(Some(kou::voice::cohere_release::COHERE_NANO_MODEL))
            .state,
        kou::voice::provisioning::LocalModelState::Ready
    );
    assert_eq!(
        cached.snapshot().tts,
        kou::voice::provisioning::LocalModelStatus {
            state: kou::voice::provisioning::LocalModelState::Ready,
            progress: None,
            queued: None,
            model: Some("phonon".to_owned()),
            error: None,
        }
    );
    assert_eq!(
        loaded.lock().unwrap().as_slice(),
        [kou::voice::cohere_release::COHERE_BIG_MODEL]
    );
    assert_eq!(tts_loads.load(Ordering::SeqCst), 0);
    let prepared = cached.prepare(VoicePrepareOptions {
        stt_model: Some(kou::voice::cohere_release::COHERE_NANO_MODEL.to_owned()),
        tts: Some(true),
    });
    assert_eq!(
        prepared.stt.state,
        kou::voice::provisioning::LocalModelState::Ready
    );
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert_eq!(loaded.lock().unwrap().len(), 1);
    assert_eq!(tts_loads.load(Ordering::SeqCst), 0);
}

async fn wait_until(mut condition: impl FnMut() -> bool) {
    for _ in 0..400 {
        if condition() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("condition not reached");
}

#[tokio::test]
async fn provisioning_runs_ordered_downloads_and_skips_a_requested_model() {
    let started = Arc::new(Mutex::new(Vec::<String>::new()));
    let gates: Arc<Mutex<HashMap<String, watch::Sender<bool>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let make_load = {
        let started = Arc::clone(&started);
        let gates = Arc::clone(&gates);
        move |name: String| -> BoxFuture<'static, Result<(), String>> {
            let (sender, mut receiver) = watch::channel(false);
            gates.lock().unwrap().insert(name.clone(), sender);
            started.lock().unwrap().push(name.clone());
            Box::pin(async move {
                let _ = receiver.changed().await;
                if name == "tts" {
                    Err("network down".to_owned())
                } else {
                    Ok(())
                }
            })
        }
    };
    let load_stt = {
        let make_load = make_load.clone();
        Arc::new(move |model: String, _progress: ProgressCallback| {
            let name = if model == kou::voice::cohere_release::COHERE_BIG_MODEL {
                "chosen"
            } else {
                "stt"
            };
            make_load(name.to_owned())
        }) as kou::voice::provisioning::LoadSttFn
    };
    let warm_tts = {
        let make_load = make_load.clone();
        Arc::new(move |_target| make_load("tts".to_owned())) as kou::voice::provisioning::WarmTtsFn
    };
    let provisioner = VoiceProvisioner::new(
        "data",
        VoiceProvisionerDeps {
            load_stt: Some(load_stt),
            warm_tts: Some(warm_tts),
            is_stt_cached: Some(Arc::new(|_| false)),
            is_tts_cached: Some(Arc::new(|_| false)),
            tts_target: None,
        },
    );
    provisioner.start(StartOptions::default());
    wait_until(|| started.lock().unwrap().len() == 1).await;
    assert_eq!(started.lock().unwrap().as_slice(), ["tts"]);
    let snapshot = provisioner.snapshot();
    assert_eq!(
        snapshot.tts.state,
        kou::voice::provisioning::LocalModelState::Downloading
    );
    assert_eq!(snapshot.stt.queued, Some(true));
    let chosen_handle = {
        let provisioner = provisioner.clone();
        tokio::spawn(async move {
            provisioner
                .ensure_stt(
                    kou::voice::cohere_release::COHERE_BIG_MODEL,
                    EnsureSttOptions::default(),
                )
                .await;
        })
    };
    wait_until(|| started.lock().unwrap().len() == 2).await;
    assert_eq!(started.lock().unwrap().as_slice(), ["tts", "chosen"]);
    let embed_started = {
        let started = Arc::clone(&started);
        let gates = Arc::clone(&gates);
        tokio::spawn(async move {
            download_in_order(DownloadKind::Embedder, move || {
                let (sender, mut receiver) = watch::channel(false);
                gates.lock().unwrap().insert("embedder".to_owned(), sender);
                started.lock().unwrap().push("embedder".to_owned());
                Box::pin(async move {
                    let _ = receiver.changed().await;
                    Ok(())
                })
            })
            .await
            .unwrap()
        })
    };
    let rerank_started = {
        let started = Arc::clone(&started);
        let gates = Arc::clone(&gates);
        tokio::spawn(async move {
            download_in_order(DownloadKind::Reranker, move || {
                let (sender, mut receiver) = watch::channel(false);
                gates.lock().unwrap().insert("reranker".to_owned(), sender);
                started.lock().unwrap().push("reranker".to_owned());
                Box::pin(async move {
                    let _ = receiver.changed().await;
                    Ok(())
                })
            })
            .await
            .unwrap()
        })
    };
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert_eq!(started.lock().unwrap().as_slice(), ["tts", "chosen"]);
    gates.lock().unwrap().get("tts").unwrap().send_replace(true);
    wait_until(|| started.lock().unwrap().iter().any(|entry| entry == "stt")).await;
    gates
        .lock()
        .unwrap()
        .get("chosen")
        .unwrap()
        .send_replace(true);
    chosen_handle.await.unwrap();
    gates.lock().unwrap().get("stt").unwrap().send_replace(true);
    wait_until(|| {
        started
            .lock()
            .unwrap()
            .iter()
            .any(|entry| entry == "embedder")
    })
    .await;
    gates
        .lock()
        .unwrap()
        .get("embedder")
        .unwrap()
        .send_replace(true);
    embed_started.await.unwrap();
    wait_until(|| {
        started
            .lock()
            .unwrap()
            .iter()
            .any(|entry| entry == "reranker")
    })
    .await;
    gates
        .lock()
        .unwrap()
        .get("reranker")
        .unwrap()
        .send_replace(true);
    rerank_started.await.unwrap();
    assert_eq!(
        started.lock().unwrap().as_slice(),
        ["tts", "chosen", "stt", "embedder", "reranker"]
    );
    assert_eq!(
        provisioner.snapshot().tts.state,
        kou::voice::provisioning::LocalModelState::Error
    );
}

#[tokio::test]
async fn provisioning_tracks_the_selected_tts_target() {
    let target = Arc::new(Mutex::new(PhononTarget {
        language: "en".to_owned(),
        voice: String::new(),
    }));
    let warmed = Arc::new(Mutex::new(Vec::<PhononTarget>::new()));
    let provisioner = VoiceProvisioner::new(
        "data",
        VoiceProvisionerDeps {
            load_stt: Some(Arc::new(|_, _| Box::pin(async { Ok(()) }))),
            warm_tts: Some(Arc::new({
                let warmed = Arc::clone(&warmed);
                move |target: PhononTarget| {
                    warmed.lock().unwrap().push(target);
                    Box::pin(async { Ok(()) })
                }
            })),
            is_stt_cached: Some(Arc::new(|_| true)),
            is_tts_cached: Some(Arc::new(|_| false)),
            tts_target: Some(Arc::new({
                let target = Arc::clone(&target);
                move || target.lock().unwrap().clone()
            })),
        },
    );
    provisioner.ensure_tts(EnsureTtsOptions::default()).await;
    *target.lock().unwrap() = PhononTarget {
        language: "es".to_owned(),
        voice: "Noa".to_owned(),
    };
    provisioner.ensure_tts(EnsureTtsOptions::default()).await;
    provisioner.ensure_tts(EnsureTtsOptions::default()).await;
    let warmed = warmed.lock().unwrap().clone();
    assert_eq!(
        warmed,
        vec![
            PhononTarget {
                language: "en".to_owned(),
                voice: String::new()
            },
            PhononTarget {
                language: "es".to_owned(),
                voice: "Noa".to_owned()
            }
        ]
    );
}

struct FakeDesktop {
    available: bool,
    foreground: Option<u64>,
    focused: Arc<Mutex<Vec<u64>>>,
    pasted: Arc<Mutex<Vec<(u64, String)>>>,
    delay: Duration,
    fail_focus: Option<u64>,
}

impl DesktopInput for FakeDesktop {
    fn is_available(&self) -> bool {
        self.available
    }

    fn foreground_window(&self) -> Option<u64> {
        self.foreground
    }

    fn focus_window<'a>(&'a self, window: u64) -> VoiceFuture<'a, bool> {
        self.focused.lock().unwrap().push(window);
        let focused = self.fail_focus != Some(window);
        Box::pin(async move { focused })
    }

    fn paste_text<'a>(
        &'a self,
        window: u64,
        text: &'a str,
        signal: Option<&'a AbortSignal>,
    ) -> VoiceFuture<'a, Result<(), String>> {
        let pasted = Arc::clone(&self.pasted);
        let delay = self.delay;
        let text = text.to_owned();
        Box::pin(async move {
            if let Some(signal) = signal {
                signal.throw_if_aborted()?;
            }
            tokio::time::sleep(delay).await;
            pasted.lock().unwrap().push((window, text));
            Ok(())
        })
    }
}

#[tokio::test]
async fn dictation_parses_protocol_transcribes_and_types_text() {
    let parsed: DictationTranscribeRequest =
        serde_json::from_str(r#"{"audioBase64":"AQ==","filename":"a.wav","preview":true}"#)
            .unwrap();
    assert_eq!(parsed.audio_base64, "AQ==");
    assert_eq!(parsed.filename.as_deref(), Some("a.wav"));
    assert_eq!(parsed.preview, Some(true));
    assert!(
        serde_json::from_str::<DictationTranscribeRequest>(
            r#"{"audioBase64":"AQ==","extra":true}"#
        )
        .is_err()
    );
    assert!(serde_json::from_str::<DictationTranscribeRequest>(r#"{"filename":"a.wav"}"#).is_err());
    let focus: DictationFocusRequest = serde_json::from_str(r#"{"window":4242}"#).unwrap();
    assert_eq!(focus.window, 4242);
    assert!(serde_json::from_str::<DictationFocusRequest>(r#"{"window":0}"#).is_err());
    assert!(serde_json::from_str::<DictationFocusRequest>(r#"{"window":"x"}"#).is_err());
    assert!(serde_json::from_str::<DictationFocusRequest>(r#"{"window":1,"extra":true}"#).is_err());
    let typed: DictationTypeRequest =
        serde_json::from_str(r#"{"text":"hola","continuation":true,"window":4242}"#).unwrap();
    assert_eq!(typed.window, Some(4242));
    assert!(serde_json::from_str::<DictationTypeRequest>(r#"{"text":"hola","window":0}"#).is_err());
    assert!(serde_json::from_str::<DictationTypeRequest>(r#"{"text":"hola","extra":1}"#).is_err());

    assert_eq!(decode_audio_base64("AQ==").unwrap(), vec![1]);
    assert_eq!(
        decode_audio_base64("   ").unwrap_err(),
        "audioBase64 is required"
    );
    assert_eq!(
        decode_audio_base64("====").unwrap_err(),
        "audioBase64 is empty"
    );
    assert_eq!(
        clean_dictation_text("  hola\r\n\tmundo  \u{0000} bien \u{0007} "),
        "hola mundo bien"
    );
    assert_eq!(clean_dictation_text(" \n\t "), "");

    let desktop = Arc::new(FakeDesktop {
        available: true,
        foreground: Some(4242),
        focused: Arc::new(Mutex::new(Vec::new())),
        pasted: Arc::new(Mutex::new(Vec::new())),
        delay: Duration::ZERO,
        fail_focus: Some(1),
    });
    let runtime_calls = Arc::new(AtomicU64::new(0));
    let transcribe_calls = Arc::new(Mutex::new(Vec::<(String, TranscribeOpts)>::new()));
    let prepared = Arc::new(AtomicU64::new(0));
    let released = Arc::new(AtomicU64::new(0));
    let handlers = DictationHandlers::new(DictationDeps {
        stt_runtime: Arc::new({
            let runtime_calls = Arc::clone(&runtime_calls);
            move || {
                runtime_calls.fetch_add(1, Ordering::SeqCst);
                TranscribeRuntimeSettings {
                    provider: Some(SttProvider::Local),
                    language: Some("es".to_owned()),
                    ..TranscribeRuntimeSettings::default()
                }
            }
        }),
        transcribe: Some(Arc::new({
            let transcribe_calls = Arc::clone(&transcribe_calls);
            move |audio, opts| {
                transcribe_calls
                    .lock()
                    .unwrap()
                    .push((String::from_utf8_lossy(&audio).into_owned(), opts));
                Box::pin(async move {
                    Ok(TranscribeResult::Ok {
                        text: "  hola\r\nmundo  ".to_owned(),
                        provider: Some("local".to_owned()),
                    })
                })
            }
        })),
        desktop: Some(desktop.clone()),
        insert_limit_ms: None,
        on_prepare: Some(Arc::new({
            let prepared = Arc::clone(&prepared);
            move || {
                prepared.fetch_add(1, Ordering::SeqCst);
            }
        })),
        on_release: Some(Arc::new({
            let released = Arc::clone(&released);
            move || {
                released.fetch_add(1, Ordering::SeqCst);
            }
        })),
    });

    assert_eq!(handlers.prepare(), json!({"ok": true}));
    assert_eq!(handlers.release(), json!({"ok": true}));
    assert_eq!(
        (
            prepared.load(Ordering::SeqCst),
            released.load(Ordering::SeqCst)
        ),
        (1, 1)
    );

    let transcribed = handlers
        .transcribe(
            vec![1, 2],
            "live.wav",
            DictationTranscribeOptions::default(),
        )
        .await;
    assert_eq!(
        serde_json::to_value(&transcribed).unwrap(),
        json!({"ok": true, "text": "hola mundo"})
    );
    {
        let calls = transcribe_calls.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "\u{1}\u{2}");
        assert_eq!(calls[0].1.filename.as_deref(), Some("live.wav"));
        assert_eq!(calls[0].1.fallback, None);
        assert_eq!(calls[0].1.language.as_deref(), Some("es"));
    }
    handlers
        .transcribe(
            vec![3],
            "preview.wav",
            DictationTranscribeOptions {
                preview: true,
                signal: None,
            },
        )
        .await;
    assert_eq!(transcribe_calls.lock().unwrap()[1].1.fallback, Some(false));

    let remote_handlers = DictationHandlers::new(DictationDeps {
        stt_runtime: Arc::new(|| TranscribeRuntimeSettings {
            provider: Some(SttProvider::Openai),
            ..TranscribeRuntimeSettings::default()
        }),
        transcribe: None,
        desktop: Some(desktop.clone()),
        insert_limit_ms: None,
        on_prepare: None,
        on_release: None,
    });
    let preview_failure = remote_handlers
        .transcribe(
            vec![1],
            "preview.wav",
            DictationTranscribeOptions {
                preview: true,
                signal: None,
            },
        )
        .await;
    assert_eq!(
        preview_failure,
        kou::voice::dictation::DictationTranscribeResult::Failed {
            error: "live preview needs the local model".to_owned()
        }
    );

    assert_eq!(handlers.foreground(), Some(4242));
    assert!(handlers.focus(4242).await);
    assert!(!handlers.focus(1).await);
    assert_eq!(focus_result_json(true), json!({"ok": true}));
    assert_eq!(
        focus_result_json(false),
        json!({"ok": false, "error": "could not focus the target window"})
    );

    let typed = handlers
        .type_text(
            "  hola\r\nmundo ",
            DictationTypeOptions {
                continuation: false,
                window: Some(4242),
                signal: None,
            },
        )
        .await;
    assert_eq!(
        serde_json::to_value(&typed).unwrap(),
        json!({"ok": true, "text": "hola mundo"})
    );
    let continuation = handlers
        .type_text(
            "hola",
            DictationTypeOptions {
                continuation: true,
                window: Some(4242),
                signal: None,
            },
        )
        .await;
    assert_eq!(
        continuation,
        DictationTypeResult::Ok {
            text: "hola".to_owned()
        }
    );
    {
        let pasted = desktop.pasted.lock().unwrap();
        assert_eq!(pasted.len(), 2);
        assert_eq!(pasted[0], (4242, "hola mundo".to_owned()));
        assert_eq!(pasted[1], (4242, " hola".to_owned()));
    }
    assert_eq!(
        desktop.focused.lock().unwrap().as_slice(),
        [4242, 1, 4242, 4242]
    );

    let focus_failure = handlers
        .type_text(
            "hola",
            DictationTypeOptions {
                continuation: false,
                window: Some(1),
                signal: None,
            },
        )
        .await;
    assert_eq!(
        focus_failure,
        DictationTypeResult::Failed {
            error: "could not focus the target window".to_owned()
        }
    );
    let empty = handlers
        .type_text(" \n ", DictationTypeOptions::default())
        .await;
    assert_eq!(
        empty,
        DictationTypeResult::Failed {
            error: "no speech was recognized".to_owned()
        }
    );
    let aborted = AbortSignal::new();
    aborted.abort();
    let aborted_result = handlers
        .type_text(
            "hola",
            DictationTypeOptions {
                continuation: false,
                window: None,
                signal: Some(aborted),
            },
        )
        .await;
    assert_eq!(
        aborted_result,
        DictationTypeResult::Failed {
            error: "The operation was aborted".to_owned()
        }
    );

    let slow_desktop = Arc::new(FakeDesktop {
        available: true,
        foreground: Some(7),
        focused: Arc::new(Mutex::new(Vec::new())),
        pasted: Arc::new(Mutex::new(Vec::new())),
        delay: Duration::from_millis(200),
        fail_focus: None,
    });
    let slow_handlers = DictationHandlers::new(DictationDeps {
        stt_runtime: Arc::new(TranscribeRuntimeSettings::default),
        transcribe: None,
        desktop: Some(slow_desktop),
        insert_limit_ms: Some(30),
        on_prepare: None,
        on_release: None,
    });
    let slow = slow_handlers
        .type_text("hola", DictationTypeOptions::default())
        .await;
    assert_eq!(
        slow,
        DictationTypeResult::Failed {
            error: "inserting the text took too long".to_owned()
        }
    );
    let unavailable = DictationHandlers::new(DictationDeps {
        stt_runtime: Arc::new(TranscribeRuntimeSettings::default),
        transcribe: None,
        desktop: Some(Arc::new(FakeDesktop {
            available: false,
            foreground: None,
            focused: Arc::new(Mutex::new(Vec::new())),
            pasted: Arc::new(Mutex::new(Vec::new())),
            delay: Duration::ZERO,
            fail_focus: None,
        })),
        insert_limit_ms: None,
        on_prepare: None,
        on_release: None,
    });
    assert_eq!(unavailable.foreground(), None);
    assert!(!unavailable.focus(1).await);
    assert_eq!(
        unavailable
            .type_text("hola", DictationTypeOptions::default())
            .await,
        DictationTypeResult::Failed {
            error: "desktop input is not available on this instance".to_owned()
        }
    );
}

#[tokio::test]
async fn voice_api_merges_drafts_and_runs_single_provider_tests() {
    let base = VoiceSettings {
        provider: "phonon".to_owned(),
        voice: "Zoey".to_owned(),
        language: "en".to_owned(),
        speed: 1.0,
        openai: kou::voice::settings::OpenAiVoiceSettings {
            base_url: "https://saved.example.test/v1".to_owned(),
            api_key: "saved-key".to_owned(),
            model: "tts-1".to_owned(),
            voice: "alloy".to_owned(),
            format: kou::config::VoiceFormat::Mp3,
        },
        ..default_voice_settings()
    };
    let merged = merge_voice_test_settings(
        &base,
        &json!({
            "provider": "openai",
            "voice": "Micah",
            "language": "es",
            "speed": 1.8,
            "openai": {
                "baseUrl": "https://draft.example.test",
                "model": "gpt-4o-mini-tts",
                "voice": "nova",
                "format": "wav"
            }
        }),
    );
    assert_eq!(
        (
            merged.provider.as_str(),
            merged.voice.as_str(),
            merged.language.as_str(),
            merged.speed,
            merged.openai.base_url.as_str(),
            merged.openai.api_key.as_str(),
            merged.openai.model.as_str(),
            merged.openai.voice.as_str(),
            merged.openai.format
        ),
        (
            "openai",
            "Micah",
            "es",
            1.8,
            "https://draft.example.test",
            "saved-key",
            "gpt-4o-mini-tts",
            "nova",
            kou::config::VoiceFormat::Wav
        )
    );
    let cleared = merge_voice_test_settings(&base, &json!({"speed": 99, "openai": {"apiKey": ""}}));
    assert_eq!(
        (
            cleared.speed,
            cleared.openai.api_key.as_str(),
            cleared.provider.as_str()
        ),
        (3.0, "", "phonon")
    );

    let stt_base = TranscribeRuntimeSettings {
        provider: Some(SttProvider::Auto),
        language: Some("es".to_owned()),
        model: Some("whisper-1".to_owned()),
        base_url: Some("https://old.example.test/v1".to_owned()),
        api_key: Some("saved-stt-key".to_owned()),
        likely_language: None,
    };
    let kept = merge_stt_test_settings(
        &stt_base,
        &json!({"provider": "openai", "baseUrl": "https://new.example.test/v1", "model": "whisper-1"}),
    );
    assert_eq!(
        (
            kept.provider,
            kept.language.as_deref(),
            kept.base_url.as_deref(),
            kept.api_key.as_deref()
        ),
        (
            Some(SttProvider::Openai),
            Some("es"),
            Some("https://new.example.test/v1"),
            Some("saved-stt-key")
        )
    );
    assert_eq!(
        merge_stt_test_settings(&stt_base, &json!({"apiKey": ""}))
            .api_key
            .as_deref(),
        Some("")
    );
    assert_eq!(
        merge_stt_test_settings(&stt_base, &json!({"provider": "bogus"})).provider,
        Some(SttProvider::Auto)
    );

    let data_dir = tempfile::TempDir::new().unwrap();
    let speak_calls = Arc::new(Mutex::new(Vec::new()));
    let transcribe_calls = Arc::new(Mutex::new(Vec::new()));
    let stt_base_for_handler = stt_base.clone();
    let handlers = create_voice_handlers(VoiceHandlersDeps {
        data_dir: data_dir.path().to_path_buf(),
        voice_settings: Arc::new({
            let base = base.clone();
            move || base.clone()
        }),
        stt_settings: Arc::new(move || stt_base_for_handler.clone()),
        models: Arc::new(|| kou::voice::provisioning::VoiceModelsStatus {
            stt: kou::voice::provisioning::LocalModelStatus {
                state: kou::voice::provisioning::LocalModelState::Downloading,
                progress: Some(0.2),
                queued: None,
                model: Some(kou::voice::cohere_release::COHERE_NANO_MODEL.to_owned()),
                error: None,
            },
            tts: kou::voice::provisioning::LocalModelStatus {
                state: kou::voice::provisioning::LocalModelState::Idle,
                progress: None,
                queued: None,
                model: Some("phonon".to_owned()),
                error: None,
            },
        }),
        prepare: None,
        run_speak: Some(Arc::new({
            let speak_calls = Arc::clone(&speak_calls);
            move |text, settings, dir| {
                speak_calls.lock().unwrap().push((text, settings, dir));
                Box::pin(async move {
                    Ok(kou::voice::speak::SpeechAudio {
                        audio: vec![1, 2, 3],
                        format: kou::config::VoiceFormat::Mp3,
                    })
                })
            }
        })),
        run_transcribe: Some(Arc::new({
            let transcribe_calls = Arc::clone(&transcribe_calls);
            move |_audio, opts| {
                let fallback = opts.fallback;
                let provider = opts.provider;
                let filename = opts.filename.clone();
                transcribe_calls
                    .lock()
                    .unwrap()
                    .push((provider, fallback, filename));
                Box::pin(async move {
                    Ok(TranscribeResult::Ok {
                        text: "hola".to_owned(),
                        provider: Some("openai".to_owned()),
                    })
                })
            }
        })),
    });
    let spoken = handlers
        .test_speak(
            "  hello  ",
            &json!({"provider": "openai", "openai": {"baseUrl": "https://draft.example.test/v1", "model": "tts-1", "voice": "nova"}}),
        )
        .await;
    assert_eq!(
        spoken,
        VoiceTestResult::Ok {
            audio: vec![1, 2, 3],
            format: kou::config::VoiceFormat::Mp3
        }
    );
    {
        let calls = speak_calls.lock().unwrap();
        assert_eq!(calls[0].0, "hello");
        assert_eq!(calls[0].1.provider, "openai");
        assert_eq!(calls[0].1.openai.api_key, "saved-key");
        assert_eq!(calls[0].1.openai.voice, "nova");
        assert_eq!(calls[0].2, data_dir.path());
    }
    let tested = handlers
        .test_transcribe(
            &[1, 2],
            "sample.wav",
            &json!({"provider": "openai", "baseUrl": "https://api.example.test/v1", "model": "whisper-1"}),
        )
        .await;
    assert_eq!(
        serde_json::to_value(&tested).unwrap(),
        json!({"ok": true, "text": "hola", "provider": "openai"})
    );
    let calls = transcribe_calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1);
    assert_eq!(
        (calls[0].0, calls[0].1, calls[0].2.as_deref()),
        (Some(SttProvider::Openai), Some(false), Some("sample.wav"))
    );
    let empty = handlers.test_transcribe(&[], "a.wav", &json!({})).await;
    assert!(
        matches!(empty, kou::voice::voice_api::TranscribeTestResult::Failed { ref error } if error.contains("empty audio"))
    );
    let empty_speak = handlers.test_speak("   ", &json!({})).await;
    assert!(
        matches!(empty_speak, VoiceTestResult::Failed { ref error } if error.contains("nothing to pronounce"))
    );
    let prepared = handlers.prepare_request(VoicePrepareRequest {
        stt_model: None,
        tts: None,
    });
    assert_eq!(
        prepared.stt.state,
        kou::voice::provisioning::LocalModelState::Downloading
    );
}

struct FakeWorker {
    closed: AtomicBool,
    events: Arc<Mutex<Vec<String>>>,
}

impl kou::voice::phonon_process::PhononWorker for FakeWorker {
    fn wait_ready(&self) -> VoiceFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }

    fn synthesize<'a>(
        &'a self,
        text: &'a str,
        output: &'a Path,
    ) -> VoiceFuture<'a, Result<(), String>> {
        let events = Arc::clone(&self.events);
        let text = text.to_owned();
        let output = output.to_path_buf();
        Box::pin(async move {
            events.lock().unwrap().push(format!("worker:{text}"));
            if text == "poison" {
                return Err("poisoned".to_owned());
            }
            tokio::fs::write(output, b"audio")
                .await
                .map_err(|error| error.to_string())?;
            Ok(())
        })
    }

    fn retire(&self) {
        self.events.lock().unwrap().push("retire".to_owned());
    }

    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.events.lock().unwrap().push("close".to_owned());
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }
}

#[tokio::test]
async fn resident_phonon_reuses_workers_retries_and_falls_back() {
    let dir = tempfile::TempDir::new().unwrap();
    let events = Arc::new(Mutex::new(Vec::new()));
    let install_events = Arc::clone(&events);
    let single_events = Arc::clone(&events);
    let start_events = Arc::clone(&events);
    let resident = Arc::new(ResidentPhonon::new(ResidentDeps {
        install: Some(Arc::new(move |_, _| {
            install_events.lock().unwrap().push("install".to_owned());
            Box::pin(async { Ok(PathBuf::new()) })
        })),
        single: Some(Arc::new(move |request: PhononRequest| {
            single_events
                .lock()
                .unwrap()
                .push(format!("single:{}", request.text));
            Box::pin(async move {
                Ok(PhononOutcome {
                    voice: request.voice.clone(),
                })
            })
        })),
        start: Some(Arc::new(move |_args| {
            start_events.lock().unwrap().push("start".to_owned());
            Ok(Arc::new(FakeWorker {
                closed: AtomicBool::new(false),
                events: Arc::clone(&start_events),
            }))
        })),
    }));
    let request = |text: &str| PhononRequest {
        data_dir: dir.path().to_path_buf(),
        language: "es".to_owned(),
        voice: "Noa".to_owned(),
        text: text.to_owned(),
        speed: 1.0,
        output: dir.path().join(format!("{text}.wav")),
    };
    let hold = resident.hold();
    let first = resident.run(request("one")).await.unwrap();
    assert_eq!(first.voice, "Noa");
    assert_eq!(std::fs::read(dir.path().join("one.wav")).unwrap(), b"audio");
    let poison = resident.run(request("poison")).await.unwrap();
    assert_eq!(poison.voice, "Noa");
    let two = resident.run(request("two")).await.unwrap();
    assert_eq!(two.voice, "Noa");
    let long_text = "x".repeat(501);
    resident.run_aside(request(&long_text)).await.unwrap();
    let recorded = events.lock().unwrap().clone();
    assert_eq!(recorded.iter().filter(|event| *event == "start").count(), 1);
    assert_eq!(
        recorded
            .iter()
            .filter(|event| *event == "worker:poison")
            .count(),
        2
    );
    assert!(recorded.contains(&"single:poison".to_owned()));
    assert!(recorded.contains(&format!("single:{long_text}")));
    hold();
    assert!(recorded_at_least(&events, "close"));
}

fn recorded_at_least(events: &Arc<Mutex<Vec<String>>>, name: &str) -> bool {
    events.lock().unwrap().iter().any(|event| event == name)
}

#[test]
fn speak_settings_types_and_tool_schema_match_contract() {
    assert_eq!(kou::voice::speak::DEFAULT_SPEECH_LANGUAGE, "en");
    assert_eq!(kou::voice::speak::DEFAULT_PHONON_VOICE, "");
    let tool = SpeakTool::new(SpeakToolDeps {
        data_dir: "data".into(),
        settings: None,
        phonon: None,
        http: None,
        command_timeout_ms: None,
    })
    .unwrap();
    let schema = tool.parameters();
    assert_eq!(schema["properties"]["text"]["maxLength"], 5000);
    assert_eq!(schema["properties"]["voice"]["maxLength"], 200);
    assert!(
        schema["properties"]["provider"]["description"]
            .as_str()
            .unwrap()
            .contains("phonon, openai")
    );
    assert!(tool.description().contains("Synthesizes text to speech"));
}
