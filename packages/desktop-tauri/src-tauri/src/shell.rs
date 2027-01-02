use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

use serde::Deserialize;
use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, CloseRequestApi, Manager, PhysicalPosition, PhysicalSize, State, WebviewWindow, Wry,
};
use tauri_plugin_notification::NotificationExt;

use crate::{
    autostart::{self, AutostartStatus},
    deep_link,
    settings::{self, AppConfig, CloseBehavior, DesktopSettings, ServerResult, SettingsPatch},
    window_state::{self, WindowGeometry},
};

pub static QUITTING: AtomicBool = AtomicBool::new(false);

const TRAY_ID: &str = "owlsend-tray";
const TRAY_STATUS_ID: &str = "tray-status";
const TRAY_AUTOSTART_ID: &str = "tray-autostart";
const MAX_NOTIFY_TITLE: usize = 120;
const MAX_NOTIFY_BODY: usize = 300;

pub struct ShellState(pub Mutex<ShellInner>);

pub struct ShellInner {
    pub settings: DesktopSettings,
    pub settings_path: PathBuf,
    pub window_path: PathBuf,
    pub geometry: Option<WindowGeometry>,
    pub active_transfers: u32,
    pub tray_label: String,
    pub pending_hash: Option<String>,
    pub page_loaded: bool,
    pub last_geometry_save: Option<Instant>,
}

impl ShellState {
    pub fn new(settings_path: PathBuf, window_path: PathBuf, default_autosave_dir: PathBuf) -> Self {
        let mut settings = settings::load_settings(&settings_path);
        if settings.auto_save.dir.trim().is_empty() {
            settings.auto_save.dir = default_autosave_dir.to_string_lossy().to_string();
            settings::save_settings(&settings_path, &settings);
        }
        let geometry = window_state::load(&window_path);
        Self(Mutex::new(ShellInner {
            settings,
            settings_path,
            window_path,
            geometry,
            active_transfers: 0,
            tray_label: "No active transfers".to_string(),
            pending_hash: None,
            page_loaded: false,
            last_geometry_save: None,
        }))
    }
}

