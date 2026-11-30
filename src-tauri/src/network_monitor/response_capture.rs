use serde_json::{Map, Value};

const MAX_CAPTURED_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_SSE_EVENT_BYTES: usize = 256 * 1024;

pub(super) struct ResponseCapture {
    pub preview: Vec<u8>,
    pub total_bytes: usize,
    stream: Option<StreamUsage>,
}

#[derive(Default)]
pub(super) struct ObservedUsage {
    pub model: Option<String>,
    pub usage: Map<String, Value>,
    complete: bool,
    failed: bool,
}

impl ObservedUsage {
    pub fn completed_counts(&self) -> Option<(u64, u64)> {
        if !self.complete || self.failed {
            return None;
        }
        let mut input = self.usage.get("input_tokens")?.as_u64()?;
        for field in ["cache_read_input_tokens", "cache_creation_input_tokens"] {
            if let Some(tokens) = self.usage.get(field) {
                input = input.checked_add(tokens.as_u64()?)?;
            }
        }
        let output = self.usage.get("output_tokens")?.as_u64()?;
        let max = i64::MAX as u64;
        (input <= max && output <= max).then_some((input, output))
    }

    fn read_message(&mut self, message: &Value) {
        self.model = message
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|model| !model.is_empty())
            .map(ToOwned::to_owned);
        self.merge_counters(message);
    }

    fn merge_counters(&mut self, data: &Value) {
        if let Some(usage) = data.get("usage").and_then(Value::as_object) {
            self.usage.extend(
                usage
                    .iter()
                    .filter(|(_, value)| !value.is_null())
                    .map(|(key, value)| (key.clone(), value.clone())),
            );
        }
    }
}

impl ResponseCapture {
    pub fn new(is_stream: bool) -> Self {
        Self {
            preview: Vec::new(),
            total_bytes: 0,
            stream: is_stream.then(StreamUsage::default),
        }
    }

    pub fn push(&mut self, bytes: &[u8]) {
        self.total_bytes += bytes.len();
        let remaining = MAX_CAPTURED_RESPONSE_BYTES - self.preview.len();
        self.preview
            .extend_from_slice(&bytes[..remaining.min(bytes.len())]);
        if let Some(stream) = &mut self.stream {
            stream.push(bytes);
        }
    }

    pub fn truncated(&self) -> bool {
        self.preview.len() < self.total_bytes
    }

    pub fn finish_usage(&mut self) -> (ObservedUsage, u64) {
        if let Some(stream) = self.stream.take() {
            return (stream.observed, stream.event_count);
        }
        let mut observed = ObservedUsage::default();
        if self.truncated() {
            return (observed, 0);
        }
        if let Ok(data) = serde_json::from_slice::<Value>(&self.preview) {
            observed.read_message(&data);
            observed.complete = true;
            observed.failed = data.get("error").is_some_and(|error| !error.is_null());
        }
        (observed, 0)
    }
}

#[derive(Default)]
struct StreamUsage {
    partial_line: Vec<u8>,
    data: Vec<u8>,
    line_too_long: bool,
    event_too_long: bool,
    event_kind: Option<&'static str>,
    event_count: u64,
    observed: ObservedUsage,
}

impl StreamUsage {
    fn push(&mut self, bytes: &[u8]) {
        for part in bytes.split_inclusive(|byte| *byte == b'\n') {
            if self.partial_line.len() + part.len() > MAX_SSE_EVENT_BYTES {
                self.line_too_long = true;
                self.partial_line.clear();
            }
            if !self.line_too_long {
                self.partial_line.extend_from_slice(part);
            }
            if part.ends_with(b"\n") {
                if self.line_too_long {
                    self.event_too_long = true;
                    self.line_too_long = false;
                } else {
                    let mut line = std::mem::take(&mut self.partial_line);
                    line.pop();
                    self.read_line(line.strip_suffix(b"\r").unwrap_or(&line));
                    line.clear();
                    self.partial_line = line;
                }
            }
        }
    }

    fn read_line(&mut self, line: &[u8]) {
        if line.is_empty() {
            if !self.event_too_long {
                self.read_event();
            }
            self.data.clear();
            self.event_too_long = false;
            self.event_kind = None;
        } else if let Some(name) = line.strip_prefix(b"event:") {
            self.event_count += 1;
            self.event_kind = match name.strip_prefix(b" ").unwrap_or(name) {
                b"message_start" => Some("message_start"),
                b"message_delta" => Some("message_delta"),
                b"message_stop" => Some("message_stop"),
                b"error" => Some("error"),
                _ => None,
            };
        } else if let Some(data) = line.strip_prefix(b"data:") {
            let data = data.strip_prefix(b" ").unwrap_or(data);
            if self.data.len() + data.len() + 1 > MAX_SSE_EVENT_BYTES {
                self.event_too_long = true;
            }
            if !self.event_too_long {
                self.data.extend_from_slice(data);
                self.data.push(b'\n');
            }
        }
    }

    fn read_event(&mut self) {
        let Ok(data) = serde_json::from_slice::<Value>(&self.data) else {
            return;
        };
        match data.get("type").and_then(Value::as_str).or(self.event_kind) {
            Some("message_start") => {
                if let Some(message) = data.get("message") {
                    self.observed.read_message(message);
                }
            }
            Some("message_delta") => self.observed.merge_counters(&data),
            Some("message_stop") => self.observed.complete = true,
            Some("error") => self.observed.failed = true,
            _ => {}
        }
    }
}
