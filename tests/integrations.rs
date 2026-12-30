use axum::Router;
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, Request, StatusCode};
use base64::Engine;
use chrono::{Local, SecondsFormat, TimeZone, Utc};
use futures_util::future::BoxFuture;
use http_body_util::BodyExt;
use kou::integrations::google::{Clock, GOOGLE_SCOPES};
use kou::integrations::{
    GoogleOptions, GoogleService, HttpClient, HttpRequest, HttpResponse, authed_router,
    create_google_tools, public_router,
};
use kou::tools::{Policy, Tool, ToolError, ToolOutput, ToolRegistry};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use tower::ServiceExt;
use url::Url;

const CLIENT_ID: &str = "synthetic-client-id.apps.example.com";
const CLIENT_SECRET: &str = "synthetic-client-secret";
const ACCESS: &str = "synthetic-access-token-111";
const REFRESHED: &str = "synthetic-access-token-222";
const REFRESH: &str = "synthetic-refresh-token-333";
const EMAIL: &str = "person@example.com";
const REDIRECT: &str = "http://127.0.0.1:8788/integrations/google/callback";
const AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const GMAIL_BASE: &str = "https://gmail.googleapis.com/gmail/v1";
const CALENDAR_BASE: &str = "https://www.googleapis.com/calendar/v3";

struct Call {
    url: String,
    authorization: String,
}
#[derive(Default)]
struct Fake {
    calls: Vec<Call>,
    token_params: Vec<Vec<(String, String)>>,
    token_failure: Option<(u16, String)>,
    api_status: u16,
    profile_fails: bool,
    next_page_token: Option<String>,
}
type State = Arc<Mutex<Fake>>;
struct FakeHttp(State);

fn resp(status: u16, body: Value) -> HttpResponse {
    HttpResponse {
        status,
        body: serde_json::to_string(&body).unwrap(),
    }
}
fn param<'a>(params: &'a [(String, String)], key: &str) -> Option<&'a str> {
    params
        .iter()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.as_str())
}
fn b64(text: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(text.as_bytes())
}
impl HttpClient for FakeHttp {
    fn send<'a>(&'a self, request: HttpRequest) -> BoxFuture<'a, Result<HttpResponse, String>> {
        Box::pin(async move {
            let mut state = self.0.lock().unwrap();
            let authorization = request
                .headers
                .iter()
                .find(|(name, _)| name.eq_ignore_ascii_case("authorization"))
                .map(|(_, value)| value.clone())
                .unwrap_or_default();
            let body = request.body.clone().unwrap_or_default();
            state.calls.push(Call {
                url: request.url.clone(),
                authorization,
            });
            let parsed = Url::parse(&request.url).map_err(|error| error.to_string())?;
            if request.url == TOKEN_URL {
                let params: Vec<(String, String)> = url::form_urlencoded::parse(body.as_bytes())
                    .map(|(k, v)| (k.into_owned(), v.into_owned()))
                    .collect();
                let grant = param(&params, "grant_type").unwrap_or_default().to_owned();
                state.token_params.push(params);
                if let Some((status, error)) = state.token_failure.clone() {
                    return Ok(resp(status, json!({ "error": error })));
                }
                return Ok(if grant == "authorization_code" {
                    resp(
                        200,
                        json!({ "access_token": ACCESS, "refresh_token": REFRESH, "expires_in": 3600,
                        "scope": GOOGLE_SCOPES.join(" "), "token_type": "Bearer" }),
                    )
                } else {
                    resp(
                        200,
                        json!({ "access_token": REFRESHED, "expires_in": 3600, "token_type": "Bearer" }),
                    )
                });
            }
            if parsed.path() == "/gmail/v1/users/me/profile" {
                return Ok(if state.profile_fails {
                    resp(503, json!({ "error": "unavailable" }))
                } else {
                    resp(200, json!({ "emailAddress": EMAIL }))
                });
            }
            if state.api_status != 0 {
                return Ok(resp(state.api_status, json!({ "error": "failure" })));
            }
            if parsed.path() == "/gmail/v1/users/me/messages" {
                return Ok(resp(200, json!({ "messages": [{ "id": "msg-1" }] })));
            }
            if let Some(id) = parsed.path().strip_prefix("/gmail/v1/users/me/messages/") {
                let headers = json!([
                    { "name": "From", "value": "Sender <sender@example.com>" }, { "name": "To", "value": EMAIL },
                    { "name": "Subject", "value": "Synthetic subject" },
                    { "name": "Date", "value": "Thu, 17 Dec 2026 10:00:00 +0000" }]);
                if parsed
                    .query_pairs()
                    .any(|(k, v)| k == "format" && v == "metadata")
                {
                    return Ok(resp(
                        200,
                        json!({ "id": id, "snippet": "Synthetic snippet",
                        "payload": { "headers": headers } }),
                    ));
                }
                let part = if id == "msg-html" {
                    json!({ "mimeType": "text/html", "body": { "data": b64("<p>Hello <b>world</b></p>") } })
                } else {
                    json!({ "mimeType": "text/plain", "body": { "data": b64(&"M".repeat(9000)) } })
                };
                return Ok(resp(
                    200,
                    json!({ "id": id, "payload": { "headers": headers, "parts": [part] } }),
                ));
            }
            if parsed.path().starts_with("/calendar/v3/calendars/")
                && parsed.path().ends_with("/events")
            {
                let mut body = json!({ "items": [{ "id": "evt-1", "summary": "Synthetic event",
                    "start": { "dateTime": "2026-12-18T10:00:00Z" },
                    "end": { "dateTime": "2026-12-18T11:00:00Z" }, "location": "Room 1",
                    "description": "D".repeat(600),
                    "attendees": [{ "email": "one@example.com" }, { "email": "two@example.com" }] }] });
                if let Some(token) = &state.next_page_token {
                    body["nextPageToken"] = Value::String(token.clone());
                }
                return Ok(resp(200, body));
            }
            Ok(resp(404, json!({ "error": "not found" })))
        })
    }
}

