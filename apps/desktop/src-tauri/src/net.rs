//! Вся сеть десктопа: REST к оркестратору с токеном из Credential Manager и живое соединение /ui.
//! Токен живёт только здесь — в JS уходят тела ответов и дельты, без заголовков.
use futures_util::StreamExt;
use serde_json::Value;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio_tungstenite::tungstenite::Message;
use url::Url;

const MAX_BODY: usize = 2 * 1024 * 1024;
const SERVICE: &str = "kityz/orchestrator";

pub fn token_get(host: &str) -> Option<String> {
    keyring::Entry::new(SERVICE, host).ok()?.get_password().ok()
}
pub fn token_set(host: &str, token: &str) -> Result<(), String> {
    keyring::Entry::new(SERVICE, host).and_then(|e| e.set_password(token)).map_err(|_| "Could not save the token to Windows Credential Manager".into())
}
pub fn token_forget(host: &str) {
    if let Ok(e) = keyring::Entry::new(SERVICE, host) {
        let _ = e.delete_credential();
    }
}

pub fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none()) // редирект унёс бы токен на другой хост
        .build()
        .expect("http client")
}

/// Ответ для JS: `{ status, data }`, без внутренностей ошибок.
pub async fn request(http: &reqwest::Client, base: &Url, token: Option<&str>, method: &str, path: &str, body: Option<Value>) -> (u16, Value) {
    let Ok(url) = base.join(&format!("api{path}")) else { return (400, serde_json::json!({ "error": "bad path" })) };
    let Ok(m) = reqwest::Method::from_bytes(method.as_bytes()) else { return (400, serde_json::json!({ "error": "bad method" })) };
    let mut rq = http.request(m, url);
    if let Some(t) = token {
        rq = rq.bearer_auth(t);
    }
    if let Some(b) = body {
        rq = rq.json(&b);
    }
    let Ok(mut res) = rq.send().await else { return (0, serde_json::json!({ "error": "orchestrator unreachable" })) };
    let status = res.status().as_u16();
    let mut buf = Vec::new();
    loop {
        match res.chunk().await {
            Ok(Some(c)) => {
                buf.extend_from_slice(&c);
                if buf.len() > MAX_BODY {
                    return (502, serde_json::json!({ "error": "response too large" }));
                }
            }
            Ok(None) => break,
            Err(_) => return (0, serde_json::json!({ "error": "orchestrator unreachable" })),
        }
    }
    (status, serde_json::from_slice(&buf).unwrap_or(Value::Object(Default::default())))
}

/// Держит /ui: билет по REST → WebSocket → каждое сообщение событием `ui-delta`; статус — `ui-status`.
/// Переподключение с паузой 1 → 30 с. Конфиг и токен перечитываются на каждой попытке (после Save в настройках).
pub fn live(app: AppHandle, connected: Arc<AtomicBool>, conf: impl Fn() -> Option<(Url, String)> + Send + 'static) {
    tauri::async_runtime::spawn(async move {
        let http = client();
        let mut attempt = 0u32;
        loop {
            if let Some((base, token)) = conf() {
                let (status, data) = request(&http, &base, Some(&token), "POST", "/ui/ticket", None).await;
                if status == 401 {
                    let _ = app.emit("auth-failed", ());
                }
                if let (200, Some(ticket)) = (status, data.get("ticket").and_then(Value::as_str)) {
                    let mut ws = base.clone();
                    let _ = ws.set_scheme(if base.scheme() == "https" { "wss" } else { "ws" });
                    ws.set_path("/ui");
                    ws.query_pairs_mut().append_pair("ticket", ticket);
                    if let Ok((mut stream, _)) = tokio_tungstenite::connect_async(ws.as_str()).await {
                        attempt = 0;
                        connected.store(true, Ordering::SeqCst);
                        let _ = app.emit("ui-status", true);
                        while let Some(Ok(msg)) = stream.next().await {
                            if let Message::Text(t) = msg {
                                let _ = app.emit("ui-delta", t.as_str());
                            }
                        }
                        connected.store(false, Ordering::SeqCst);
                        let _ = app.emit("ui-status", false);
                    }
                }
            }
            tokio::time::sleep(Duration::from_secs(30.min(1u64 << attempt.min(5)))).await;
            attempt += 1;
        }
    });
}
