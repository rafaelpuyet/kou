// Live settings round-trip, validation and migration; model capabilities, custom models and
// profile resolution; profile health probes and routine retry persistence.
use std::collections::BTreeMap;
use std::fs;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use kou::app::models::capabilities::ModelCapabilities;
use kou::app::models::{
    CapabilitySource, ModelsSubsystem, ProfileHealth, add_custom_model, custom_models,
    forget_custom_models, forget_provider_capabilities, load_context_windows,
    load_model_capabilities, remove_custom_model, save_context_window, save_model_capabilities,
};
use kou::app::settings::store::{
    VoiceChoice, VoiceEngineChoice, VoiceOpenAiChoice, read_search_choice, read_stt_choice,
    read_tuning_choice, read_voice_choice, write_search_choice, write_stt_choice,
    write_tuning_choice, write_voice_choice,
};
use kou::app::settings::{
    MemoryChoice, MemoryEmbedderSnapshot, MemoryRerankerSnapshot, SearchChoice, SettingsDeps,
    SttChoice, VoiceRuntimeSettings, apply_settings, read_settings,
};
use kou::config::Config;
use kou::config::model_profiles::{ModelProfile, ModelTarget};
use kou::routine::{RoutinePhase, RoutineSession, begin_routine_session, latest_routine_session};
use tempfile::TempDir;

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}

#[test]
fn settings_files_round_trip_migrate_legacy_voice_and_back_up_invalid_json() {
    let dir = TempDir::new().unwrap();
    let data = dir.path();
    fs::write(
        data.join("voice.json"),
        r#"{"provider":"supertonic","voice":"F2","speed":2.2,"openai":{"apiKey":"sk-secret"}}"#,
    )
    .unwrap();
    let migrated = read_voice_choice(data);
    assert_eq!(migrated.provider.as_deref(), Some("phonon"));
    assert_eq!(migrated.voice.as_deref(), Some(""));
    assert_eq!(migrated.speed, Some(1.0));
    assert!(
        data.join("voice.json.bak").exists(),
        "legacy voice backup kept"
    );
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(
            &fs::read_to_string(data.join("voice.json")).unwrap()
        )
        .unwrap()["provider"],
        "phonon"
    );

    let mut providers = BTreeMap::new();
    providers.insert(
        "piper".to_owned(),
        VoiceEngineChoice {
            command: "piper".to_owned(),
            args: vec!["--output".to_owned(), "{output}".to_owned()],
            format: "wav".to_owned(),
        },
    );
    write_voice_choice(
        data,
        &VoiceChoice {
            provider: Some("piper".to_owned()),
            voice: Some("es_ES".to_owned()),
            language: Some("es".to_owned()),
            speed: Some(1.1),
            providers: Some(providers),
            openai: Some(VoiceOpenAiChoice {
                base_url: Some("https://api.example.test/v1".to_owned()),
                api_key: Some("sk-voice".to_owned()),
                model: Some("tts-1".to_owned()),
                voice: Some("nova".to_owned()),
                format: Some("wav".to_owned()),
            }),
        },
    );
    let voice = read_voice_choice(data);
    assert_eq!(voice.provider.as_deref(), Some("piper"));
    assert_eq!(voice.language.as_deref(), Some("es"));
    assert_eq!(voice.providers.as_ref().unwrap().len(), 1);
    assert_eq!(
        voice.openai.as_ref().unwrap().api_key.as_deref(),
        Some("sk-voice")
    );

    write_voice_choice(
        data,
        &VoiceChoice {
            openai: Some(VoiceOpenAiChoice {
                api_key: Some(String::new()),
                ..VoiceOpenAiChoice::default()
            }),
            ..VoiceChoice::default()
        },
    );
    assert!(
        read_voice_choice(data)
            .openai
            .as_ref()
            .unwrap()
            .api_key
            .is_none()
    );
    assert_eq!(
        read_voice_choice(data)
            .openai
            .as_ref()
            .unwrap()
            .model
            .as_deref(),
        Some("tts-1")
    );

    write_stt_choice(
        data,
        &SttChoice {
            provider: Some("openai".to_owned()),
            language: Some("en".to_owned()),
            model: Some("whisper-1".to_owned()),
            base_url: Some("https://api.example.test/v1".to_owned()),
            api_key: Some("sk-stt".to_owned()),
        },
    );
    assert_eq!(read_stt_choice(data).api_key.as_deref(), Some("sk-stt"));
    write_stt_choice(
        data,
        &SttChoice {
            api_key: Some(String::new()),
            ..SttChoice::default()
        },
    );
    let stt = read_stt_choice(data);
    assert!(stt.api_key.is_none());
    assert_eq!(stt.model.as_deref(), Some("whisper-1"));

    write_tuning_choice(
        data,
        &kou::app::settings::TuningChoice {
            compaction_threshold: Some(0.65),
            context_window: Some(Some(128_000)),
        },
    );
    let tuning = read_tuning_choice(data);
    assert_eq!(tuning.compaction_threshold, Some(0.65));
    assert_eq!(tuning.context_window, Some(Some(128_000)));
    write_tuning_choice(
        data,
        &kou::app::settings::TuningChoice {
            context_window: Some(None),
            ..kou::app::settings::TuningChoice::default()
        },
    );
    assert_eq!(read_tuning_choice(data).context_window, Some(None));

    let search = SearchChoice {
        embedder: Some(kou::app::settings::EmbedderChoice {
            provider: Some("http".to_owned()),
            base_url: Some("https://embed.example.test/v1".to_owned()),
            model: Some("embed-1".to_owned()),
            api_key: Some("sk-embed".to_owned()),
        }),
        ..SearchChoice::default()
    };
    write_search_choice(data, &search);
    let merged = read_search_choice(data);
    let embedder = merged.embedder.as_ref().unwrap();
    assert_eq!(
        embedder.base_url.as_deref(),
        Some("https://embed.example.test/v1")
    );
    assert_eq!(embedder.api_key.as_deref(), Some("sk-embed"));

    fs::write(data.join("voice.json"), "{\"voice\": \"Noa\", }").unwrap();
    write_voice_choice(
        data,
        &VoiceChoice {
            language: Some("en".to_owned()),
            ..VoiceChoice::default()
        },
    );
    assert_eq!(read_voice_choice(data).language.as_deref(), Some("en"));
    assert_eq!(
        fs::read_to_string(data.join("voice.json.invalid.bak")).unwrap(),
        "{\"voice\": \"Noa\", }"
    );
}

