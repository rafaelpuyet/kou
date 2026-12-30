//! Profile resolution: explicit profile or name, session profile, then the default profile.
use crate::config::model_profiles::{
    DEFAULT_MODEL_PROFILE_ID, DEFAULT_REASONING, ModelProfile, model_ref_for,
};
use crate::session::SessionStore;
use crate::session::context_window::{WindowOptions, resolve_context_window};
use crate::storage::open_db;

use super::subsystem::{
    ModelsSubsystem, ResolveContext, ResolvedRunModel, UNKNOWN_MODEL_CAPABILITIES,
};
use crate::app::config::NO_MODEL_CONFIGURED;

impl ModelsSubsystem {
    pub fn resolve_profile_id(&self, input: &str) -> Option<String> {
        let wanted = input.trim();
        if wanted.is_empty() {
            return None;
        }
        let profiles = self.model_profiles();
        if profiles.contains_key(wanted) {
            return Some(wanted.to_owned());
        }
        let lowered = wanted.to_lowercase();
        profiles
            .iter()
            .find(|(id, profile)| {
                id.to_lowercase() == lowered || profile.name.to_lowercase() == lowered
            })
            .map(|(id, _)| id.clone())
    }

    fn unknown_profile(&self, wanted: &str) -> ResolvedRunModel {
        let names = self.profile_names();
        let list = if names.is_empty() {
            "none".to_owned()
        } else {
            names.join(", ")
        };
        ResolvedRunModel {
            profile: wanted.to_owned(),
            profile_name: wanted.to_owned(),
            model: String::new(),
            fallback: String::new(),
            reasoning: DEFAULT_REASONING.to_owned(),
            fallback_reasoning: DEFAULT_REASONING.to_owned(),
            context_window_override: resolve_context_window(&WindowOptions::new()),
            fallback_context_window_override: resolve_context_window(&WindowOptions::new()),
            model_error: Some(format!(
                "unknown model profile \"{wanted}\" (configured: {list})"
            )),
            capabilities: UNKNOWN_MODEL_CAPABILITIES,
        }
    }

    fn window_for(
        &self,
        reference: &str,
        target: Option<&crate::config::model_profiles::ModelTarget>,
    ) -> u64 {
        if let Some(window) = self.config.context_window {
            return resolve_context_window(
                &WindowOptions::new().model(reference).context_window(window),
            );
        }
        let published = self
            .context_windows
            .lock()
            .ok()
            .and_then(|windows| windows.get(reference).copied())
            .filter(|value| *value > 0);
        let window = published.or_else(|| target.and_then(|item| item.context_window));
        match window {
            Some(value) => {
                resolve_context_window(&WindowOptions::new().model(reference).context_window(value))
            }
            None => resolve_context_window(&WindowOptions::new().model(reference)),
        }
    }

    pub fn resolve_model(&self) -> ResolvedRunModel {
        self.resolve_model_for(&ResolveContext::default())
    }

    /// Resolves the profile for one run: explicit profile or name, then session profile, then default.
    pub fn resolve_model_for(&self, ctx: &ResolveContext) -> ResolvedRunModel {
        let profiles = self.model_profiles();
        let explicit = ctx.profile.as_deref().unwrap_or("").trim();
        let mut wanted_id: Option<String> = None;
        if !explicit.is_empty() {
            match self.resolve_profile_id(explicit) {
                Some(id) => wanted_id = Some(id),
                None => return self.unknown_profile(explicit),
            }
        } else if let Some(session_id) = ctx
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            let saved = open_db(&self.data_dir)
                .ok()
                .and_then(|db| SessionStore::open(db).session(session_id).ok().flatten())
                .and_then(|session| session.model_profile)
                .unwrap_or_default();
            let saved = saved.trim();
            if !saved.is_empty() {
                match self.resolve_profile_id(saved) {
                    Some(id) => wanted_id = Some(id),
                    None => return self.unknown_profile(saved),
                }
            }
        }
        let profile_id = wanted_id.unwrap_or_else(|| DEFAULT_MODEL_PROFILE_ID.to_owned());
        let Some(profile): Option<&ModelProfile> = profiles
            .get(&profile_id)
            .or_else(|| profiles.get(DEFAULT_MODEL_PROFILE_ID))
        else {
            return self.unknown_profile(&profile_id);
        };
        let primary_ref = model_ref_for(&profile.primary);
        let mut model_error = if profile.primary.provider.trim().is_empty()
            && profile.primary.model.trim().is_empty()
        {
            Some(NO_MODEL_CONFIGURED.to_owned())
        } else if profile.primary.provider.trim().is_empty() {
            Some(format!(
                "Model profile \"{}\" has no provider",
                profile.name
            ))
        } else if profile.primary.model.trim().is_empty() {
            Some(format!("Model profile \"{}\" has no model", profile.name))
        } else {
            self.model_ref_error(&primary_ref)
        };
        let fallback_raw = profile
            .fallback
            .as_ref()
            .map(model_ref_for)
            .unwrap_or_default();
        let fallback_ref = if !fallback_raw.is_empty() && fallback_raw != primary_ref {
            fallback_raw
        } else {
            String::new()
        };
        // The run starts and its backup answers, as with any other model that fails.
        if model_error.is_some() && !fallback_ref.is_empty() {
            let catalog = crate::llm::providers::installation_catalog(&self.cwd);
            let options = self.provider_options_for(&primary_ref);
            if crate::llm::native::access::official_client_for_options(&options, &catalog).is_some()
                && self.model_ref_error(&fallback_ref).is_none()
            {
                model_error = None;
            }
        }
        let has_error = model_error.is_some();
        let capabilities = self
            .capability_cache
            .lock()
            .ok()
            .and_then(|cache| cache.get(&primary_ref).copied())
            .unwrap_or(UNKNOWN_MODEL_CAPABILITIES);
        ResolvedRunModel {
            profile: profile_id.clone(),
            profile_name: profile.name.clone(),
            model: primary_ref.clone(),
            fallback: fallback_ref.clone(),
            reasoning: profile.primary.reasoning.clone(),
            fallback_reasoning: profile
                .fallback
                .as_ref()
                .map(|target| target.reasoning.clone())
                .unwrap_or_else(|| profile.primary.reasoning.clone()),
            context_window_override: self.window_for(&primary_ref, Some(&profile.primary)),
            fallback_context_window_override: self
                .window_for(&fallback_ref, profile.fallback.as_ref()),
            model_error,
            capabilities: if has_error {
                UNKNOWN_MODEL_CAPABILITIES
            } else {
                capabilities
            },
        }
    }

    pub fn model_for_profile(&self, profile: &str) -> ResolvedRunModel {
        self.resolve_model_for(&ResolveContext {
            session_id: None,
            profile: (!profile.is_empty()).then(|| profile.to_owned()),
        })
    }
}
