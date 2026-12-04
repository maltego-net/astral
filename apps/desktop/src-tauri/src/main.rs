// Без консольного окна в release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    homecrew_desktop::run();
}