pub struct TrayMenuState {
    status_item: MenuItem<Wry>,
    autostart_item: CheckMenuItem<Wry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayStatus {
    pub active: u32,
    pub label: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferNotifyEvent {
    pub kind: String,
    pub direction: Option<String>,
    pub name: Option<String>,
    pub size: Option<String>,
    pub count: Option<u32>,
    pub reason: Option<String>,
}

fn sanitize_text(input: &str, max_chars: usize) -> String {
    input
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(max_chars)
        .collect()
}

fn privacy_mode(app: &AppHandle) -> bool {
    app.try_state::<ShellState>()
        .map(|state| {
            state
                .0
                .lock()
                .map(|inner| inner.settings.privacy_mode)
                .unwrap_or(false)
        })
        .unwrap_or(false)
}

fn send_notification(app: &AppHandle, title: &str, body: &str) {
    let title = sanitize_text(title, MAX_NOTIFY_TITLE);
    let body = sanitize_text(body, MAX_NOTIFY_BODY);
    if title.is_empty() {
        return;
    }
    let _ = app.notification().builder().title(title).body(body).show();
}

fn format_bytes(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KiB", "MiB", "GiB", "TiB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} {}", UNITS[0])
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

/// Build notification title/body. Privacy mode drops file names, sizes and
/// failure details so the lock screen only shows a generic transfer state.
pub fn format_transfer_notification(
    privacy_mode: bool,
    event: &TransferNotifyEvent,
) -> Option<(String, String)> {
    let kind = event.kind.as_str();
    if !matches!(kind, "start" | "complete" | "error") {
        return None;
    }
    let direction = event.direction.as_deref().unwrap_or("");
    let name = event
        .name
        .as_deref()
        .map(|value| sanitize_text(value, 120))
        .filter(|value| !value.is_empty());
    let size = event
        .size
        .as_deref()
        .map(|value| sanitize_text(value, 40))
        .filter(|value| !value.is_empty());
    let reason = event
        .reason
        .as_deref()
        .map(|value| sanitize_text(value, 160))
        .filter(|value| !value.is_empty());
    let count = event.count.filter(|count| *count > 0 && *count <= 100_000);

    if privacy_mode {
        let body = match kind {
            "start" => {
                if direction == "receive" {
                    "Incoming transfer started"
                } else {
                    "Sending files"
                }
            }
            "complete" => {
                if direction == "receive" {
                    if count.unwrap_or(1) > 1 {
                        "Files received"
                    } else {
                        "File received"
                    }
                } else {
                    "Transfer sent"
                }
            }
            "error" => "A transfer failed",
            _ => return None,
        };
        let title = match kind {
            "start" => "Transfer started",
            "complete" => "Transfer complete",
            "error" => "Transfer failed",
            _ => return None,
        };
        return Some((title.to_string(), body.to_string()));
    }

    let (title, body) = match kind {
        "start" => {
            let verb = if direction == "receive" {
                "Receiving"
            } else {
                "Sending"
            };
            let body = match name.as_deref() {
                Some(name) => format!("{verb} {name}"),
                None => "Transfer started".to_string(),
            };
            ("Transfer started", body)
        }
        "complete" => {
            let body = match (name.as_deref(), count, size.as_deref()) {
                (Some(name), Some(count), _) => {
                    format!("{name} · {count} {}", if count == 1 { "file" } else { "files" })
                }
                (Some(name), None, Some(size)) => format!("{name} · {size}"),
                (Some(name), None, None) => name.to_string(),
                (None, Some(count), _) => {
                    format!("{count} {}", if count == 1 { "file" } else { "files" })
                }
                (None, None, Some(size)) => size.to_string(),
                (None, None, None) => "Transfer complete".to_string(),
            };
            ("Transfer complete", body)
        }
        "error" => {
            let body = match (name.as_deref(), reason.as_deref()) {
                (Some(name), Some(reason)) => format!("{name}: {reason}"),
                (Some(name), None) => name.to_string(),
                (None, Some(reason)) => reason.to_string(),
                (None, None) => "Transfer failed".to_string(),
            };
            ("Transfer failed", body)
        }
        _ => return None,
    };
    Some((title.to_string(), body))
}

pub fn notify_transfer_internal(app: &AppHandle, event: &TransferNotifyEvent) -> Result<(), String> {
    let Some((title, body)) = format_transfer_notification(privacy_mode(app), event) else {
        return Err("invalid notification kind".to_string());
    };
    send_notification(app, &title, &body);
    Ok(())
}

pub fn notify_generic(app: &AppHandle, title: &str, body: &str) -> Result<(), String> {
    if title.len() > MAX_NOTIFY_TITLE || body.len() > MAX_NOTIFY_BODY {
        return Err("notification text too long".to_string());
    }
    let body = if privacy_mode(app) {
        "Open OwlSend to view details.".to_string()
    } else {
        body.to_string()
    };
    send_notification(app, title, &body);
    Ok(())
}

pub fn notify_saved_file(app: &AppHandle, name: &str, size: u64) {
    let event = TransferNotifyEvent {
        kind: "complete".to_string(),
        direction: Some("receive".to_string()),
        name: Some(name.to_string()),
        size: Some(format_bytes(size)),
        count: None,
        reason: None,
    };
    let _ = notify_transfer_internal(app, &event);
}

pub fn notify_saved_folder(app: &AppHandle, name: &str, files: u32) {
    let event = TransferNotifyEvent {
        kind: "complete".to_string(),
        direction: Some("receive".to_string()),
        name: Some(name.to_string()),
        size: None,
        count: Some(files),
        reason: None,
    };
    let _ = notify_transfer_internal(app, &event);
}

// --- Commands ---------------------------------------------------------------

#[tauri::command]
pub fn app_config(state: State<'_, ShellState>) -> Result<AppConfig, String> {
    let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    Ok(AppConfig {
        server_url: inner.settings.server_url.clone(),
    })
}

#[tauri::command]
pub fn settings_get(state: State<'_, ShellState>) -> Result<DesktopSettings, String> {
    let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    Ok(inner.settings.clone())
}

#[tauri::command]
pub fn settings_set(
    state: State<'_, ShellState>,
    patch: SettingsPatch,
) -> Result<DesktopSettings, String> {
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    if let Some(close_behavior) = patch.close_behavior {
        inner.settings.close_behavior = close_behavior;
    }
    if let Some(privacy_mode) = patch.privacy_mode {
        inner.settings.privacy_mode = privacy_mode;
    }
    settings::save_settings(&inner.settings_path, &inner.settings);
    Ok(inner.settings.clone())
}

#[tauri::command]
pub fn server_get(state: State<'_, ShellState>) -> Result<Option<String>, String> {
    let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    Ok(inner.settings.server_url.clone())
}

#[tauri::command]
pub async fn server_test(url: String) -> ServerResult {
    settings::test_server(&url).await
}

#[tauri::command]
pub fn server_set(state: State<'_, ShellState>, url: String) -> Result<ServerResult, String> {
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    if inner.active_transfers > 0 {
        return Ok(ServerResult::err(
            "Finish or cancel active transfers before switching servers.",
            None,
        ));
    }
    let Some(normalized) = settings::normalize_server_url(&url) else {
        return Ok(ServerResult::err(
            "That doesn't look like a valid address.",
            None,
        ));
    };
    inner.settings.server_url = Some(normalized.clone());
    settings::save_settings(&inner.settings_path, &inner.settings);
    Ok(ServerResult::ok(normalized))
}

#[tauri::command]
pub fn autostart_get() -> Result<AutostartStatus, String> {
    autostart::get_status()
}

fn sync_tray_autostart(app: &AppHandle, enabled: bool) {
    if let Some(menu) = app.try_state::<TrayMenuState>() {
        let _ = menu.autostart_item.set_checked(enabled);
    }
}

fn eval_event(app: &AppHandle, name: &str, detail_json: &str) {
    if let Some(window) = app.get_webview_window("main") {
        let name = serde_json::to_string(name).unwrap_or_else(|_| "\"\"".to_string());
        let js = format!(
            "window.dispatchEvent(new CustomEvent({name}, {{ detail: {detail_json} }}));"
        );
        let _ = window.eval(js);
    }
}

#[tauri::command]
pub fn autostart_set(app: AppHandle, enabled: bool) -> Result<AutostartStatus, String> {
    let status = autostart::set_enabled(enabled)?;
    sync_tray_autostart(&app, status.enabled);
    eval_event(&app, "owlsend-autostart", &status.enabled.to_string());
    Ok(status)
}

#[tauri::command]
pub fn notify_transfer(
    app: AppHandle,
    event: TransferNotifyEvent,
) -> Result<(), String> {
    notify_transfer_internal(&app, &event)
}

#[tauri::command]
pub fn tray_set_status(
    app: AppHandle,
    state: State<'_, ShellState>,
    status: TrayStatus,
) -> Result<(), String> {
    let active = status.active.min(999);
    let label = status
        .label
        .as_deref()
        .map(|value| sanitize_text(value, 120))
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            if active == 0 {
                "No active transfers".to_string()
            } else if active == 1 {
                "1 active transfer".to_string()
            } else {
                format!("{active} active transfers")
            }
        });
    {
        let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
        inner.active_transfers = active;
        inner.tray_label = label.clone();
    }
    if let Some(menu) = app.try_state::<TrayMenuState>() {
        let _ = menu.status_item.set_text(&label);
    }
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tooltip = if active == 0 {
            "OwlSend".to_string()
        } else {
            format!("OwlSend — {label}")
        };
        let _ = tray.set_tooltip(Some(tooltip));
    }
    Ok(())
}

