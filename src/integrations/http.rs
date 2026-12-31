use futures_util::future::BoxFuture;
use serde_json::{Map, Value};

/// One outbound HTTP request made by the Google integration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}

/// The status and body of an outbound HTTP request. Body parsing stays with the caller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub body: String,
}

/// The injectable transport behind the Google service and its tools.
pub trait HttpClient: Send + Sync {
    fn send<'a>(&'a self, request: HttpRequest) -> BoxFuture<'a, Result<HttpResponse, String>>;
}

/// The real transport; tests and the tools inject a fake one.
#[derive(Debug, Clone, Default)]
pub struct ReqwestHttp {
    client: reqwest::Client,
}

impl ReqwestHttp {
    pub fn new() -> Self {
        ReqwestHttp::default()
    }
}

impl HttpClient for ReqwestHttp {
    fn send<'a>(&'a self, request: HttpRequest) -> BoxFuture<'a, Result<HttpResponse, String>> {
        Box::pin(async move {
            let method = reqwest::Method::from_bytes(request.method.as_bytes())
                .map_err(|error| error.to_string())?;
            let mut builder = self.client.request(method, &request.url);
            for (name, value) in &request.headers {
                builder = builder.header(name, value);
            }
            if let Some(body) = request.body {
                builder = builder.body(body);
            }
            let response = builder.send().await.map_err(|error| error.to_string())?;
            let status = response.status().as_u16();
            let body = response.text().await.map_err(|error| error.to_string())?;
            Ok(HttpResponse { status, body })
        })
    }
}

/// A response body that is not JSON at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidJson;

/// Parses a JSON object response. A JSON value that is not an object counts as empty, while a
/// body that is not JSON at all is unreadable.
pub fn json_object(body: &str) -> Result<Map<String, Value>, InvalidJson> {
    match serde_json::from_str::<Value>(body) {
        Ok(Value::Object(map)) => Ok(map),
        Ok(_) => Ok(Map::new()),
        Err(_) => Err(InvalidJson),
    }
}

/// The same tolerant parse used by token responses: any unreadable body starts empty.
pub fn json_object_or_empty(body: &str) -> Map<String, Value> {
    json_object(body).unwrap_or_default()
}
