//! Proxy selection and bridge WebSocket connections through an HTTP proxy.
use std::collections::HashMap;
use std::net::IpAddr;

use base64::Engine;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::MaybeTlsStream;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::handshake::client::Response;
use tokio_tungstenite::tungstenite::http::Request;
use url::Url;

fn secure(url: &Url) -> bool {
    matches!(url.scheme(), "https" | "wss")
}

/// Parses a proxy URL; a value without a scheme means `http://`, like curl.
pub(crate) fn parse_proxy(value: &str, source: &str) -> Result<Url, String> {
    let trimmed = value.trim();
    let has_scheme = trimmed
        .split_once("://")
        .map(|(scheme, _)| {
            scheme
                .chars()
                .next()
                .is_some_and(|ch| ch.is_ascii_alphabetic())
                && scheme
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '+' | '-' | '.'))
        })
        .unwrap_or(false);
    let input = if has_scheme {
        trimmed.to_owned()
    } else {
        format!("http://{trimmed}")
    };
    let url = Url::parse(&input).map_err(|_| format!("{source} is not a valid proxy URL"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!(
            "{source} uses an unsupported proxy scheme '{}': OpenTunnel connects through http:// and https:// proxies",
            url.scheme()
        ));
    }
    Ok(url)
}

fn same_address(entry: &str, host: &str) -> bool {
    let (address, bits) = match entry.split_once('/') {
        Some((address, bits)) => (address, Some(bits)),
        None => (entry, None),
    };
    let Ok(entry_ip) = address.parse::<IpAddr>() else {
        return false;
    };
    let Ok(host_ip) = host.parse::<IpAddr>() else {
        return false;
    };
    let mask_and_match = |entry: u128, host: u128, max: u32| match bits {
        None => entry == host,
        Some(bits) => {
            if bits.is_empty() || !bits.chars().all(|ch| ch.is_ascii_digit()) {
                return false;
            }
            let Ok(prefix) = bits.parse::<u32>() else {
                return false;
            };
            if prefix > max {
                return false;
            }
            let mask = if prefix == 0 {
                0
            } else {
                max_mask(max) << (max - prefix)
            };
            (entry & mask) == (host & mask)
        }
    };
    match (entry_ip, host_ip) {
        (IpAddr::V4(entry), IpAddr::V4(host)) => {
            mask_and_match(u32::from(entry) as u128, u32::from(host) as u128, 32)
        }
        (IpAddr::V6(entry), IpAddr::V6(host)) => {
            mask_and_match(u128::from(entry), u128::from(host), 128)
        }
        _ => false,
    }
}

fn max_mask(bits: u32) -> u128 {
    if bits >= 128 {
        u128::MAX
    } else {
        (1u128 << bits) - 1
    }
}

fn proxy_port(url: &Url) -> u16 {
    url.port()
        .unwrap_or_else(|| if secure(url) { 443 } else { 80 })
}

pub(crate) fn bypasses_proxy(url: &Url, no_proxy: &str) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    let port = proxy_port(url);
    for raw in no_proxy
        .to_ascii_lowercase()
        .split(|ch: char| ch.is_whitespace() || ch == ',')
    {
        if raw.is_empty() {
            continue;
        }
        if raw == "*" {
            return true;
        }
        let (entry, entry_port) = split_no_proxy_entry(raw);
        if entry_port.is_some_and(|entry_port| entry_port != port) {
            continue;
        }
        if same_address(&entry, &host) {
            return true;
        }
        let domain = entry
            .strip_prefix("*.")
            .or_else(|| entry.strip_prefix('.'))
            .unwrap_or(&entry);
        if !domain.is_empty() && (host == domain || host.ends_with(&format!(".{domain}"))) {
            return true;
        }
    }
    false
}

fn split_no_proxy_entry(raw: &str) -> (String, Option<u16>) {
    if let Some(rest) = raw.strip_prefix('[') {
        if let Some((entry, tail)) = rest.split_once(']') {
            let port = tail
                .strip_prefix(':')
                .and_then(|value| value.parse::<u16>().ok());
            return (entry.to_owned(), port.or(None));
        }
        return (raw.to_owned(), None);
    }
    let parts: Vec<&str> = raw.split(':').collect();
    if parts.len() == 2 && !parts[1].is_empty() && parts[1].chars().all(|ch| ch.is_ascii_digit()) {
        return (parts[0].to_owned(), parts[1].parse::<u16>().ok());
    }
    (raw.to_owned(), None)
}

