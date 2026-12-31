fn escape_html(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn page_html(title: &str, message: &str) -> String {
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>{}</title></head><body><h1>{}</h1><p>{}</p></body></html>",
        escape_html(title),
        escape_html(title),
        escape_html(message)
    )
}

pub fn success_html(email: &str) -> String {
    let message = if email.is_empty() {
        "Your Google account is connected. You can close this window and return to Kou.".to_owned()
    } else {
        format!("Connected as {email}. You can close this window and return to Kou.")
    };
    page_html("Google account connected", &message)
}

pub fn error_html(message: &str) -> String {
    page_html("Google authorization failed", message)
}