// --- Tray -------------------------------------------------------------------

pub fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let send_item = MenuItem::with_id(app, "tray-send", "Send files", true, None::<&str>)?;
    let receive_item =
        MenuItem::with_id(app, "tray-receive", "Receive by code", true, None::<&str>)?;
    let status_item =
        MenuItem::with_id(app, TRAY_STATUS_ID, "No active transfers", false, None::<&str>)?;
    let separator_one = PredefinedMenuItem::separator(app)?;
    let open_item = MenuItem::with_id(app, "tray-open", "Open window", true, None::<&str>)?;
    let autostart_enabled = autostart::get_status().map(|s| s.enabled).unwrap_or(false);
    let autostart_item = CheckMenuItem::with_id(
        app,
        TRAY_AUTOSTART_ID,
        "Start with Windows",
        true,
        autostart_enabled,
        None::<&str>,
    )?;
    let separator_two = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "tray-quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &send_item,
            &receive_item,
            &status_item,
            &separator_one,
            &open_item,
            &autostart_item,
            &separator_two,
            &quit_item,
        ],
    )?;
    let icon = Image::from_bytes(include_bytes!("../icons/tray.png"))?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("OwlSend")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| on_tray_menu_event(app, event.id.as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    app.manage(TrayMenuState {
        status_item,
        autostart_item,
    });
    Ok(())
}

