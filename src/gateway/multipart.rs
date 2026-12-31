//! Minimal multipart/form-data parser for the compose route, with the parts the clients send.
pub struct Part {
    pub name: String,
    pub filename: Option<String>,
    pub content_type: Option<String>,
    pub data: Vec<u8>,
}

fn find(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || from > haystack.len() {
        return None;
    }
    haystack[from..]
        .windows(needle.len())
        .position(|window| window == needle)
        .map(|index| index + from)
}

fn boundary_of(content_type: &str) -> Option<String> {
    for parameter in content_type.split(';').skip(1) {
        let parameter = parameter.trim();
        let Some(value) = parameter.strip_prefix("boundary=") else {
            continue;
        };
        let value = value.trim().trim_matches('"');
        if !value.is_empty() {
            return Some(value.to_owned());
        }
    }
    None
}

fn header_value<'a>(headers: &'a str, name: &str) -> Option<&'a str> {
    headers.lines().find_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.trim().eq_ignore_ascii_case(name).then(|| value.trim())
    })
}

fn disposition_param(header: &str, key: &str) -> Option<String> {
    let lowered = header.to_ascii_lowercase();
    let mut search = 0usize;
    while let Some(found) = lowered[search..].find(key) {
        let start = search + found;
        let separated =
            start == 0 || matches!(lowered.as_bytes().get(start - 1), Some(b' ' | b';' | b'\t'));
        let after = &header[start + key.len()..];
        let trimmed = after.trim_start();
        if separated && let Some(rest) = trimmed.strip_prefix('=') {
            let rest = rest.trim_start();
            if let Some(quoted) = rest.strip_prefix('"') {
                let mut value = String::new();
                let mut chars = quoted.chars();
                while let Some(character) = chars.next() {
                    match character {
                        '\\' => {
                            if let Some(escaped) = chars.next() {
                                value.push(escaped);
                            }
                        }
                        '"' => return Some(value),
                        other => value.push(other),
                    }
                }
                return None;
            }
            let value: String = rest.chars().take_while(|c| *c != ';').collect();
            return Some(value.trim().to_owned());
        }
        search = start + key.len();
        if search >= lowered.len() {
            break;
        }
    }
    None
}

fn parse_part(raw: &[u8]) -> Option<Part> {
    let (headers, data) = if let Some(index) = find(raw, b"\r\n\r\n", 0) {
        (&raw[..index], &raw[index + 4..])
    } else if let Some(index) = find(raw, b"\n\n", 0) {
        (&raw[..index], &raw[index + 2..])
    } else {
        return None;
    };
    let headers = std::str::from_utf8(headers).ok()?;
    let disposition = header_value(headers, "content-disposition")?;
    let name = disposition_param(disposition, "name").unwrap_or_default();
    let filename = disposition_param(disposition, "filename");
    let content_type = header_value(headers, "content-type")
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    Some(Part {
        name,
        filename,
        content_type,
        data: data.to_vec(),
    })
}

pub fn parse_multipart(content_type: &str, body: &[u8]) -> Option<Vec<Part>> {
    if !content_type
        .trim_start()
        .to_ascii_lowercase()
        .starts_with("multipart/form-data")
    {
        return None;
    }
    let boundary = boundary_of(content_type)?;
    let delimiter = format!("--{boundary}");
    let delimiter = delimiter.as_bytes();
    let mut position = find(body, delimiter, 0)? + delimiter.len();
    if body.get(position..position + 2) == Some(b"--") {
        return Some(Vec::new());
    }
    if body.get(position..position + 2) == Some(b"\r\n") {
        position += 2;
    } else if body.get(position) == Some(&b'\n') {
        position += 1;
    } else {
        return None;
    }
    let mut parts = Vec::new();
    loop {
        let next = find(body, delimiter, position)?;
        let mut end = next;
        if end >= 2 && &body[end - 2..end] == b"\r\n" {
            end -= 2;
        } else if end >= 1 && body[end - 1] == b'\n' {
            end -= 1;
        }
        if end < position {
            return None;
        }
        parts.push(parse_part(&body[position..end])?);
        let after = next + delimiter.len();
        if body.get(after..after + 2) == Some(b"--") {
            break;
        }
        if body.get(after..after + 2) == Some(b"\r\n") {
            position = after + 2;
        } else if body.get(after) == Some(&b'\n') {
            position = after + 1;
        } else {
            return None;
        }
    }
    Some(parts)
}
