//! A vault use waiting for the person: the account or card offered, the one picked and the
//! signal that tells what was actually used.
use std::sync::{Arc, Mutex};

use kou_protocol::VaultUse;

#[derive(Default)]
struct Selection {
    chosen: Option<String>,
    remember: bool,
}

#[derive(Clone)]
pub struct VaultApproval {
    pub payload: VaultUse,
    pub automatic: bool,
    login: bool,
    selection: Arc<Mutex<Selection>>,
    used: tokio::sync::watch::Sender<Option<Option<String>>>,
    payment: Arc<Mutex<Option<String>>>,
}

impl std::fmt::Debug for VaultApproval {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("VaultApproval")
            .field("payload", &self.payload)
            .field("automatic", &self.automatic)
            .finish_non_exhaustive()
    }
}

impl PartialEq for VaultApproval {
    fn eq(&self, other: &Self) -> bool {
        self.payload == other.payload
            && self.automatic == other.automatic
            && Arc::ptr_eq(&self.selection, &other.selection)
    }
}

impl VaultApproval {
    pub fn new(payload: VaultUse, automatic: bool, payment: Option<String>, login: bool) -> Self {
        let (used, _receiver) = tokio::sync::watch::channel(None);
        VaultApproval {
            payload,
            automatic,
            login,
            selection: Arc::new(Mutex::new(Selection::default())),
            used,
            payment: Arc::new(Mutex::new(payment)),
        }
    }

    pub fn choose(&self, credential_id: &str, automatic: bool) -> bool {
        if !self
            .payload
            .accounts
            .iter()
            .any(|account| account.id == credential_id)
        {
            return false;
        }
        let mut selection = self
            .selection
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        selection.chosen = Some(credential_id.to_owned());
        selection.remember = automatic && self.login;
        true
    }

    pub fn chosen(&self) -> Option<String> {
        self.selection
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .chosen
            .clone()
    }

    pub fn remember(&self) -> bool {
        self.selection
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remember
    }

    pub fn set_payment(&self, value: Option<String>) {
        *self
            .payment
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = value;
    }

    pub fn payment(&self) -> Option<String> {
        self.payment
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Resolves what was used, once: another account picked at the last moment is told as such.
    pub fn told(&self, used: Option<String>) {
        let _ = self.used.send_replace(Some(used));
    }

    pub async fn wait_used(&self) -> Option<String> {
        let mut receiver = self.used.subscribe();
        receiver
            .wait_for(|value| value.is_some())
            .await
            .ok()
            .and_then(|value| value.clone().flatten())
    }
}