struct RigState {
    voice: Arc<Mutex<VoiceRuntimeSettings>>,
    stt: Arc<Mutex<SttChoice>>,
    memory: Arc<Mutex<MemoryChoice>>,
    threshold: Arc<Mutex<f64>>,
    telemetry: Arc<Mutex<bool>>,
}

fn rig() -> (SettingsDeps, RigState) {
    let env_map: BTreeMap<String, String> = [
        ("KOU_STT_PROVIDER".to_owned(), "openai".to_owned()),
        ("STT_LANGUAGE".to_owned(), "es".to_owned()),
    ]
    .into_iter()
    .collect();
    let voice = Arc::new(Mutex::new(VoiceRuntimeSettings {
        provider: "phonon".to_owned(),
        voice: "Noa".to_owned(),
        language: "es".to_owned(),
        speed: 1.0,
        providers: BTreeMap::new(),
        openai: kou::app::settings::VoiceOpenAiRuntime {
            base_url: "https://tts.example.test/v1".to_owned(),
            api_key: "sk-tts-secret".to_owned(),
            model: "tts-1".to_owned(),
            voice: "alloy".to_owned(),
            format: "mp3".to_owned(),
        },
    }));
    let stt = Arc::new(Mutex::new(SttChoice {
        api_key: Some("sk_secreto".to_owned()),
        ..SttChoice::default()
    }));
    let memory = Arc::new(Mutex::new(MemoryChoice {
        embedder: MemoryEmbedderSnapshot {
            provider: "local".to_owned(),
            ..MemoryEmbedderSnapshot::default()
        },
        reranker: MemoryRerankerSnapshot {
            provider: "http".to_owned(),
            base_url: "https://rerank.example.test/v1".to_owned(),
            model: "rerank-1".to_owned(),
            has_key: true,
        },
    }));
    let threshold = Arc::new(Mutex::new(0.8_f64));
    let telemetry = Arc::new(Mutex::new(true));
    let env_for_read = env_map.clone();
    let voice_for_read = voice.clone();
    let stt_for_read = stt.clone();
    let memory_for_read = memory.clone();
    let threshold_for_read = threshold.clone();
    let telemetry_for_read = telemetry.clone();
    let voice_for_set = voice.clone();
    let stt_for_set = stt.clone();
    let memory_for_set = memory.clone();
    let threshold_for_set = threshold.clone();
    let telemetry_for_set = telemetry.clone();
    let deps = SettingsDeps {
        voice: Arc::new(move || voice_for_read.lock().unwrap().clone()),
        stt: Arc::new(move || stt_for_read.lock().unwrap().clone()),
        memory: Some(Arc::new(move || memory_for_read.lock().unwrap().clone())),
        voice_models: None,
        memory_models: None,
        env: Arc::new(move |name| env_for_read.get(name).cloned()),
        compaction_threshold: Arc::new(move || *threshold_for_read.lock().unwrap()),
        set_voice: Arc::new(move |patch| {
            let mut guard = voice_for_set.lock().unwrap();
            if let Some(provider) = patch.provider {
                guard.provider = provider;
            }
            if let Some(voice) = patch.voice {
                guard.voice = voice;
            }
            if let Some(language) = patch.language {
                guard.language = language;
            }
            if let Some(speed) = patch.speed {
                guard.speed = speed;
            }
            if let Some(providers) = patch.providers {
                guard.providers.extend(providers);
            }
            if let Some(openai) = patch.openai {
                if let Some(base_url) = openai.base_url {
                    guard.openai.base_url = base_url;
                }
                if let Some(api_key) = openai.api_key {
                    guard.openai.api_key = api_key;
                }
                if let Some(model) = openai.model {
                    guard.openai.model = model;
                }
                if let Some(voice) = openai.voice {
                    guard.openai.voice = voice;
                }
                if let Some(format) = openai.format {
                    guard.openai.format = format;
                }
            }
        }),
        set_stt: Arc::new(move |patch| {
            let mut guard = stt_for_set.lock().unwrap();
            if let Some(value) = patch.provider {
                guard.provider = Some(value);
            }
            if let Some(value) = patch.language {
                guard.language = Some(value);
            }
            if let Some(value) = patch.model {
                guard.model = Some(value);
            }
            if let Some(value) = patch.base_url {
                guard.base_url = Some(value);
            }
            if let Some(value) = patch.api_key {
                guard.api_key = (!value.trim().is_empty()).then(|| value.trim().to_owned());
            }
        }),
        set_memory: Some(Arc::new(move |patch| {
            let mut guard = memory_for_set.lock().unwrap();
            if let Some(embedder) = patch.embedder {
                if let Some(value) = embedder.provider {
                    guard.embedder.provider = value;
                }
                if let Some(value) = embedder.base_url {
                    guard.embedder.base_url = value;
                }
                if let Some(value) = embedder.model {
                    guard.embedder.model = value;
                }
                if let Some(value) = embedder.api_key {
                    guard.embedder.has_key = !value.trim().is_empty();
                }
            }
            if let Some(reranker) = patch.reranker {
                if let Some(value) = reranker.provider {
                    guard.reranker.provider = value;
                }
                if let Some(value) = reranker.base_url {
                    guard.reranker.base_url = value;
                }
                if let Some(value) = reranker.model {
                    guard.reranker.model = value;
                }
                if let Some(value) = reranker.api_key {
                    guard.reranker.has_key = !value.trim().is_empty();
                }
            }
        })),
        set_compaction_threshold: Arc::new(move |value| *threshold_for_set.lock().unwrap() = value),
        telemetry: Some(Arc::new(move || *telemetry_for_read.lock().unwrap())),
        set_telemetry: Some(Arc::new(move |value| {
            *telemetry_for_set.lock().unwrap() = value
        })),
    };
    (
        deps,
        RigState {
            voice,
            stt,
            memory,
            threshold,
            telemetry,
        },
    )
}

