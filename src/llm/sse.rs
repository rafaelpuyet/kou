//! Incremental SSE framing shared by both dialects: a frame is emitted as soon as its blank line
//! arrives, even when a network chunk ends in the middle of one.
pub(crate) struct SseBuffer {
    pending: String,
}

impl SseBuffer {
    pub(crate) fn new() -> Self {
        SseBuffer {
            pending: String::new(),
        }
    }

    pub(crate) fn push(&mut self, chunk: &str, on_payload: &mut dyn FnMut(&str, Option<&str>)) {
        self.pending.push_str(chunk);
        while let Some((end, length)) = frame_end(&self.pending) {
            let frame: String = self.pending.drain(..end + length).collect();
            emit_frame(&frame[..end], on_payload);
        }
    }

    pub(crate) fn finish(&mut self, on_payload: &mut dyn FnMut(&str, Option<&str>)) {
        if self.pending.trim().is_empty() {
            self.pending.clear();
            return;
        }
        let frame = std::mem::take(&mut self.pending);
        emit_frame(&frame, on_payload);
    }
}

fn frame_end(buffer: &str) -> Option<(usize, usize)> {
    let mut best: Option<(usize, usize)> = None;
    for (pattern, length) in [("\r\n\r\n", 4), ("\n\n", 2), ("\r\r", 2)] {
        let Some(position) = buffer.find(pattern) else {
            continue;
        };
        if best.is_none_or(|(at, _)| position < at) {
            best = Some((position, length));
        }
    }
    best
}

fn emit_frame(frame: &str, on_payload: &mut dyn FnMut(&str, Option<&str>)) {
    let mut data: Vec<&str> = Vec::new();
    let mut event: Option<&str> = None;
    for line in frame.lines() {
        if let Some(value) = line.strip_prefix("data:") {
            data.push(value);
        } else if let Some(value) = line.strip_prefix("event:") {
            event = Some(value.trim());
        }
    }
    if data.is_empty() {
        return;
    }
    let joined = data.join("\n");
    let payload = joined.trim();
    if payload.is_empty() || payload == "[DONE]" {
        return;
    }
    on_payload(payload, event);
}