fn on_tray_menu_event(app: &AppHandle, id: &str) {
    match id {
        "tray-send" => {
            show_main_window(app);
            navigate_view(app, "send");
        }
        "tray-receive" => {
            show_main_window(app);
            navigate_view(app, "receive");
        }
        "tray-open" => show_main_window(app),
        TRAY_AUTOSTART_ID => {
            let current = autostart::get_status().map(|s| s.enabled).unwrap_or(false);
            match autostart::set_enabled(!current) {
                Ok(status) => {
                    sync_tray_autostart(app, status.enabled);
                    eval_event(app, "owlsend-autostart", &status.enabled.to_string());
                }
                Err(_) => sync_tray_autostart(app, current),
            }
        }
        "tray-quit" => request_quit(app),
        _ => {}
    }
}

pub fn request_quit(app: &AppHandle) {
    let active = app
        .try_state::<ShellState>()
        .map(|state| {
            state
                .0
                .lock()
                .map(|inner| inner.active_transfers)
                .unwrap_or(0)
        })
        .unwrap_or(0);
    if active > 0 {
        show_main_window(app);
        let _ = notify_generic(
            app,
            "Transfer in progress",
            "Finish or cancel the active transfer before quitting OwlSend.",
        );
        return;
    }
    if let Some(window) = app.get_webview_window("main") {
        save_geometry_now(app, &window);
    }
    QUITTING.store(true, Ordering::SeqCst);
    app.exit(0);
}

// --- Window, geometry, close behavior ---------------------------------------

pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn navigate_view(app: &AppHandle, view: &str) {
    if !matches!(view, "send" | "receive" | "contacts" | "history" | "settings") {
        return;
    }
    let detail = serde_json::to_string(view).unwrap_or_else(|_| "\"send\"".to_string());
    eval_event(app, "owlsend-navigate", &detail);
}

#[cfg(windows)]
fn window_is_maximized(window: &WebviewWindow) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::IsZoomed;
    window
        .hwnd()
        .map(|hwnd| unsafe { IsZoomed(hwnd.0 as *mut core::ffi::c_void) != 0 })
        .unwrap_or(false)
}

#[cfg(not(windows))]
fn window_is_maximized(window: &WebviewWindow) -> bool {
    window.is_maximized().unwrap_or(false)
}

fn capture_normal_geometry(window: &WebviewWindow) -> Option<(i32, i32, u32, u32)> {
    if window.is_minimized().unwrap_or(false) || window_is_maximized(window) {
        return None;
    }
    let position = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    if size.width < 100 || size.height < 100 {
        return None;
    }
    Some((position.x, position.y, size.width, size.height))
}

pub fn on_window_geometry_event(app: &AppHandle, window: &WebviewWindow) {
    let Some(state) = app.try_state::<ShellState>() else {
        return;
    };
    let Ok(mut inner) = state.0.lock() else {
        return;
    };
    let maximized = window_is_maximized(window);
    if let Some((x, y, width, height)) = capture_normal_geometry(window) {
        inner.geometry = Some(WindowGeometry {
            x,
            y,
            width,
            height,
            maximized,
        });
    } else if let Some(geometry) = inner.geometry.as_mut() {
        geometry.maximized = maximized;
    }
    let now = Instant::now();
    let due = inner
        .last_geometry_save
        .map(|last| now.duration_since(last) >= Duration::from_millis(300))
        .unwrap_or(true);
    if due {
        if let Some(geometry) = inner.geometry.clone() {
            window_state::save(&inner.window_path, &geometry);
            inner.last_geometry_save = Some(now);
        }
    }
}

pub fn save_geometry_now(app: &AppHandle, window: &WebviewWindow) {
    let Some(state) = app.try_state::<ShellState>() else {
        return;
    };
    let Ok(mut inner) = state.0.lock() else {
        return;
    };
    let maximized = window_is_maximized(window);
    if let Some((x, y, width, height)) = capture_normal_geometry(window) {
        inner.geometry = Some(WindowGeometry {
            x,
            y,
            width,
            height,
            maximized,
        });
    } else if let Some(geometry) = inner.geometry.as_mut() {
        geometry.maximized = maximized;
    }
    if let Some(geometry) = inner.geometry.clone() {
        window_state::save(&inner.window_path, &geometry);
        inner.last_geometry_save = Some(Instant::now());
    }
}