fn service_with(
    dir: &Path,
    state: &State,
    client_id: &str,
    clock: Option<Clock>,
) -> Arc<GoogleService> {
    let mut o = GoogleOptions::new(dir);
    o.client_id = Some(client_id.to_owned());
    o.client_secret = Some(CLIENT_SECRET.to_owned());
    o.redirect_uri = Some(REDIRECT.to_owned());
    o.auth_url = Some(AUTH_URL.to_owned());
    o.token_url = Some(TOKEN_URL.to_owned());
    o.gmail_base_url = Some(GMAIL_BASE.to_owned());
    o.calendar_base_url = Some(CALENDAR_BASE.to_owned());
    o.http = Some(Arc::new(FakeHttp(state.clone())));
    o.now = clock;
    Arc::new(GoogleService::new(o))
}
fn service_for(dir: &Path, clock: Option<Clock>) -> (Arc<GoogleService>, State) {
    let state: State = Arc::new(Mutex::new(Fake::default()));
    (service_with(dir, &state, CLIENT_ID, clock), state)
}
fn clock_pair(start: i64) -> (Arc<Mutex<i64>>, Clock) {
    let clock = Arc::new(Mutex::new(start));
    let reader = clock.clone();
    (clock, Arc::new(move || *reader.lock().unwrap()))
}
fn pairs(items: &[(&str, &str)]) -> Vec<(String, String)> {
    items
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect()
}
fn token_file(dir: &Path) -> std::path::PathBuf {
    dir.join("integrations").join("google.json")
}
async fn connect(service: &GoogleService) -> String {
    let started = service.start_auth().unwrap();
    let state = Url::parse(&started.url)
        .unwrap()
        .query_pairs()
        .find(|(key, _)| key == "state")
        .map(|(_, value)| value.into_owned())
        .unwrap();
    let result = service
        .handle_callback(&pairs(&[("code", "synthetic-code"), ("state", &state)]))
        .await;
    assert_eq!(result.status, 200);
    started.url
}
fn tools_for(service: Arc<GoogleService>) -> (Arc<dyn Tool>, Arc<dyn Tool>) {
    let tools = create_google_tools(service);
    assert_eq!((tools[0].name(), tools[1].name()), ("gmail", "calendar"));
    (tools[0].clone(), tools[1].clone())
}
fn output(output: kou::tools::ToolOutput) -> Value {
    serde_json::from_str(&output.content).unwrap()
}
fn strip(value: Value) -> Value {
    match value {
        Value::String(text)
            if text.starts_with("<untrusted tool=\"") && text.ends_with("\n</untrusted>") =>
        {
            let start = text.find("\">\n").expect("untrusted header") + 3;
            Value::String(text[start..text.len() - "\n</untrusted>".len()].to_owned())
        }
        Value::Array(items) => Value::Array(items.into_iter().map(strip).collect()),
        Value::Object(map) => Value::Object(map.into_iter().map(|(k, v)| (k, strip(v))).collect()),
        other => other,
    }
}
/// As the model receives it: text from outside comes marked.
async fn through_registry(tool: &Arc<dyn Tool>, args: Value) -> ToolOutput {
    let mut registry = ToolRegistry::new();
    registry.register(tool.clone()).unwrap();
    registry
        .run(&Policy::default(), None, tool.name(), args)
        .await
        .unwrap()
}
fn failure(error: ToolError) -> String {
    match error {
        ToolError::Failed(message) => message,
        other => other.to_string(),
    }
}
async fn call(router: Router, method: &str, uri: &str) -> (StatusCode, HeaderMap, Bytes) {
    let request = Request::builder()
        .method(method)
        .uri(uri)
        .body(Body::empty())
        .unwrap();
    let response = router.oneshot(request).await.unwrap();
    let (status, headers) = (response.status(), response.headers().clone());
    let body = response.into_body().collect().await.unwrap().to_bytes();
    (status, headers, body)
}
fn json_body(body: &Bytes) -> Value {
    serde_json::from_slice(body).unwrap()
}
#[tokio::test]
async fn authorization_url_uses_pkce_and_rejects_bad_callbacks() {
    let dir = tempfile::tempdir().unwrap();
    let (clock, now) = clock_pair(100_000);
    let (service, state) = service_for(dir.path(), Some(now));
    assert_eq!(
        serde_json::to_value(service.status()).unwrap(),
        json!({
        "available": true, "connected": false, "email": "", "scopes": [], "redirectUri": REDIRECT })
    );
    let auth = service.start_auth().unwrap();
    let url = Url::parse(&auth.url).unwrap();
    assert_eq!(
        format!("{}{}", url.origin().ascii_serialization(), url.path()),
        AUTH_URL
    );
    let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
    let scope = GOOGLE_SCOPES.join(" ");
    for (key, value) in [
        ("client_id", CLIENT_ID),
        ("redirect_uri", REDIRECT),
        ("response_type", "code"),
        ("scope", &scope),
        ("access_type", "offline"),
        ("prompt", "consent"),
        ("code_challenge_method", "S256"),
        ("state", &auth.state),
    ] {
        assert_eq!(params.get(key).map(String::as_str), Some(value), "{key}");
    }
    let challenge = params.get("code_challenge").unwrap();
    assert_eq!(challenge.len(), 43);
    assert!(
        challenge
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    );
    let invalid = service
        .handle_callback(&pairs(&[
            ("code", "synthetic-code"),
            ("state", "not-a-state"),
        ]))
        .await;
    assert_eq!(invalid.status, 400);
    assert!(
        invalid.html.contains("invalid or has already been used")
            && !token_file(dir.path()).exists()
    );
    let denied_state = service.start_auth().unwrap().state;
    let denied = service
        .handle_callback(&pairs(&[
            ("error", "access_denied"),
            ("state", &denied_state),
        ]))
        .await;
    assert_eq!(denied.status, 400);
    assert!(denied.html.contains("cancelled or denied"));
    let reused = service
        .handle_callback(&pairs(&[
            ("code", "synthetic-code"),
            ("state", &denied_state),
        ]))
        .await;
    assert_eq!(reused.status, 400);
    assert!(state.lock().unwrap().token_params.is_empty());
    let expired_state = service.start_auth().unwrap().state;
    *clock.lock().unwrap() += 10 * 60_000 + 1;
    let expired = service
        .handle_callback(&pairs(&[
            ("code", "synthetic-code"),
            ("state", &expired_state),
        ]))
        .await;
    assert_eq!(expired.status, 400);
    assert!(expired.html.contains("expired") && state.lock().unwrap().token_params.is_empty());
    assert!(!token_file(dir.path()).exists());
    state.lock().unwrap().token_failure = Some((400, "invalid_grant".to_owned()));
    let failed_state = service.start_auth().unwrap().state;
    let failed = service
        .handle_callback(&pairs(&[
            ("code", "synthetic-code"),
            ("state", &failed_state),
        ]))
        .await;
    assert_eq!(failed.status, 400);
    assert!(failed.html.contains("Connect the account again") && !token_file(dir.path()).exists());
}
#[tokio::test]
async fn callback_stores_private_tokens_reads_tolerantly_and_disconnects() {
    let dir = tempfile::tempdir().unwrap();
    let (_, now) = clock_pair(100_000);
    let (service, state) = service_for(dir.path(), Some(now));
    let auth_url = Url::parse(&connect(&service).await).unwrap();
    let challenge = auth_url
        .query_pairs()
        .find(|(k, _)| k == "code_challenge")
        .unwrap()
        .1
        .into_owned();
    let params = state.lock().unwrap().token_params[0].clone();
    for (key, value) in [
        ("code", "synthetic-code"),
        ("client_id", CLIENT_ID),
        ("client_secret", CLIENT_SECRET),
        ("redirect_uri", REDIRECT),
        ("grant_type", "authorization_code"),
    ] {
        assert_eq!(param(&params, key), Some(value), "{key}");
    }
    let verifier = param(&params, "code_verifier").unwrap();
    let computed = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(Sha256::digest(verifier.as_bytes()));
    assert_eq!(computed, challenge);
    let file = token_file(dir.path());
    let raw = fs::read_to_string(&file).unwrap();
    let stored: Value = serde_json::from_str(&raw).unwrap();
    assert_eq!(stored["accessToken"], ACCESS);
    assert_eq!(stored["refreshToken"], REFRESH);
    assert_eq!(stored["email"], EMAIL);
    assert_eq!(stored["expiresAt"], 100_000 + 3_600_000);
    assert!(
        stored["scopes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s == "https://www.googleapis.com/auth/gmail.readonly")
    );
    assert!(!raw.contains(CLIENT_SECRET));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let status = service.status();
    assert!(status.connected && status.email == EMAIL);
    assert!(
        status
            .scopes
            .iter()
            .any(|s| s == "https://www.googleapis.com/auth/calendar.events.readonly")
    );
    let status_text = serde_json::to_string(&status).unwrap();
    assert!(
        !status_text.contains(ACCESS)
            && !status_text.contains(REFRESH)
            && !status_text.contains(CLIENT_SECRET)
    );
    let disconnected = service.disconnect().unwrap();
    assert!(!disconnected.connected && disconnected.email.is_empty());
    assert!(!file.exists() && !service.disconnect().unwrap().connected);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, "not json").unwrap();
    assert!(!service.status().connected);
    fs::write(&file, r#"{"accessToken":"only-a-token"}"#).unwrap();
    assert!(
        !service.status().connected && !service.disconnect().unwrap().connected && !file.exists()
    );
    state.lock().unwrap().profile_fails = true;
    connect(&service).await;
    assert!(service.status().connected && service.status().email.is_empty());
}
#[tokio::test]
async fn gmail_and_calendar_tools_return_marked_results_without_tokens() {
    let dir = tempfile::tempdir().unwrap();
    let (_, now) = clock_pair(100_000);
    let (service, state) = service_for(dir.path(), Some(now));
    connect(&service).await;
    let (gmail, calendar) = tools_for(service);
    let gmail_schema = gmail.parameters();
    assert_eq!(gmail_schema["type"], "object");
    assert_eq!(gmail_schema["required"], json!(["action"]));
    assert_eq!(
        gmail_schema["properties"]["action"]["enum"],
        json!(["search", "read"])
    );
    assert_eq!(gmail_schema["properties"]["maxResults"]["maximum"], 20);
    let calendar_schema = calendar.parameters();
    assert_eq!(
        calendar_schema["properties"]["action"]["enum"],
        json!(["events"])
    );
    assert_eq!(calendar_schema["properties"]["maxResults"]["maximum"], 50);
    let marked = output(
        through_registry(
            &gmail,
            json!({ "action": "search", "q": "is:unread", "maxResults": 5 }),
        )
        .await,
    );
    assert_eq!(marked[0]["id"], "msg-1");
    assert_eq!(
        marked[0]["subject"],
        "<untrusted tool=\"gmail\">\nSynthetic subject\n</untrusted>"
    );
    assert_eq!(
        marked[0]["snippet"],
        "<untrusted tool=\"gmail\">\nSynthetic snippet\n</untrusted>"
    );
    let found = strip(marked);
    assert_eq!(
        found,
        json!([{ "id": "msg-1", "from": "Sender <sender@example.com>",
        "subject": "Synthetic subject", "date": "Thu, 17 Dec 2026 10:00:00 +0000",
        "snippet": "Synthetic snippet" }])
    );
    {
        let state = state.lock().unwrap();
        let call = state
            .calls
            .iter()
            .find(|call| call.url.contains("/users/me/messages?"))
            .unwrap();
        assert_eq!(call.authorization, format!("Bearer {ACCESS}"));
        let url = Url::parse(&call.url).unwrap();
        let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(params.get("q").map(String::as_str), Some("is:unread"));
        assert_eq!(params.get("maxResults").map(String::as_str), Some("5"));
    }
    let marked_message =
        output(through_registry(&gmail, json!({ "action": "read", "id": "msg-1" })).await);
    assert_eq!(marked_message["id"], "msg-1");
    assert!(
        marked_message["body"]
            .as_str()
            .unwrap()
            .starts_with("<untrusted tool=\"gmail\">\n")
    );
    let message = strip(marked_message);
    assert_eq!(message["id"], "msg-1");
    assert_eq!(message["subject"], "Synthetic subject");
    assert_eq!(message["truncated"], true);
    let body = message["body"].as_str().unwrap();
    assert_eq!(body.chars().count(), 8000);
    assert!(body.ends_with('…'));
    let html_message = strip(output(
        gmail
            .run(json!({ "action": "read", "id": "msg-html" }))
            .await
            .unwrap(),
    ));
    assert_eq!(html_message["body"], "Hello world");
    let marked_calendar = output(
        through_registry(
            &calendar,
            json!({ "action": "events",
        "timeMin": "2026-12-18T00:00:00Z", "timeMax": "2026-12-20T00:00:00Z",
        "calendarId": "team@example.com", "maxResults": 5 }),
        )
        .await,
    );
    assert_eq!(marked_calendar["events"][0]["id"], "evt-1");
    assert_eq!(
        marked_calendar["events"][0]["summary"],
        "<untrusted tool=\"calendar\">\nSynthetic event\n</untrusted>"
    );
    assert!(
        marked_calendar["events"][0]["description"]
            .as_str()
            .unwrap()
            .starts_with("<untrusted tool=\"calendar\">\n")
    );
    let result = strip(marked_calendar);
    assert_eq!(result["events"].as_array().unwrap().len(), 1);
    let event = &result["events"][0];
    assert_eq!(
        json!({ "id": event["id"], "summary": event["summary"], "start": event["start"],
        "end": event["end"], "location": event["location"], "attendees": event["attendees"] }),
        json!({ "id": "evt-1", "summary": "Synthetic event", "start": "2026-12-18T10:00:00Z",
        "end": "2026-12-18T11:00:00Z", "location": "Room 1", "attendees": 2 })
    );
    assert_eq!(event["description"].as_str().unwrap().chars().count(), 500);
    {
        let state = state.lock().unwrap();
        let call = state
            .calls
            .iter()
            .find(|call| call.url.contains("/calendar/v3/calendars/"))
            .unwrap();
        assert_eq!(call.authorization, format!("Bearer {ACCESS}"));
        let url = Url::parse(&call.url).unwrap();
        assert!(url.path().contains("team%40example.com"));
        let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
        for (key, value) in [
            ("singleEvents", "true"),
            ("orderBy", "startTime"),
            ("maxResults", "5"),
            ("timeMin", "2026-12-18T00:00:00.000Z"),
            ("timeMax", "2026-12-20T00:00:00.000Z"),
        ] {
            assert_eq!(params.get(key).map(String::as_str), Some(value), "{key}");
        }
    }
    assert!(result.get("truncated").is_none());
    state.lock().unwrap().next_page_token = Some("more".to_owned());
    let partial = strip(output(
        calendar
            .run(json!({ "timeMin": "2026-12-18", "timeMax": "2026-12-19" }))
            .await
            .unwrap(),
    ));
    assert_eq!(partial["truncated"], true);
    let last_call = state.lock().unwrap().calls.last().unwrap().url.clone();
    let url = Url::parse(&last_call).unwrap();
    let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
    let local_day = |day: u32| {
        Local
            .with_ymd_and_hms(2026, 12, day, 0, 0, 0)
            .single()
            .unwrap()
            .with_timezone(&Utc)
            .to_rfc3339_opts(SecondsFormat::Millis, true)
    };
    assert_eq!(
        params.get("timeMin").map(String::as_str),
        Some(local_day(18).as_str())
    );
    assert_eq!(
        params.get("timeMax").map(String::as_str),
        Some(local_day(19).as_str())
    );
    let text = format!("{found}{message}{html_message}{result}{partial}");
    assert!(!text.contains(ACCESS) && !text.contains(REFRESH));
}
#[tokio::test]
async fn tools_refresh_near_expiry_and_map_errors_without_leaking_tokens() {
    let dir = tempfile::tempdir().unwrap();
    let (clock, now) = clock_pair(100_000);
    let (service, state) = service_for(dir.path(), Some(now));
    connect(&service).await;
    *clock.lock().unwrap() += 3_600_000 - 30_000;
    let (gmail, calendar) = tools_for(service.clone());
    let found = strip(output(
        gmail
            .run(json!({ "action": "search", "query": "from:sender" }))
            .await
            .unwrap(),
    ));
    assert_eq!(found.as_array().unwrap().len(), 1);
    {
        let state = state.lock().unwrap();
        assert_eq!(state.token_params.len(), 2);
        let refresh = &state.token_params[1];
        for (key, value) in [
            ("grant_type", "refresh_token"),
            ("refresh_token", REFRESH),
            ("client_id", CLIENT_ID),
            ("client_secret", CLIENT_SECRET),
        ] {
            assert_eq!(param(refresh, key), Some(value), "{key}");
        }
        let call = state
            .calls
            .iter()
            .rfind(|call| call.url.contains("/users/me/messages?"))
            .unwrap();
        assert_eq!(call.authorization, format!("Bearer {REFRESHED}"));
    }
    let stored: Value =
        serde_json::from_str(&fs::read_to_string(token_file(dir.path())).unwrap()).unwrap();
    assert_eq!(stored["accessToken"], REFRESHED);
    assert_eq!(stored["refreshToken"], REFRESH);
    assert_eq!(stored["email"], EMAIL);
    state.lock().unwrap().api_status = 429;
    let error = failure(
        calendar
            .run(json!({ "action": "events" }))
            .await
            .unwrap_err(),
    );
    assert!(error.contains("rate limit reached (429)"));
    assert!(!error.contains(ACCESS) && !error.contains(REFRESHED) && !error.contains(REFRESH));
    state.lock().unwrap().api_status = 401;
    let unauthorized = failure(
        gmail
            .run(json!({ "action": "search", "query": "from:sender" }))
            .await
            .unwrap_err(),
    );
    assert!(unauthorized.contains("not authorized (401)"));
    assert!(!unauthorized.contains(ACCESS) && !unauthorized.contains(REFRESHED));
    state.lock().unwrap().api_status = 0;
    *clock.lock().unwrap() += 3_600_000;
    state.lock().unwrap().token_failure = Some((400, "invalid_grant".to_owned()));
    let revoked = failure(
        gmail
            .run(json!({ "action": "search", "query": "from:sender" }))
            .await
            .unwrap_err(),
    );
    assert!(revoked.contains("Connect the account again"));
    assert!(
        !revoked.contains(ACCESS) && !revoked.contains(REFRESH) && !revoked.contains(REFRESHED)
    );
    service.disconnect().unwrap();
    let disconnected = failure(
        gmail
            .run(json!({ "action": "search", "query": "x" }))
            .await
            .unwrap_err(),
    );
    assert!(disconnected.contains("not connected"));
}
#[tokio::test]
async fn routers_keep_callback_public_and_expose_status_auth_and_disconnect() {
    let dir = tempfile::tempdir().unwrap();
    let (service, _) = service_for(dir.path(), None);
    let public = public_router(service.clone());
    let authed = authed_router(service);
    let (status, _, body) = call(authed.clone(), "GET", "/integrations/google").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        json_body(&body),
        json!({ "available": true, "connected": false, "email": "",
        "scopes": [], "redirectUri": REDIRECT })
    );
    let (status, _, body) = call(authed.clone(), "POST", "/integrations/google/auth").await;
    assert_eq!(status, StatusCode::OK);
    let auth_url = Url::parse(json_body(&body)["url"].as_str().unwrap()).unwrap();
    let auth_state = auth_url
        .query_pairs()
        .find(|(k, _)| k == "state")
        .unwrap()
        .1
        .into_owned();
    let (status, headers, body) = call(
        public.clone(),
        "GET",
        &format!("/integrations/google/callback?code=synthetic-code&state={auth_state}"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers.get("content-type").unwrap(),
        "text/html; charset=utf-8"
    );
    assert_eq!(headers.get("cache-control").unwrap(), "no-store");
    let html = String::from_utf8(body.to_vec()).unwrap();
    assert!(html.contains(EMAIL) && !html.contains(ACCESS));
    let (status, headers, _) = call(
        public.clone(),
        "GET",
        "/integrations/google/callback?error=access_denied&state=invalid",
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        headers.get("content-type").unwrap(),
        "text/html; charset=utf-8"
    );
    assert_eq!(headers.get("cache-control").unwrap(), "no-store");
    let (_, _, body) = call(authed.clone(), "GET", "/integrations/google").await;
    let connected = json_body(&body);
    assert!(connected["connected"] == true && connected["email"] == EMAIL);
    assert!(
        connected["scopes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|scope| scope == "openid")
    );
    let (status, _, body) = call(authed.clone(), "POST", "/integrations/google/disconnect").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json_body(&body)["connected"], false);
    let (_, _, body) = call(authed, "GET", "/integrations/google").await;
    assert_eq!(json_body(&body)["connected"], false);
    let (status, _, _) = call(public, "GET", "/integrations/google").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let state: State = Arc::new(Mutex::new(Fake::default()));
    let unavailable_service = service_with(dir.path(), &state, "", None);
    assert!(!unavailable_service.status().available);
    assert!(
        unavailable_service
            .start_auth()
            .unwrap_err()
            .to_string()
            .contains("GOOGLE_CLIENT_ID")
    );
    let unavailable = authed_router(unavailable_service);
    let (_, _, body) = call(unavailable.clone(), "GET", "/integrations/google").await;
    assert_eq!(json_body(&body)["available"], false);
    let (status, _, body) = call(unavailable, "POST", "/integrations/google/auth").await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(
        json_body(&body)["error"]
            .as_str()
            .unwrap()
            .contains("GOOGLE_CLIENT_ID")
    );
}
