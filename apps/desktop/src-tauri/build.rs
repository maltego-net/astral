// Свои команды — через манифест: у каждой появляется permission `allow-<cmd>`, и capabilities решают,
// какому окну что можно (settings_* — только окну настроек).
fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
        "api",
        "live_start",
        "island_rect",
        "island_focus",
        "log",
        "open_web",
        "settings_get",
        "settings_save",
        "settings_test",
        "settings_forget",
    ])))
    .expect("tauri build");
}