pub(crate) fn proxy_from_env(
    url: &Url,
    env: &HashMap<String, String>,
) -> Result<Option<Url>, String> {
    let names: &[&str] = if secure(url) {
        &["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]
    } else {
        &["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
    };
    let Some(name) = names
        .iter()
        .copied()
        .find(|name| env.get(*name).is_some_and(|value| !value.trim().is_empty()))
    else {
        return Ok(None);
    };
    let no_proxy = env
        .get("NO_PROXY")
        .or_else(|| env.get("no_proxy"))
        .map(String::as_str)
        .unwrap_or("");
    if bypasses_proxy(url, no_proxy) {
        return Ok(None);
    }
    parse_proxy(env.get(name).map(String::as_str).unwrap_or(""), name).map(Some)
}

fn current_env() -> HashMap<String, String> {
    std::env::vars().collect()
}

fn selected_proxy(url: &Url, explicit: Option<&Url>) -> Result<Option<Url>, String> {
    match explicit {
        Some(proxy) => Ok(Some(proxy.clone())),
        None => proxy_from_env(url, &current_env()),
    }
}

async fn read_proxy_response(stream: &mut TcpStream) -> Result<String, String> {
    let mut response = Vec::new();
    let mut buffer = [0u8; 1024];
    loop {
        let read = stream
            .read(&mut buffer)
            .await
            .map_err(|error| format!("proxy connect failed: {error}"))?;
        if read == 0 {
            return Err("proxy closed before accepting the tunnel".to_owned());
        }
        response.extend_from_slice(&buffer[..read]);
        if response.windows(4).any(|window| window == b"\r\n\r\n") {
            break;
        }
        if response.len() > 32 * 1024 {
            return Err("proxy response is too large".to_owned());
        }
    }
    String::from_utf8(response).map_err(|_| "proxy response was not text".to_owned())
}

async fn connect_through_proxy(
    proxy: &Url,
    target_host: &str,
    target_port: u16,
) -> Result<TcpStream, String> {
    if proxy.scheme() != "http" {
        return Err(
            "HTTPS proxies are not supported by the tunnel client; use an http:// proxy".to_owned(),
        );
    }
    let proxy_host = proxy
        .host_str()
        .ok_or_else(|| "proxy URL has no host".to_owned())?;
    let proxy_port = proxy.port().unwrap_or(80);
    let mut stream = TcpStream::connect((proxy_host, proxy_port))
        .await
        .map_err(|error| format!("proxy connect failed: {error}"))?;
    let _ = stream.set_nodelay(true);
    let mut request = format!(
        "CONNECT {target_host}:{target_port} HTTP/1.1\r\nHost: {target_host}:{target_port}\r\n"
    );
    if !proxy.username().is_empty() || proxy.password().is_some() {
        let password = proxy.password().unwrap_or("");
        let credentials = format!("{}:{password}", proxy.username());
        let token = base64::engine::general_purpose::STANDARD.encode(credentials.as_bytes());
        request.push_str(&format!("Proxy-Authorization: Basic {token}\r\n"));
    }
    request.push_str("\r\n");
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|error| format!("proxy connect failed: {error}"))?;
    let response = read_proxy_response(&mut stream).await?;
    let status = response.lines().next().unwrap_or("");
    let code = status
        .split_whitespace()
        .nth(1)
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(0);
    if !(200..300).contains(&code) {
        return Err(format!("proxy refused the tunnel: {status}"));
    }
    Ok(stream)
}

/// Opens the bridge WebSocket, honoring an explicit proxy or the environment's proxy.
pub(crate) async fn connect_bridge(
    url: &str,
    request: Request<()>,
    explicit: Option<&Url>,
) -> Result<(WebSocketStream<MaybeTlsStream<TcpStream>>, Response), String> {
    let parsed = Url::parse(url).map_err(|error| format!("invalid bridge URL: {error}"))?;
    let Some(proxy) = selected_proxy(&parsed, explicit)? else {
        return tokio_tungstenite::connect_async(request)
            .await
            .map_err(|error| format!("bridge connect failed: {error}"));
    };
    let host = parsed
        .host_str()
        .ok_or_else(|| "invalid bridge URL: missing host".to_owned())?;
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "invalid bridge URL: missing port".to_owned())?;
    let stream = connect_through_proxy(&proxy, host, port).await?;
    tokio_tungstenite::client_async_tls_with_config(request, stream, None, None)
        .await
        .map_err(|error| format!("bridge connect failed: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_proxy_urls_and_rejects_other_schemes() {
        assert_eq!(
            parse_proxy("127.0.0.1:8080", "The proxy option")
                .unwrap()
                .as_str(),
            "http://127.0.0.1:8080/"
        );
        let error = parse_proxy("socks5://127.0.0.1:1080", "HTTPS_PROXY").unwrap_err();
        assert_eq!(
            error,
            "HTTPS_PROXY uses an unsupported proxy scheme 'socks5': OpenTunnel connects through http:// and https:// proxies"
        );
        assert_eq!(
            parse_proxy("http://[bad", "The proxy option").unwrap_err(),
            "The proxy option is not a valid proxy URL"
        );
    }

    #[test]
    fn no_proxy_entries_match_hosts_domains_and_ranges() {
        let url = Url::parse("https://api.example.test/path").unwrap();
        assert!(bypasses_proxy(&url, "api.example.test"));
        assert!(bypasses_proxy(&url, ".example.test"));
        assert!(bypasses_proxy(&url, "*.example.test"));
        assert!(bypasses_proxy(&url, "other.test, *"));
        assert!(!bypasses_proxy(&url, "api.example.test:8443"));
        assert!(bypasses_proxy(&url, "api.example.test:443"));
        let ip = Url::parse("http://192.0.2.5:80/").unwrap();
        assert!(bypasses_proxy(&ip, "192.0.2.0/24"));
        assert!(!bypasses_proxy(&ip, "192.0.3.0/24"));
        assert!(!bypasses_proxy(&ip, "192.0.2.0/33"));
    }

    #[tokio::test]
    async fn connects_through_an_http_proxy_with_basic_auth() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy_addr = listener.local_addr().unwrap();
        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut byte = [0u8; 1];
            while socket.read_exact(&mut byte).await.is_ok() {
                request.push(byte[0]);
                if request.ends_with(b"\r\n\r\n") {
                    break;
                }
            }
            let _ = seen_tx.send(String::from_utf8_lossy(&request).into_owned());
            let _ = socket
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await;
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        });
        let proxy = Url::parse(&format!("http://user:pass@{proxy_addr}")).unwrap();
        let request = "ws://bridge.example.test:8080/api/tunnel/id/connect"
            .into_client_request()
            .unwrap();
        let result = connect_bridge(
            "ws://bridge.example.test:8080/api/tunnel/id/connect",
            request,
            Some(&proxy),
        )
        .await;
        assert!(result.is_err());
        let seen = seen_rx.await.unwrap();
        assert!(
            seen.starts_with("CONNECT bridge.example.test:8080 HTTP/1.1\r\n"),
            "{seen}"
        );
        assert!(
            seen.contains("Proxy-Authorization: Basic dXNlcjpwYXNz\r\n"),
            "{seen}"
        );
    }

    #[test]
    fn proxy_from_env_prefers_scheme_specific_variables() {
        let secure = Url::parse("https://api.example.test/").unwrap();
        let mut env = HashMap::new();
        env.insert("ALL_PROXY".to_owned(), "http://proxy.test:9000".to_owned());
        env.insert(
            "HTTPS_PROXY".to_owned(),
            "http://secure-proxy.test:9443".to_owned(),
        );
        env.insert("NO_PROXY".to_owned(), "internal.test".to_owned());
        assert_eq!(
            proxy_from_env(&secure, &env).unwrap().unwrap().host_str(),
            Some("secure-proxy.test")
        );
        env.insert("NO_PROXY".to_owned(), "api.example.test".to_owned());
        assert!(proxy_from_env(&secure, &env).unwrap().is_none());
        env.remove("NO_PROXY");
        let plain = Url::parse("http://api.example.test/").unwrap();
        assert_eq!(
            proxy_from_env(&plain, &env).unwrap().unwrap().host_str(),
            Some("proxy.test")
        );
    }
}
