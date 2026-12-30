use serde_json::Value;
use std::collections::BTreeMap;

const BYTES_PER_MB: f64 = 1024.0 * 1024.0;

fn field<'a>(event: &'a Value, key: &str) -> Option<&'a Value> {
    event.as_object()?.get(key)
}

fn is_weights_file(file: &str) -> bool {
    let lower = file.to_ascii_lowercase();
    [".onnx", ".bin", ".safetensors", ".gguf"]
        .iter()
        .any(|extension| lower.ends_with(extension))
}

/// Emits the one-time notice for a local model and aggregates per-file download events into a
/// single 0..1 fraction for callers that show progress. A cached model is confirmed immediately;
/// otherwise the download notice waits for the first weights file so it can report a real size
/// (or the published `size_hint_mb` for the defaults).
pub struct ModelNotice {
    model: String,
    size_hint_mb: u32,
    cached: bool,
    announced: bool,
    notice: Option<String>,
    totals: BTreeMap<String, f64>,
    loaded: BTreeMap<String, f64>,
    on_progress: Option<Box<dyn FnMut(f64)>>,
}

pub fn model_notice(
    model: impl Into<String>,
    size_hint_mb: u32,
    cached: bool,
    on_progress: Option<Box<dyn FnMut(f64)>>,
) -> ModelNotice {
    ModelNotice::new(model, size_hint_mb, cached, on_progress)
}

impl ModelNotice {
    pub fn new(
        model: impl Into<String>,
        size_hint_mb: u32,
        cached: bool,
        on_progress: Option<Box<dyn FnMut(f64)>>,
    ) -> Self {
        let model = model.into();
        let notice = cached.then(|| format!("[kou] loaded local model {model}"));
        Self {
            model,
            size_hint_mb,
            cached,
            announced: false,
            notice,
            totals: BTreeMap::new(),
            loaded: BTreeMap::new(),
            on_progress,
        }
    }

    /// The log line produced so far, if any.
    pub fn notice(&self) -> Option<&str> {
        self.notice.as_deref()
    }

    pub fn announced(&self) -> bool {
        self.announced
    }

    pub fn progress_callback(&mut self, event: &Value) {
        self.report(event);
        if self.cached || self.announced {
            return;
        }
        let status = field(event, "status").and_then(Value::as_str);
        if !matches!(status, Some("download" | "progress")) {
            return;
        }
        let Some(file) = field(event, "file").and_then(Value::as_str) else {
            return;
        };
        if !is_weights_file(file) {
            return;
        }
        let from_bytes = field(event, "total")
            .and_then(Value::as_f64)
            .map(|total| (total / BYTES_PER_MB).round() as i64)
            .unwrap_or(0);
        let size_mb = if self.size_hint_mb > 0 {
            i64::from(self.size_hint_mb)
        } else {
            from_bytes
        };
        if size_mb == 0 {
            return;
        }
        self.announced = true;
        self.notice = Some(format!(
            "[kou] downloading model {} (~{}MB, first run only)...",
            self.model, size_mb
        ));
    }

    fn report(&mut self, event: &Value) {
        if self.on_progress.is_none() {
            return;
        }
        let Some(status) = field(event, "status").and_then(Value::as_str) else {
            return;
        };
        let Some(file) = field(event, "file")
            .and_then(Value::as_str)
            .filter(|file| !file.is_empty())
        else {
            return;
        };
        match status {
            "initiate" => {
                self.totals.entry(file.to_string()).or_insert(0.0);
                self.loaded.entry(file.to_string()).or_insert(0.0);
            }
            "progress" | "download" => {
                if let Some(total) = field(event, "total").and_then(Value::as_f64)
                    && total > 0.0
                {
                    self.totals.insert(file.to_string(), total);
                }
                if let Some(done) = field(event, "loaded").and_then(Value::as_f64)
                    && done >= 0.0
                {
                    self.loaded.insert(file.to_string(), done);
                }
            }
            "done" => {
                if let Some(total) = field(event, "total").and_then(Value::as_f64)
                    && total > 0.0
                {
                    self.totals.insert(file.to_string(), total);
                }
                if let Some(total_for) = self.totals.get(file).copied()
                    && total_for > 0.0
                {
                    self.loaded.insert(file.to_string(), total_for);
                }
            }
            _ => return,
        }
        let mut sum_total = 0.0;
        let mut sum_loaded = 0.0;
        for (name, bytes) in &self.totals {
            if *bytes <= 0.0 {
                continue;
            }
            sum_total += *bytes;
            sum_loaded += self.loaded.get(name).copied().unwrap_or(0.0).min(*bytes);
        }
        if sum_total > 0.0
            && let Some(callback) = &mut self.on_progress
        {
            callback(sum_loaded / sum_total);
        }
    }
}
