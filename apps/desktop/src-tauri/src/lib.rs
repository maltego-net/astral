//! Десктоп-остров (4.8): прозрачное окно-пилюля поверх всех окон, токен и сеть — только в Rust.
mod guard;
mod net;
mod window;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Listener, Manager, WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::ShortcutState;
use url::Url;

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub url: Option<String>,
    #[serde(default = "yes")]
    pub hide_in_fullscreen: bool,
}
fn yes() -> bool {
    true
}

fn config_path() -> PathBuf {
    PathBuf::from(std::env::var("APPDATA").unwrap_or_else(|_| ".".into())).join("kityz").join("desktop.json")
}
fn load_config() -> Config {
    std::fs::read(config_path()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Config { url: None, hide_in_fullscreen: true })
}
fn save_config(c: &Config) -> Result<(), String> {
    let p = config_path();
    std::fs::create_dir_all(p.parent().unwrap()).map_err(|e| e.to_string())?;
    std::fs::write(p, serde_json::to_vec_pretty(c).unwrap()).map_err(|e| e.to_string())
}

pub struct State {
    config: Mutex<Config>,
    http: reqwest::Client,
    connected: Arc<AtomicBool>,
    /// Прямоугольник пилюли в логических px окна и раскрыта ли она — для click-through и наведения.
    pub rect: Mutex<(f64, f64, f64, f64, bool)>,
}
impl State {
    fn base(&self) -> Option<Url> {
        self.config.lock().unwrap().url.as_deref().and_then(|u| guard::orchestrator_url(u).ok())
    }
    fn conn(&self) -> Option<(Url, String)> {
        let base = self.base()?;
        let token = net::token_get(base.host_str()?)?;
        Some((base, token))
    }
    pub fn hide_in_fullscreen(&self) -> bool {
        self.config.lock().unwrap().hide_in_fullscreen
    }
}

#[derive(Serialize)]
struct ApiOut {
    status: u16,
    data: Value,
}

#[tauri::command]
async fn api(app: AppHandle, state: tauri::State<'_, State>, method: String, path: String, body: Option<Value>) -> Result<ApiOut, ()> {
    if !guard::route_allowed(&method, &path) {
        return Ok(ApiOut { status: 403, data: serde_json::json!({ "error": "not allowed in desktop" }) });
    }
    let Some((base, token)) = state.conn() else {
        open_settings(&app);
        return Ok(ApiOut { status: 401, data: serde_json::json!({ "error": "not set up" }) });
    };
    let (status, data) = net::request(&state.http, &base, Some(&token), &method, &path, body).await;
    if status == 401 {
        open_settings(&app);
    }
    Ok(ApiOut { status, data })
}

/// Связь запускается при старте; JS узнаёт текущее состояние, чтобы не пропустить первое `ui-status`.
#[tauri::command]
fn live_start(state: tauri::State<'_, State>) -> bool {
    state.connected.load(Ordering::SeqCst)
}

#[tauri::command]
fn island_rect(state: tauri::State<'_, State>, x: f64, y: f64, w: f64, h: f64, open: bool) {
    *state.rect.lock().unwrap() = (x, y, w, h, open);
}

/// Поле ввода в пилюле: взять клавиатуру (окно становится активным) или вернуть её туда, где я был.
#[tauri::command]
fn island_focus(app: AppHandle, on: bool) {
    if let Some(w) = app.get_webview_window("island") {
        window::keyboard(&w, on);
    }
}

/// Ошибки окна-пилюли — в терминал `desktop:dev` (devtools у прозрачного окна сквозь клики не открыть).
#[tauri::command]
fn log(msg: String) {
    eprintln!("[island] {}", msg.chars().take(2000).collect::<String>());
}

/// PWA в браузере — только по адресу оркестратора и только `#/route`.
#[tauri::command]
fn open_web(state: tauri::State<'_, State>, path: Option<String>) {
    let Some(base) = state.base() else { return };
    let hash = path.filter(|p| p.starts_with("#/") && p.bytes().all(|b| b.is_ascii_alphanumeric() || b"#/_-".contains(&b)));
    let url = format!("{}/{}", base.as_str().trim_end_matches('/'), hash.unwrap_or_default());
    let _ = tauri_plugin_opener::open_url(url, None::<&str>);
}

// ---- окно настроек ----

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SettingsView {
    url: Option<String>,
    has_token: bool,
    hide_in_fullscreen: bool,
    autostart: bool,
}