pub fn restore_window(app: &AppHandle, window: &WebviewWindow, start_hidden: bool) {
    let saved = app
        .try_state::<ShellState>()
        .and_then(|state| state.0.lock().ok().and_then(|inner| inner.geometry.clone()));
    if let Some(geometry) = saved {
        let monitors: Vec<(i32, i32, u32, u32)> = window
            .available_monitors()
            .map(|list| {
                list.into_iter()
                    .map(|monitor| {
                        let position = monitor.position();
                        let size = monitor.size();
                        (position.x, position.y, size.width, size.height)
                    })
                    .collect()
            })
            .unwrap_or_default();
        if let Some(plan) = window_state::restore_geometry(&geometry, &monitors) {
            let _ = window.set_size(PhysicalSize::new(plan.width, plan.height));
            let _ = window.set_position(PhysicalPosition::new(plan.x, plan.y));
            if plan.maximized {
                let _ = window.maximize();
            }
        }
    }
    if !start_hidden {
        let _ = window.show();
        let _ = window.set_focus();
    }
    if let Some(state) = app.try_state::<ShellState>() {
        if let Ok(mut inner) = state.0.lock() {
            if inner.geometry.is_none() {
                if let Some((x, y, width, height)) = capture_normal_geometry(window) {
                    inner.geometry = Some(WindowGeometry {
                        x,
                        y,
                        width,
                        height,
                        maximized: false,
                    });
                }
            }
        }
    }
}

pub fn on_close_requested(app: &AppHandle, window: &WebviewWindow, api: &CloseRequestApi) {
    if QUITTING.load(Ordering::SeqCst) {
        return;
    }
    api.prevent_close();
    save_geometry_now(app, window);
    let (behavior, active) = app
        .try_state::<ShellState>()
        .and_then(|state| {
            state.0.lock().ok().map(|inner| {
                (
                    inner.settings.close_behavior,
                    inner.active_transfers,
                )
            })
        })
        .unwrap_or((CloseBehavior::Tray, 0));
    match behavior {
        CloseBehavior::Tray => {
            let _ = window.hide();
        }
        CloseBehavior::Quit if active > 0 => {
            let _ = window.hide();
            let _ = notify_generic(
                app,
                "Transfer in progress",
                "OwlSend stays in the tray so the active transfer can finish.",
            );
        }
        CloseBehavior::Quit => {
            QUITTING.store(true, Ordering::SeqCst);
            app.exit(0);
        }
    }
}

// --- Deep links -------------------------------------------------------------

pub fn has_deep_link_arg(args: &[String]) -> bool {
    args.iter()
        .any(|arg| deep_link::parse_deep_link(arg.trim().trim_matches('"')).is_some())
}

pub fn handle_deep_link(app: &AppHandle, raw: &str) {
    let Some(action) = deep_link::parse_deep_link(raw) else {
        return;
    };
    let hash = action.hash();
    if let Some(state) = app.try_state::<ShellState>() {
        if let Ok(mut inner) = state.0.lock() {
            inner.pending_hash = Some(hash);
        }
    }
    show_main_window(app);
    let loaded = app
        .try_state::<ShellState>()
        .map(|state| {
            state
                .0
                .lock()
                .map(|inner| inner.page_loaded)
                .unwrap_or(false)
        })
        .unwrap_or(false);
    if loaded {
        if let Some(window) = app.get_webview_window("main") {
            apply_pending_hash(&window);
        }
    }
}

pub fn on_page_load(app: &AppHandle, window: &WebviewWindow, started: bool) {
    if started {
        reset_transfer_status(app);
    }
    if let Some(state) = app.try_state::<ShellState>() {
        if let Ok(mut inner) = state.0.lock() {
            inner.page_loaded = !started;
        }
    }
    if !started {
        apply_pending_hash(window);
    }
}

