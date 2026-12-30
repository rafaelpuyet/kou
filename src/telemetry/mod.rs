//! Anonymous telemetry: persisted opt-in state, install/heartbeat events and aggregated usage
//! deltas delivered to the ingest endpoint.
mod service;
mod state;
mod transport;

pub use service::{
    Clock, DEFAULT_TELEMETRY_URL, SharedTransport, TelemetryOptions, TelemetryService,
    node_platform,
};
pub use state::{
    TELEMETRY_FILE, TelemetryState, new_install_id, read_telemetry_state, write_telemetry_state,
};
pub use transport::{HttpTransport, TelemetryTransport};