#[test]
fn live_settings_snapshot_never_exposes_keys_and_patches_validate_before_applying() {
    let (deps, state) = rig();
    let snapshot = read_settings(&deps);
    assert!(snapshot.telemetry.enabled);
    let text = serde_json::to_string(&snapshot).unwrap();
    assert!(!text.contains("sk_secreto"));
    assert!(!text.contains("sk-tts-secret"));
    assert_eq!(snapshot.voice.engines, vec!["phonon", "openai"]);
    assert!(snapshot.voice.openai.has_key);
    assert_eq!(snapshot.stt.provider, "openai");
    assert_eq!(snapshot.stt.language, "es");
    assert!(snapshot.stt.has_key);
    assert_eq!(snapshot.compaction_threshold, 0.8);
    assert_eq!(snapshot.memory.reranker.provider, "http");
    assert!(state.memory.lock().unwrap().reranker.has_key);

    let off = apply_settings(
        &serde_json::json!({ "telemetry": { "enabled": false } }),
        &deps,
    )
    .unwrap();
    assert!(!off.telemetry.enabled);
    assert!(!*state.telemetry.lock().unwrap());
    assert!(apply_settings(&serde_json::json!({ "telemetry": "off" }), &deps).is_err());
    assert!(
        apply_settings(&serde_json::json!({ "model": "x/y" }), &deps)
            .unwrap_err()
            .contains("is not available")
    );
    assert!(apply_settings(&serde_json::json!("not an object"), &deps).is_err());

    let changed = apply_settings(
        &serde_json::json!({ "voice": {
            "provider": "piper",
            "language": "es",
            "speed": 1.1,
            "engine": { "name": "piper", "command": "piper", "args": ["--model", "es.onnx", "--output_file", "{output}"], "format": "wav" }
        }}),
        &deps,
    )
    .unwrap();
    assert_eq!(changed.voice.provider, "piper");
    assert_eq!(changed.voice.engines, vec!["phonon", "openai", "piper"]);
    assert!(!serde_json::to_string(&changed).unwrap().contains("es.onnx"));

    let remote = apply_settings(
        &serde_json::json!({ "voice": { "provider": "openai", "openai": {
            "baseUrl": "https://api.example.test", "apiKey": "sk-new", "model": "gpt-4o-mini-tts", "voice": "nova", "format": "wav"
        }}}),
        &deps,
    )
    .unwrap();
    assert_eq!(remote.voice.openai.format, "wav");
    assert_eq!(remote.voice.openai.voice, "nova");
    assert!(remote.voice.openai.has_key);
    assert!(!serde_json::to_string(&remote).unwrap().contains("sk-new"));

    let stt = apply_settings(
        &serde_json::json!({ "stt": { "provider": "openai", "model": "whisper-1", "baseUrl": "https://api.example.test/v1", "apiKey": "sk-stt" } }),
        &deps,
    )
    .unwrap();
    assert_eq!(stt.stt.model, "whisper-1");
    assert!(stt.stt.has_key);
    let local = apply_settings(&serde_json::json!({ "stt": { "provider": "local", "model": "cohere-transcribe-2.0", "apiKey": "" } }), &deps).unwrap();
    assert_eq!(local.stt.provider, "local");
    assert!(!local.stt.has_key);

    let memory = apply_settings(
        &serde_json::json!({ "memory": { "embedder": { "provider": "http", "baseUrl": "https://embed.example.test/v1", "model": "embed-1", "apiKey": "sk-e" } } }),
        &deps,
    )
    .unwrap();
    assert_eq!(memory.memory.embedder.provider, "http");
    assert!(memory.memory.embedder.has_key);
    assert!(apply_settings(&serde_json::json!({ "memory": { "embedder": { "provider": "http", "baseUrl": "", "model": "" } } }), &deps).is_err());

    let threshold =
        apply_settings(&serde_json::json!({ "compactionThreshold": 0.65 }), &deps).unwrap();
    assert_eq!(threshold.compaction_threshold, 0.65);
    assert!(apply_settings(&serde_json::json!({ "compactionThreshold": 2 }), &deps).is_err());
    for invalid in [
        serde_json::json!({ "voice": { "provider": "nope" } }),
        serde_json::json!({ "voice": { "speed": 9 } }),
        serde_json::json!({ "voice": { "openai": { "format": "ogg" } } }),
        serde_json::json!({ "voice": { "engine": { "name": "openai", "command": "x", "args": ["{output}"], "format": "wav" } } }),
        serde_json::json!({ "voice": { "engine": { "name": "bad", "command": "x", "args": ["-o"], "format": "wav" } } }),
        serde_json::json!({ "stt": { "provider": "other" } }),
        serde_json::json!({ "stt": { "baseUrl": 5 } }),
    ] {
        assert!(
            apply_settings(&invalid, &deps).is_err(),
            "expected rejection: {invalid}"
        );
    }
    assert_eq!(
        *state.threshold.lock().unwrap(),
        0.65,
        "failed patches apply nothing"
    );
    assert_eq!(state.stt.lock().unwrap().provider.as_deref(), Some("local"));
    let _ = state.voice.lock().unwrap().provider.clone();
}