pub fn apply_pending_hash(window: &WebviewWindow) {
    let Some(state) = window.app_handle().try_state::<ShellState>() else {
        return;
    };
    let hash = state
        .0
        .lock()
        .ok()
        .and_then(|mut inner| inner.pending_hash.take());
    let Some(hash) = hash else {
        return;
    };
    let already_there = window
        .url()
        .ok()
        .and_then(|url| url.fragment().map(|fragment| format!("#{fragment}")))
        .map(|fragment| fragment == hash)
        .unwrap_or(false);
    let js = if already_there {
        "window.dispatchEvent(new Event(\"hashchange\"));".to_string()
    } else {
        let hash = serde_json::to_string(&hash).unwrap_or_else(|_| "\"\"".to_string());
        format!("window.location.hash = {hash};")
    };
    let _ = window.eval(js);
}

pub fn scan_args_for_deep_link(app: &AppHandle, args: &[String]) {
    for arg in args {
        let candidate = arg.trim().trim_matches('"');
        if deep_link::parse_deep_link(candidate).is_some() {
            handle_deep_link(app, candidate);
            break;
        }
    }
}

pub fn reset_transfer_status(app: &AppHandle) {
    let Some(state) = app.try_state::<ShellState>() else {
        return;
    };
    if let Ok(mut inner) = state.0.lock() {
        inner.active_transfers = 0;
        inner.tray_label = "No active transfers".to_string();
    }
    if let Some(menu) = app.try_state::<TrayMenuState>() {
        let _ = menu.status_item.set_text("No active transfers");
    }
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some("OwlSend"));
    }
}

pub fn register_deep_link_protocol() {
    let _ = deep_link::register_protocol_handler();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: &str, direction: Option<&str>, name: Option<&str>) -> TransferNotifyEvent {
        TransferNotifyEvent {
            kind: kind.to_string(),
            direction: direction.map(|s| s.to_string()),
            name: name.map(|s| s.to_string()),
            size: Some("12.5 MiB".to_string()),
            count: None,
            reason: Some("Interrupted before finishing".to_string()),
        }
    }

    #[test]
    fn privacy_mode_hides_names_sizes_and_reasons() {
        let start = format_transfer_notification(
            true,
            &event("start", Some("receive"), Some("secret-report.pdf")),
        )
        .unwrap();
        assert_eq!(start.0, "Transfer started");
        assert!(!start.1.contains("secret-report"));
        assert_eq!(start.1, "Incoming transfer started");

        let complete = format_transfer_notification(
            true,
            &event("complete", Some("receive"), Some("secret-report.pdf")),
        )
        .unwrap();
        assert_eq!(complete.0, "Transfer complete");
        assert_eq!(complete.1, "File received");

        let error = format_transfer_notification(
            true,
            &event("error", Some("send"), Some("secret-report.pdf")),
        )
        .unwrap();
        assert_eq!(error.0, "Transfer failed");
        assert_eq!(error.1, "A transfer failed");
        assert!(!error.1.contains("secret-report"));
        assert!(!error.1.contains("Interrupted"));
    }

    #[test]
    fn normal_mode_includes_transfer_details() {
        let start = format_transfer_notification(
            false,
            &event("start", Some("receive"), Some("report.pdf")),
        )
        .unwrap();
        assert_eq!(start.1, "Receiving report.pdf");

        let complete = format_transfer_notification(
            false,
            &event("complete", Some("receive"), Some("report.pdf")),
        )
        .unwrap();
        assert_eq!(complete.1, "report.pdf · 12.5 MiB");

        let folder = format_transfer_notification(
            false,
            &TransferNotifyEvent {
                kind: "complete".to_string(),
                direction: Some("receive".to_string()),
                name: Some("photos".to_string()),
                size: None,
                count: Some(3),
                reason: None,
            },
        )
        .unwrap();
        assert_eq!(folder.1, "photos · 3 files");

        let error = format_transfer_notification(
            false,
            &event("error", Some("send"), Some("report.pdf")),
        )
        .unwrap();
        assert_eq!(error.1, "report.pdf: Interrupted before finishing");
    }

    #[test]
    fn rejects_unknown_kind_and_strips_control_characters() {
        assert!(format_transfer_notification(false, &event("weird", None, None)).is_none());
        let (_, body) = format_transfer_notification(
            false,
            &event("complete", Some("receive"), Some("bad\nname\r.pdf")),
        )
        .unwrap();
        assert_eq!(body, "badname.pdf · 12.5 MiB");
    }
}