#[tauri::command]
fn settings_get(app: AppHandle, state: tauri::State<'_, State>) -> SettingsView {
    use tauri_plugin_autostart::ManagerExt;
    let c = state.config.lock().unwrap().clone();
    let has_token = state.conn().is_some();
    SettingsView { url: c.url, has_token, hide_in_fullscreen: c.hide_in_fullscreen, autostart: app.autolaunch().is_enabled().unwrap_or(false) }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SettingsIn {
    url: String,
    token: Option<String>,
    hide_in_fullscreen: bool,
    autostart: bool,
}

#[tauri::command]
fn settings_save(app: AppHandle, state: tauri::State<'_, State>, s: SettingsIn) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let base = guard::orchestrator_url(&s.url).map_err(String::from)?;
    if let Some(t) = s.token.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        if t.len() < 32 {
            return Err("The token is too short".into());
        }
        net::token_set(base.host_str().unwrap(), t)?;
    }
    let c = Config { url: Some(base.as_str().to_string()), hide_in_fullscreen: s.hide_in_fullscreen };
    save_config(&c)?;
    *state.config.lock().unwrap() = c;
    let al = app.autolaunch();
    let _ = if s.autostart { al.enable() } else { al.disable() };
    Ok(())
}

#[derive(Serialize)]
struct TestOut {
    version: Option<String>,
    protocol: Option<u64>,
    auth: bool,
}

/// Test connection: /version без токена, затем /agents с токеном (введённым или сохранённым).
#[tauri::command]
async fn settings_test(state: tauri::State<'_, State>, url: String, token: Option<String>) -> Result<TestOut, String> {
    let base = guard::orchestrator_url(&url).map_err(String::from)?;
    let (st, v) = net::request(&state.http, &base, None, "GET", "/version", None).await;
    if st != 200 {
        return Err(if st == 0 { "Orchestrator unreachable".into() } else { format!("Orchestrator answered {st}") });
    }
    let token = token.filter(|t| !t.trim().is_empty()).or_else(|| base.host_str().and_then(net::token_get));
    let auth = match token {
        Some(t) => net::request(&state.http, &base, Some(t.trim()), "GET", "/agents", None).await.0 == 200,
        None => false,
    };
    Ok(TestOut { version: v.get("version").and_then(Value::as_str).map(String::from), protocol: v.get("protocol").and_then(Value::as_u64), auth })
}

#[tauri::command]
fn settings_forget(state: tauri::State<'_, State>) {
    if let Some(h) = state.base().and_then(|b| b.host_str().map(String::from)) {
        net::token_forget(&h);
    }
}

fn open_settings(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("settings") {
        let _ = w.unminimize();
        let _ = w.set_focus();
        return;
    }
    let _ = WebviewWindowBuilder::new(app, "settings", WebviewUrl::App("settings.html".into()))
        .title("Kityz settings")
        .inner_size(460.0, 560.0)
        .resizable(false)
        .build();
}

/// Ctrl+Alt+K: пилюля раскрывается сразу с полем быстрого чата (как Spotlight); повторно — сворачивается.
fn summon(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("island") {
        let _ = w.show();
        let _ = app.emit("island-summon", ());
    }
}

fn toggle_island(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("island") {
        let _ = if w.is_visible().unwrap_or(false) { w.hide() } else { w.show() };
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| open_settings(app)))
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                // ponytail: хоткей зашит (Ctrl+Alt+K); настройку добавить, если будет конфликт с другой программой
                .with_shortcuts(["ctrl+alt+k"])
                .expect("shortcut")
                .with_handler(|app, _, e| {
                    if e.state() == ShortcutState::Pressed {
                        summon(app);
                    }
                })
                .build(),
        )
        .manage(State {
            config: Mutex::new(load_config()),
            http: net::client(),
            connected: Arc::new(AtomicBool::new(false)),
            rect: Mutex::new((0.0, 0.0, 0.0, 0.0, false)),
        })
        .invoke_handler(tauri::generate_handler![api, live_start, island_rect, island_focus, log, open_web, settings_get, settings_save, settings_test, settings_forget])
        .setup(|app| {
            let h = app.handle().clone();
            let menu = Menu::with_items(
                app,
                &[
                    &MenuItem::with_id(app, "toggle", "Show / hide island", true, None::<&str>)?,
                    &MenuItem::with_id(app, "web", "Open Kityz", true, None::<&str>)?,
                    &MenuItem::with_id(app, "settings", "Settings", true, None::<&str>)?,
                    &MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?,
                ],
            )?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Kityz")
                .menu(&menu)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "toggle" => toggle_island(app),
                    "web" => open_web(app.state(), None),
                    "settings" => open_settings(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;

            let connected = app.state::<State>().connected.clone();
            let h2 = h.clone();
            net::live(h.clone(), connected, move || h2.state::<State>().conn());
            let h3 = h.clone();
            app.listen("auth-failed", move |_| open_settings(&h3));

            window::setup(&h);
            if app.state::<State>().conn().is_none() {
                open_settings(&h);
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Kityz");
}
