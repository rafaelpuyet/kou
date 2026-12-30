//! Bounded log capture for the sandbox's `log`/`console` calls.
pub(super) struct LogBuffer {
    lines: Vec<String>,
    chars: usize,
    max_chars: usize,
    truncated: bool,
}

impl LogBuffer {
    pub(super) fn new(max_chars: usize) -> Self {
        LogBuffer {
            lines: Vec::new(),
            chars: 0,
            max_chars,
            truncated: false,
        }
    }

    pub(super) fn push(&mut self, line: &str) {
        if self.truncated {
            return;
        }
        let remaining = self.max_chars.saturating_sub(self.chars);
        if remaining == 0 {
            self.truncated = true;
            return;
        }
        let line_chars = line.chars().count();
        let text: String = if line_chars > remaining {
            line.chars().take(remaining).collect()
        } else {
            line.to_owned()
        };
        let kept = text.chars().count();
        self.chars += kept + 1;
        self.lines.push(text);
        if kept < line_chars || self.chars >= self.max_chars {
            self.truncated = true;
        }
    }

    pub(super) fn finish(&self) -> String {
        let mut body = self.lines.join("\n");
        if self.truncated {
            body.push_str("\n[logs truncated]");
        }
        body
    }
}