#[test]
fn custom_models_and_capabilities_persist_merge_and_forget_by_provider() {
    let dir = TempDir::new().unwrap();
    let data = dir.path();
    add_custom_model(data, "openai", "openai/gpt-extra");
    add_custom_model(data, "openai", "gpt-extra");
    add_custom_model(data, "openai", "gpt-other");
    assert_eq!(
        custom_models(data, "openai"),
        vec!["gpt-extra", "gpt-other"]
    );
    remove_custom_model(data, "openai", "gpt-extra");
    assert_eq!(custom_models(data, "openai"), vec!["gpt-other"]);
    forget_custom_models(data, "openai");
    assert!(custom_models(data, "openai").is_empty());

    save_model_capabilities(
        data,
        "openai/gpt-5",
        &ModelCapabilities {
            vision: Some(true),
            ..ModelCapabilities::default()
        },
        CapabilitySource::Catalog,
    )
    .unwrap();
    save_model_capabilities(
        data,
        "openai/gpt-5",
        &ModelCapabilities {
            audio: Some(false),
            ..ModelCapabilities::default()
        },
        CapabilitySource::Learned,
    )
    .unwrap();
    save_model_capabilities(
        data,
        "other/model",
        &ModelCapabilities {
            documents: Some(true),
            ..ModelCapabilities::default()
        },
        CapabilitySource::Learned,
    )
    .unwrap();
    let stored = load_model_capabilities(data).unwrap();
    let caps = stored.get("openai/gpt-5").unwrap();
    assert_eq!(caps.vision, Some(true));
    assert_eq!(caps.audio, Some(false));
    assert_eq!(caps.video, None);
    assert_eq!(stored.get("other/model").unwrap().documents, Some(true));

    save_context_window(data, "openai/gpt-5", 128_000).unwrap();
    assert_eq!(
        load_context_windows(data).unwrap().get("openai/gpt-5"),
        Some(&128_000)
    );
    forget_provider_capabilities(data, "openai").unwrap();
    let stored = load_model_capabilities(data).unwrap();
    assert!(!stored.contains_key("openai/gpt-5"));
    assert!(stored.contains_key("other/model"));
    assert!(
        !load_context_windows(data)
            .unwrap()
            .contains_key("openai/gpt-5")
    );
}

