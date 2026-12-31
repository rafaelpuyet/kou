//! Confirms or rejects input modalities from real provider calls: a finished call with media
//! marks those modalities supported, an explicit unsupported-modality error marks them unsupported.
use super::model_media::{
    CapabilityField, MediaModality, capability_field, unsupported_modalities,
};
use super::provider_main::ModelCapabilities;
use super::stream::StreamError;

pub trait MediaLearningStore {
    fn capabilities_for(&self, reference: &str) -> Option<ModelCapabilities>;
    fn learn(&self, reference: &str, patch: ModelCapabilities);
}

fn known_value(capabilities: Option<&ModelCapabilities>, field: CapabilityField) -> Option<bool> {
    let capabilities = capabilities?;
    match field {
        CapabilityField::Vision => capabilities.vision,
        CapabilityField::Audio => capabilities.audio,
        CapabilityField::Video => capabilities.video,
        CapabilityField::Documents => capabilities.documents,
    }
}

fn set_field(patch: &mut ModelCapabilities, field: CapabilityField, value: bool) {
    match field {
        CapabilityField::Vision => patch.vision = Some(value),
        CapabilityField::Audio => patch.audio = Some(value),
        CapabilityField::Video => patch.video = Some(value),
        CapabilityField::Documents => patch.documents = Some(value),
    }
}

/// Modalities known to be unset are confirmed; already known values stay as they are.
pub fn confirm_patch(
    known: Option<&ModelCapabilities>,
    modalities: &[MediaModality],
) -> Option<ModelCapabilities> {
    let mut patch = ModelCapabilities::default();
    let mut any = false;
    for modality in modalities {
        let field = capability_field(*modality);
        if known_value(known, field).is_none() {
            set_field(&mut patch, field, true);
            any = true;
        }
    }
    any.then_some(patch)
}

pub fn reject_patch(
    error: &StreamError,
    modalities: &[MediaModality],
) -> Option<ModelCapabilities> {
    let rejected = unsupported_modalities(error, modalities)?;
    if rejected.is_empty() {
        return None;
    }
    let mut patch = ModelCapabilities::default();
    for modality in rejected {
        set_field(&mut patch, capability_field(modality), false);
    }
    Some(patch)
}

pub fn learn_from_success(
    store: &dyn MediaLearningStore,
    reference: &str,
    modalities: &[MediaModality],
) {
    let known = store.capabilities_for(reference);
    if let Some(patch) = confirm_patch(known.as_ref(), modalities) {
        store.learn(reference, patch);
    }
}

pub fn learn_from_failure(
    store: &dyn MediaLearningStore,
    reference: &str,
    error: &StreamError,
    modalities: &[MediaModality],
) {
    if let Some(patch) = reject_patch(error, modalities) {
        store.learn(reference, patch);
    }
}
