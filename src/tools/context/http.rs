//! HTTP helpers: capped body reads and manual redirect walking that drops credentials.
use std::collections::BTreeMap;

use futures_util::StreamExt;
use reqwest::header::LOCATION;
use reqwest::{Client, Method, Response, Url, redirect::Policy};

const MAX_REDIRECT_HOPS: usize = 5;

/// Reads an HTTP body with a hard byte cap so a hostile server cannot exhaust memory.
pub async fn read_capped(response: Response, max_bytes: usize) -> Result<Vec<u8>, String> {
    let declared = response
        .headers()
        .get("content-length")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok());
    if let Some(declared) = declared
        && declared > max_bytes as u64
    {
        return Err(format!(
            "response too large ({declared} bytes > {max_bytes})"
        ));
    }
    let mut stream = response.bytes_stream();
    let mut out = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|error| error.to_string())?;
        if out.len() + chunk.len() > max_bytes {
            return Err(format!("response exceeded {max_bytes} bytes"));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

#[derive(Debug, Clone, Default)]
pub struct PublicFetchInit {
    pub method: Option<String>,
    pub headers: BTreeMap<String, String>,
    pub body: Option<Vec<u8>>,
}

#[derive(Debug, Clone, Default)]
pub struct FetchPublicOptions {
    pub redirects: Option<usize>,
    /// Test seam: a client already configured with manual redirects.
    pub client: Option<Client>,
}

fn origin_of(url: &Url) -> String {
    format!(
        "{}://{}:{}",
        url.scheme(),
        url.host_str().unwrap_or(""),
        url.port_or_known_default().unwrap_or(0)
    )
}

/// Walks redirect hops by hand: the count is capped and authorization/cookie are dropped when
/// the origin changes. No address filtering, by product decision.
pub async fn fetch_public(
    url: &str,
    init: &PublicFetchInit,
    opts: &FetchPublicOptions,
) -> Result<Response, String> {
    let client = match &opts.client {
        Some(client) => client.clone(),
        None => Client::builder()
            .redirect(Policy::none())
            .no_proxy()
            .build()
            .map_err(|error| error.to_string())?,
    };
    let method = match &init.method {
        Some(method) => Method::from_bytes(method.as_bytes()).map_err(|error| error.to_string())?,
        None => Method::GET,
    };
    let mut hops = opts.redirects.unwrap_or(MAX_REDIRECT_HOPS);
    let mut current = Url::parse(url).map_err(|error| error.to_string())?;
    let mut headers = init.headers.clone();
    let mut origin = origin_of(&current);
    loop {
        let mut request = client.request(method.clone(), current.clone());
        for (name, value) in &headers {
            request = request.header(name, value);
        }
        if let Some(body) = &init.body {
            request = request.body(body.clone());
        }
        let response = request.send().await.map_err(|error| error.to_string())?;
        let status = response.status().as_u16();
        let location = response
            .headers()
            .get(LOCATION)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let Some(location) = location else {
            return Ok(response);
        };
        if !(300..400).contains(&status) {
            return Ok(response);
        }
        if hops == 0 {
            return Err(format!("too many redirects at {current}"));
        }
        hops -= 1;
        let next = current.join(&location).map_err(|error| error.to_string())?;
        let next_origin = origin_of(&next);
        if next_origin != origin {
            headers.retain(|key, _| {
                let lower = key.to_ascii_lowercase();
                lower != "authorization" && lower != "cookie"
            });
            origin = next_origin;
        }
        drop(response);
        current = next;
    }
}