fn target(provider: &str, model: &str, reasoning: &str, window: Option<u64>) -> ModelTarget {
    ModelTarget {
        provider: provider.to_owned(),
        model: model.to_owned(),
        reasoning: reasoning.to_owned(),
        context_window: window,
    }
}

#[test]
fn model_profiles_resolve_session_and_default_with_stored_capabilities_and_health_reconfigures() {
    let dir = TempDir::new().unwrap();
    let data = dir.path();
    let mut config = Config::default();
    config.model_profiles.insert(
        "default".to_owned(),
        ModelProfile {
            name: "Base".to_owned(),
            primary: target("openai", "gpt-base", "high", Some(50_000)),
            fallback: None,
        },
    );
    config.model_profiles.insert(
        "rapido".to_owned(),
        ModelProfile {
            name: "Rapido".to_owned(),
            primary: target("openai", "gpt-rapid", "provider-default", None),
            fallback: Some(target("openai", "gpt-mini", "low", Some(8_000))),
        },
    );
    save_model_capabilities(
        data,
        "openai/gpt-base",
        &ModelCapabilities {
            vision: Some(true),
            audio: Some(false),
            ..ModelCapabilities::default()
        },
        CapabilitySource::Learned,
    )
    .unwrap();
    let models = ModelsSubsystem::new(&config, data);
    runtime().block_on(models.initialize());

    let by_default = models.resolve_model();
    assert_eq!(by_default.profile, "default");
    assert_eq!(by_default.model, "openai/gpt-base");
    assert_eq!(by_default.reasoning, "high");
    assert_eq!(by_default.context_window_override, 50_000);
    assert_eq!(by_default.model_error, None);
    assert_eq!(by_default.capabilities.vision, Some(true));
    assert_eq!(by_default.capabilities.audio, Some(false));

    let by_name = models.model_for_profile("Rapido");
    assert_eq!(by_name.profile, "rapido");
    assert_eq!(by_name.model, "openai/gpt-rapid");
    assert_eq!(by_name.fallback, "openai/gpt-mini");
    assert_eq!(by_name.fallback_reasoning, "low");
    assert_eq!(by_name.fallback_context_window_override, 8_000);

    let store = kou::session::SessionStore::open(kou::storage::open_db(data).unwrap());
    store.ensure_sessions().unwrap();
    let session = store.create_session("Work").unwrap();
    store.set_session_profile(&session.id, "rapido").unwrap();
    assert_eq!(
        models
            .resolve_model_for(&kou::app::models::subsystem::ResolveContext {
                session_id: Some(session.id.clone()),
                profile: None,
            })
            .profile,
        "rapido"
    );
    assert_eq!(
        models
            .resolve_model_for(&kou::app::models::subsystem::ResolveContext {
                session_id: Some(session.id.clone()),
                profile: Some("default".to_owned()),
            })
            .profile,
        "default"
    );

    let unknown = models.model_for_profile("missing");
    assert_eq!(unknown.model, "");
    let error = unknown.model_error.unwrap();
    assert!(error.contains("unknown model profile \"missing\""));
    assert!(error.contains("Base, Rapido"));

    runtime().block_on(async {
        let down = models
            .health
            .run::<(), String, _>(
                "default",
                async { Err("503 provider unavailable".to_owned()) },
                "",
            )
            .await;
        assert!(down.is_err());
    });
    assert!(models.health.is_down("default"));

    let mut next = models.model_profiles();
    let current = next.get("default").unwrap().clone();
    next.insert(
        "default".to_owned(),
        ModelProfile {
            name: "Renamed".to_owned(),
            ..current
        },
    );
    runtime().block_on(models.replace_model_profiles(next.clone()));
    assert!(
        models.health.is_down("default"),
        "a rename says nothing about the models"
    );
    next.insert(
        "default".to_owned(),
        ModelProfile {
            name: "Renamed".to_owned(),
            primary: target("openai", "gpt-next", "high", Some(50_000)),
            fallback: None,
        },
    );
    runtime().block_on(models.replace_model_profiles(next));
    assert!(
        !models.health.is_down("default"),
        "the outage belonged to the previous model"
    );
    assert!(models.profile_names().contains(&"Renamed".to_owned()));
}

