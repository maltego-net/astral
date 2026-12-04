//! Окно-остров: сверху по центру основного монитора, не забирает фокус, прячется, пока на экране полноэкранное приложение.
//! Свёрнутая пилюля всегда пропускает клики (вкладки браузера под ней работают); раскрывается, когда курсор упёрся
//! в верхний край экрана над ней, сворачивается, когда курсор ушёл. Наведение решаем здесь, а не DOM-событиями:
//! переключение click-through рождает в WebView ложные mouseleave — отсюда было мигание.
use crate::State;
use std::sync::atomic::{AtomicIsize, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, WebviewWindow};

/// Край экрана: курсор не ниже стольких логических px от верха и над пилюлей (± ZONE_SIDE).
const EDGE: f64 = 2.0;
const ZONE_SIDE: f64 = 60.0;
/// Раскрытая пилюля держит мышь в своём прямоугольнике плюс поле.
const MARGIN: f64 = 16.0;
/// Тики по 50 мс: у края 150 мс — раскрыть (пролёт к вкладке не считается), вне пилюли 400 мс — свернуть.
const DWELL: u32 = 3;
const LINGER: u32 = 8;

pub fn setup(app: &AppHandle) {
    let Some(w) = app.get_webview_window("island") else { return };
    place(&w);
    let _ = w.set_ignore_cursor_events(true);
    let _ = w.show();

    let app = app.clone();
    std::thread::spawn(move || {
        let mut ignoring = true;
        let mut hidden = false;
        let mut tick = 0u32;
        let (mut dwell, mut away, mut armed) = (0u32, 0u32, true);
        loop {
            std::thread::sleep(Duration::from_millis(50));
            let Some(w) = app.get_webview_window("island") else { return };
            let state = app.state::<State>();

            // раз в 2 с: полноэкранная игра / видео / презентация → прячемся
            tick += 1;
            if tick % 40 == 0 {
                let busy = state.hide_in_fullscreen() && fullscreen_busy();
                if busy != hidden {
                    hidden = busy;
                    let _ = if busy { w.hide() } else { w.show() };
                    let _ = app.emit("visibility", !busy);
                }
            }
            if hidden {
                continue;
            }

            let (x, y, rw, rh, open) = *state.rect.lock().unwrap();
            let cursor = (|| {
                let c = app.cursor_position().ok()?;
                let pos = w.outer_position().ok()?;
                let k = w.scale_factor().ok()?;
                Some(((c.x - pos.x as f64) / k, (c.y - pos.y as f64) / k))
            })();
            let Some((cx, cy)) = cursor else { continue };
            if rw <= 0.0 {
                continue;
            }
            let at_edge = (-1.0..=EDGE).contains(&cy) && cx >= x - ZONE_SIDE && cx <= x + rw + ZONE_SIDE;
            let near = cx >= x - MARGIN && cx <= x + rw + MARGIN && cy >= y - MARGIN && cy <= y + rh + MARGIN;

            if open {
                away = if near || at_edge { 0 } else { away + 1 };
                if away == LINGER {
                    let _ = app.emit("island-hover", false);
                }
            } else {
                away = 0;
                // после сворачивания курсор должен сначала уйти от края, иначе пилюля сама откроется снова
                if !at_edge {
                    armed = true;
                }
                dwell = if at_edge && armed { dwell + 1 } else { 0 };
                if dwell == DWELL {
                    dwell = 0;
                    armed = false;
                    let _ = app.emit("island-hover", true);
                }
            }

            let catch = open && near;
            if catch == ignoring {
                ignoring = !catch;
                let _ = w.set_ignore_cursor_events(ignoring);
            }
        }
    });
}

/// Прижато к верху основного монитора, по центру.
fn place(w: &WebviewWindow) {
    let (Ok(Some(m)), Ok(size)) = (w.primary_monitor(), w.outer_size()) else { return };
    let x = m.position().x + (m.size().width as i32 - size.width as i32) / 2;
    let _ = w.set_position(PhysicalPosition::new(x, m.position().y));
}

/// Окно, где я печатал до пилюли: ему вернётся клавиатура.
static PREV: AtomicIsize = AtomicIsize::new(0);

/// Окно создано `focusable: false` (WS_EX_NOACTIVATE через флаг tao — ручной стиль tao стирает при каждом
/// переключении click-through). on — разрешить фокус и стать активным окном (set_focus в tao обходит запрет
/// SetForegroundWindow); off — снова без фокуса, клавиатура возвращается прежнему окну.
pub fn keyboard(w: &WebviewWindow, on: bool) {
    let _ = w.set_focusable(on);
    if on {
        remember_foreground(w);
        let _ = w.set_focus();
    } else {
        restore_foreground(w);
    }
}

#[cfg(windows)]
fn remember_foreground(w: &WebviewWindow) {
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    let Ok(me) = w.hwnd() else { return };
    let fg = unsafe { GetForegroundWindow() };
    if fg.0 as isize != me.0 as isize {
        PREV.store(fg.0 as isize, Ordering::SeqCst);
    }
}
#[cfg(windows)]
fn restore_foreground(w: &WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, SetForegroundWindow};
    let prev = PREV.swap(0, Ordering::SeqCst);
    let Ok(me) = w.hwnd() else { return };
    unsafe {
        if prev != 0 && GetForegroundWindow().0 as isize == me.0 as isize {
            let _ = SetForegroundWindow(HWND(prev as _));
        }
    }
}
#[cfg(not(windows))]
fn remember_foreground(_: &WebviewWindow) {}
#[cfg(not(windows))]
fn restore_foreground(_: &WebviewWindow) {}

#[cfg(windows)]
fn fullscreen_busy() -> bool {
    use windows::Win32::UI::Shell::{SHQueryUserNotificationState, QUNS_BUSY, QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN};
    match unsafe { SHQueryUserNotificationState() } {
        Ok(s) => s == QUNS_BUSY || s == QUNS_RUNNING_D3D_FULL_SCREEN || s == QUNS_PRESENTATION_MODE,
        Err(_) => false,
    }
}
#[cfg(not(windows))]
fn fullscreen_busy() -> bool {
    false
}