#[test]
fn profile_health_alerts_once_probes_when_due_restores_and_persists_routine_retries() {
    let dir = TempDir::new().unwrap();
    let data = dir.path();
    let now = Arc::new(AtomicI64::new(0));
    let probes = Arc::new(Mutex::new(Vec::<String>::new()));
    let alerts = Arc::new(Mutex::new(Vec::<String>::new()));
    let restored = Arc::new(Mutex::new(Vec::<String>::new()));
    let probe_ids = probes.clone();
    let probe: kou::app::models::health::ProbeFn = Arc::new(move |id| {
        probe_ids.lock().unwrap().push(id.clone());
        Box::pin(async move { id == "a" })
    });
    let now_for_clock = now.clone();
    let now_for_sleep = now.clone();
    let health = ProfileHealth::with_clock(
        data,
        probe,
        Arc::new(move || now_for_clock.load(Ordering::SeqCst)),
        Arc::new(move |ms| {
            let now = now_for_sleep.clone();
            Box::pin(async move {
                now.fetch_add(ms, Ordering::SeqCst);
            })
        }),
    );
    let alert_ids = alerts.clone();
    health.set_notify(Arc::new(move |profile, _session, _reason| {
        alert_ids.lock().unwrap().push(profile);
        Box::pin(async { true })
    }));
    let restored_ids = restored.clone();
    health.set_recovered(Arc::new(move |profile| {
        restored_ids.lock().unwrap().push(profile);
    }));
    let rt = runtime();
    rt.block_on(async {
        for id in ["a", "a", "b"] {
            let error = health
                .run::<(), String, _>(id, async { Err("503 provider unavailable".to_owned()) }, "")
                .await;
            assert!(error.is_err());
        }
    });
    assert_eq!(*alerts.lock().unwrap(), vec!["a", "b"]);
    assert!(health.is_down("a"));
    assert!(health.is_down("b"));

    now.store(3_599_999, Ordering::SeqCst);
    rt.block_on(health.tick());
    assert!(probes.lock().unwrap().is_empty(), "not due before one hour");
    now.fetch_add(1, Ordering::SeqCst);
    rt.block_on(async {
        let (first, second) = tokio::join!(health.tick(), health.tick());
        let _ = (first, second);
    });
    let mut probed = probes.lock().unwrap().clone();
    probed.sort();
    assert!(probed.contains(&"a".to_owned()) && probed.contains(&"b".to_owned()));
    assert!(restored.lock().unwrap().contains(&"a".to_owned()));
    assert!(!health.is_down("a"));
    assert!(health.is_down("b"));

    rt.block_on(async {
        let answer: Result<String, String> =
            health.run("b", async { Ok("answer".to_owned()) }, "").await;
        assert_eq!(answer.unwrap(), "answer");
    });
    assert!(restored.lock().unwrap().contains(&"b".to_owned()));
    assert!(!health.is_down("b"));

    let session_now = Arc::new(AtomicI64::new(0));
    let attempts = Arc::new(Mutex::new(Vec::<i64>::new()));
    let now_for_clock = session_now.clone();
    let now_for_sleep = session_now.clone();
    let retry_health = ProfileHealth::with_clock(
        data,
        Arc::new(|_| Box::pin(async { false })),
        Arc::new(move || now_for_clock.load(Ordering::SeqCst)),
        Arc::new(move |ms| {
            let now = now_for_sleep.clone();
            Box::pin(async move {
                now.fetch_add(ms, Ordering::SeqCst);
            })
        }),
    );
    let notified = Arc::new(AtomicUsize::new(0));
    let notified_counter = notified.clone();
    retry_health.set_routine_error(Arc::new(
        move |_: String, _: String, _: u32, _: String, _: kou_protocol::TurnErrorCode| {
            notified_counter.fetch_add(1, Ordering::SeqCst);
        },
    ));
    let session: Mutex<RoutineSession> =
        Mutex::new(begin_routine_session(data, "digest", None, "scheduled", None).unwrap());
    let attempts_for_run = attempts.clone();
    let session_now_for_run = session_now.clone();
    let outcome: Result<(), String> = rt.block_on(retry_health.routine(
        data,
        || "a".to_owned(),
        &session,
        "work",
        move || {
            attempts_for_run
                .lock()
                .unwrap()
                .push(session_now_for_run.load(Ordering::SeqCst));
            async { Err("503 provider unavailable".to_owned()) }
        },
    ));
    assert!(outcome.is_err());
    assert_eq!(*attempts.lock().unwrap(), vec![0, 300_000, 600_000]);
    assert_eq!(notified.load(Ordering::SeqCst), 3);
    assert_eq!(session.lock().unwrap().phase, RoutinePhase::Complete);
    let saved = latest_routine_session(data, "digest", false)
        .unwrap()
        .unwrap();
    assert_eq!(saved.model_failures, Some(3));
    assert_eq!(saved.phase, RoutinePhase::Complete);
}
