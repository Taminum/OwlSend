#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request as WsRequest, Response as WsResponse};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tauri::{
    image::Image,
    ipc::{InvokeBody, Request, Response},
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

static QUITTING: AtomicBool = AtomicBool::new(false);
static PENDING_HASH: Mutex<Option<String>> = Mutex::new(None);

const MAX_STREAM_CHUNK: usize = 8 * 1024 * 1024;
const BRIDGE_ACK_BYTES: u64 = 1024 * 1024;
const MAX_FOLDER_WRITE: usize = 64 * 1024 * 1024;
const MAX_PICK_FILES: usize = 4096;
const MAX_PICK_FOLDER_ENTRIES: usize = 20000;
const MAX_PICK_DEPTH: usize = 32;
const MAX_AUTOSAVE_BYTES: usize = 64 * 1024 * 1024;

struct WriteHandle {
    file: File,
    path: PathBuf,
    final_path: Option<PathBuf>,
    expected_size: Option<u64>,
    written: u64,
}

struct FolderStream {
    root: PathBuf,
    final_root: PathBuf,
    raw_folder_name: String,
    safe_folder_name: String,
    #[allow(dead_code)]
    total_bytes: u64,
    entries: HashMap<String, u64>,
    files_done: HashSet<String>,
    has_entries: bool,
}

#[derive(Serialize)]
struct HandleInfo {
    handle: u64,
}

struct ReadHandle {
    file: File,
    size: u64,
}

#[derive(Clone, Serialize, Deserialize)]
struct AutoSaveConfig {
    enabled: bool,
    dir: String,
}

struct StateInner {
    roots: HashMap<u64, PathBuf>,
    last_save_root: Option<PathBuf>,
    writes: HashMap<u64, WriteHandle>,
    folder_streams: HashMap<u64, FolderStream>,
    reads: HashMap<u64, ReadHandle>,
    saved_paths: HashSet<PathBuf>,
    next_id: u64,
    auto_save: AutoSaveConfig,
    config_path: PathBuf,
    bridge_port: u16,
    bridge_token: String,
}

struct AppState(Mutex<StateInner>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SavedFileInfo {
    handle: u64,
    path: String,
    name: String,
    size: u64,
}

#[derive(Serialize)]
struct PickedFile {
    handle: u64,
    name: String,
    size: u64,
    #[serde(rename = "type")]
    mime: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PickedFolderEntry {
    relative_path: String,
    handle: u64,
    name: String,
    size: u64,
    #[serde(rename = "type")]
    mime: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PickedFolder {
    folder_name: String,
    entries: Vec<PickedFolderEntry>,
}

#[derive(Deserialize)]
struct AutoSavePatch {
    enabled: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutoSaveFileArg {
    name: String,
    bytes: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutoSaveFolderFile {
    relative_path: String,
    bytes: Vec<u8>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutoSaveFolderArg {
    folder_name: String,
    files: Vec<AutoSaveFolderFile>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AutoSaveResult {
    saved: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceName {
    name: String,
    platform: String,
}

#[derive(Serialize)]
struct BridgeInfo {
    port: u16,
    token: String,
}

fn env_path(key: &str) -> Option<PathBuf> {
    std::env::var_os(key)
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

fn canonical(path: &Path) -> Result<PathBuf, String> {
    dunce::canonicalize(path).map_err(|e| format!("cannot resolve path: {e}"))
}

fn sanitize_file_name(input: &str) -> String {
    let base = input.rsplit(['/', '\\']).next().unwrap_or("");
    let mut out: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*' | '/' | '\\'))
        .collect();
    while out.ends_with('.') || out.ends_with(' ') {
        out.pop();
    }
    let trimmed = out.trim().trim_start_matches('.');
    let mut name = if trimmed.is_empty() {
        "download.bin".to_string()
    } else {
        trimmed.to_string()
    };
    if name.chars().count() > 180 {
        name = name.chars().take(180).collect();
    }
    if is_reserved_windows_name(&name) {
        name = format!("_{name}");
    }
    name
}

fn is_reserved_windows_name(segment: &str) -> bool {
    let stem = segment.split('.').next().unwrap_or("").to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL"
            | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
            | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
    )
}

fn safe_relative_parts(rel: &str) -> Result<Vec<String>, String> {
    if rel.is_empty() || rel.len() > 4096 || rel.contains('\0') {
        return Err("invalid path".to_string());
    }
    let mut parts = Vec::new();
    for seg in rel.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err("invalid path".to_string());
        }
        if seg.contains('\\') || seg.contains(':') || seg.chars().any(|c| c.is_control()) {
            return Err("invalid path".to_string());
        }
        if seg.ends_with('.') || seg.ends_with(' ') {
            return Err("invalid path".to_string());
        }
        if is_reserved_windows_name(seg) {
            return Err("invalid path".to_string());
        }
        parts.push(seg.to_string());
    }
    Ok(parts)
}

#[cfg(windows)]
fn is_reparse_point(md: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    md.file_attributes() & 0x400 != 0
}

#[cfg(not(windows))]
fn is_reparse_point(_md: &fs::Metadata) -> bool {
    false
}

fn resolve_within(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let parts = safe_relative_parts(rel)?;
    let root_canon = canonical(root)?;
    let mut target = root_canon.clone();
    for part in &parts {
        target.push(part);
        if let Ok(md) = fs::symlink_metadata(&target) {
            if md.file_type().is_symlink() || is_reparse_point(&md) {
                return Err("invalid path".to_string());
            }
        }
    }
    Ok(target)
}

fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let candidate = dir.join(name);
    if !candidate.exists() {
        return candidate;
    }
    let path = Path::new(name);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("file");
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|e| format!(".{e}"))
        .unwrap_or_default();
    for n in 1..100000 {
        let c = dir.join(format!("{stem} ({n}){ext}"));
        if !c.exists() {
            return c;
        }
    }
    dir.join(format!("{stem}-{}{ext}", std::process::id()))
}

fn mime_for(path: &Path) -> String {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("txt") | Some("md") | Some("log") | Some("csv") | Some("json") => "text/plain".to_string(),
        Some("png") => "image/png".to_string(),
        Some("jpg") | Some("jpeg") => "image/jpeg".to_string(),
        Some("pdf") => "application/pdf".to_string(),
        _ => "application/octet-stream".to_string(),
    }
}

fn open_write_handle(state: &State<'_, AppState>, path: &Path) -> Result<SavedFileInfo, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("cannot create directory: {e}"))?;
    }
    let file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(path)
        .map_err(|e| format!("cannot open file: {e}"))?;
    let canon = canonical(path)?;
    let name = canon
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .to_string();
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    let id = inner.next_id;
    inner.next_id += 1;
    inner.writes.insert(
        id,
        WriteHandle {
            file,
            path: canon.clone(),
            final_path: None,
            expected_size: None,
            written: 0,
        },
    );
    inner.saved_paths.insert(canon.clone());
    Ok(SavedFileInfo {
        handle: id,
        path: canon.to_string_lossy().to_string(),
        name,
        size: 0,
    })
}

fn finish_write_handle(inner: &mut StateInner, handle: u64) -> Result<SavedFileInfo, String> {
    let wh = inner
        .writes
        .remove(&handle)
        .ok_or_else(|| "invalid stream handle".to_string())?;
    let WriteHandle {
        mut file,
        path,
        final_path,
        expected_size,
        written,
    } = wh;
    file.flush().map_err(|e| format!("flush failed: {e}"))?;
    drop(file);
    if let Some(expected) = expected_size {
        if written != expected {
            let _ = fs::remove_file(&path);
            return Err("size_mismatch".to_string());
        }
    }
    let target = match final_path {
        Some(fp) => {
            if fp.exists() {
                if let Ok(md) = fs::symlink_metadata(&fp) {
                    if md.file_type().is_symlink() || is_reparse_point(&md) || md.is_dir() {
                        let _ = fs::remove_file(&path);
                        return Err("invalid path".to_string());
                    }
                }
                fs::remove_file(&fp).map_err(|e| format!("cannot replace target: {e}"))?;
            }
            fs::rename(&path, &fp).map_err(|e| format!("cannot finalize file: {e}"))?;
            fp
        }
        None => path,
    };
    let canon = canonical(&target)?;
    let name = canon
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .to_string();
    inner.saved_paths.insert(canon.clone());
    Ok(SavedFileInfo {
        handle,
        path: canon.to_string_lossy().to_string(),
        name,
        size: written,
    })
}

fn open_read_handle(inner: &mut StateInner, path: &Path) -> Result<(u64, u64), String> {
    let meta = fs::metadata(path).map_err(|e| format!("cannot read file: {e}"))?;
    if !meta.is_file() {
        return Err("not a regular file".to_string());
    }
    let file = File::open(path).map_err(|e| format!("cannot open file: {e}"))?;
    let id = inner.next_id;
    inner.next_id += 1;
    inner.reads.insert(
        id,
        ReadHandle {
            file,
            size: meta.len(),
        },
    );
    Ok((id, meta.len()))
}

fn walk_folder(
    inner: &mut StateInner,
    root: &Path,
    dir: &Path,
    prefix: &str,
    depth: usize,
    entries: &mut Vec<PickedFolderEntry>,
) -> Result<(), String> {
    if depth > MAX_PICK_DEPTH {
        return Err("folder is too deep".to_string());
    }
    let mut children: Vec<PathBuf> = fs::read_dir(dir)
        .map_err(|e| format!("cannot read folder: {e}"))?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .collect();
    children.sort();
    for child in children {
        if entries.len() >= MAX_PICK_FOLDER_ENTRIES {
            return Err("folder has too many files".to_string());
        }
        let md = match fs::symlink_metadata(&child) {
            Ok(md) => md,
            Err(_) => continue,
        };
        if md.file_type().is_symlink() || is_reparse_point(&md) {
            continue;
        }
        let name = match child.file_name().and_then(|n| n.to_str()) {
            Some(n) => n.to_string(),
            None => continue,
        };
        let rel = format!("{prefix}/{name}");
        if md.is_dir() {
            walk_folder(inner, root, &child, &rel, depth + 1, entries)?;
        } else if md.is_file() {
            let (handle, size) = open_read_handle(inner, &child)?;
            entries.push(PickedFolderEntry {
                relative_path: rel,
                handle,
                name,
                size,
                mime: mime_for(&child),
            });
        }
    }
    let _ = root;
    Ok(())
}

fn persist_auto_save(inner: &StateInner) {
    if let Some(parent) = inner.config_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(&inner.auto_save) {
        let _ = fs::write(&inner.config_path, json);
    }
}

fn notify_native(app: &AppHandle, title: &str, body: &str) {
    let _ = app.notification().builder().title(title).body(body).show();
}

// --- Loopback WebSocket data bridge -----------------------------------------
//
// Tauri's Windows custom-protocol IPC reads request bodies in 1024-byte chunks
// (wry), capping upload throughput at ~27 MiB/s. Streaming file chunks use a
// token-authenticated loopback WebSocket bound to 127.0.0.1:0 instead. The
// handshake requires the exact app Origin and a per-launch random token; the
// stream handle must already exist (created by a native dialog) and paths never
// travel over this socket.

async fn handle_bridge_connection(
    stream: tokio::net::TcpStream,
    expected_token: String,
    app: AppHandle,
) -> Result<(), String> {
    let handle_slot = std::sync::Arc::new(Mutex::new(None::<u64>));
    let slot_for_cb = handle_slot.clone();
    let token_for_cb = expected_token.clone();
    let callback = move |req: &WsRequest, resp: WsResponse| -> Result<WsResponse, ErrorResponse> {
        let origin_ok = req
            .headers()
            .get("origin")
            .and_then(|v| v.to_str().ok())
            .map(|o| o == "http://tauri.localhost" || o == "https://tauri.localhost")
            .unwrap_or(false);
        if !origin_ok {
            return Err(ErrorResponse::new(Some("origin not allowed".to_string())));
        }
        let uri = req.uri().to_string();
        let query = uri.split('?').nth(1).unwrap_or("");
        let mut token: Option<String> = None;
        let mut handle: Option<u64> = None;
        for pair in query.split('&') {
            let mut kv = pair.splitn(2, '=');
            let k = kv.next().unwrap_or("");
            let v = kv.next().unwrap_or("");
            if k == "token" {
                token = Some(v.to_string());
            } else if k == "handle" {
                handle = v.parse::<u64>().ok();
            }
        }
        if token.as_deref() != Some(token_for_cb.as_str()) || handle.is_none() {
            return Err(ErrorResponse::new(Some("unauthorized".to_string())));
        }
        if let Ok(mut slot) = slot_for_cb.lock() {
            *slot = handle;
        }
        Ok(resp)
    };
    let mut ws = tokio_tungstenite::accept_hdr_async(stream, callback)
        .await
        .map_err(|e| e.to_string())?;
    let handle = handle_slot
        .lock()
        .map_err(|_| "state unavailable".to_string())?
        .take()
        .ok_or_else(|| "missing handle".to_string())?;
    let state = app.state::<AppState>();
    let mut last_ack: u64 = 0;
    while let Some(msg) = ws.next().await {
        let msg = msg.map_err(|e| e.to_string())?;
        match msg {
            WsMessage::Binary(data) => {
                if data.len() > MAX_STREAM_CHUNK {
                    return Err("chunk too large".to_string());
                }
                let (written, need_ack) = {
                    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
                    let write_handle = inner
                        .writes
                        .get_mut(&handle)
                        .ok_or_else(|| "invalid stream handle".to_string())?;
                    write_handle
                        .file
                        .write_all(&data)
                        .map_err(|e| format!("write failed: {e}"))?;
                    write_handle.written += data.len() as u64;
                    (
                        write_handle.written,
                        write_handle.written - last_ack >= BRIDGE_ACK_BYTES,
                    )
                };
                if need_ack {
                    last_ack = written;
                    let ack = format!("{{\"written\":{written}}}");
                    ws.send(WsMessage::Text(ack.into()))
                        .await
                        .map_err(|e| e.to_string())?;
                }
            }
            WsMessage::Text(text) => {
                if text.as_str() == "finish" {
                    {
                        let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
                        let write_handle = inner
                            .writes
                            .get_mut(&handle)
                            .ok_or_else(|| "invalid stream handle".to_string())?;
                        write_handle
                            .file
                            .flush()
                            .map_err(|e| format!("flush failed: {e}"))?;
                    }
                    let _ = ws.send(WsMessage::Text("done".into())).await;
                    break;
                } else if text.as_str() == "abort" {
                    break;
                }
            }
            WsMessage::Close(_) => break,
            _ => {}
        }
    }
    let _ = ws.close(None).await;
    Ok(())
}

fn start_bridge_server(listener: std::net::TcpListener, token: String, app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::from_std(listener) {
            Ok(l) => l,
            Err(_) => return,
        };
        loop {
            match listener.accept().await {
                Ok((stream, _addr)) => {
                    let expected = token.clone();
                    let handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = handle_bridge_connection(stream, expected, handle).await;
                    });
                }
                Err(_) => {
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            }
        }
    });
}

#[tauri::command]
async fn bridge_info(state: State<'_, AppState>) -> Result<BridgeInfo, String> {
    let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    Ok(BridgeInfo {
        port: inner.bridge_port,
        token: inner.bridge_token.clone(),
    })
}

// --- Native commands --------------------------------------------------------

#[tauri::command]
async fn pick_save_file(
    app: AppHandle,
    state: State<'_, AppState>,
    suggested_name: Option<String>,
) -> Result<Option<SavedFileInfo>, String> {
    let safe_name = sanitize_file_name(suggested_name.as_deref().unwrap_or("download.bin"));
    let path = if let Some(dir) = env_path("OWLSEND_SPIKE_SAVE_DIR") {
        fs::create_dir_all(&dir).map_err(|e| format!("cannot create save dir: {e}"))?;
        unique_path(&dir, &safe_name)
    } else {
        let mut builder = app.dialog().file().set_file_name(&safe_name);
        if let Ok(downloads) = app.path().download_dir() {
            builder = builder.set_directory(downloads);
        }
        match builder.blocking_save_file() {
            Some(fp) => fp.into_path().map_err(|_| "invalid save path".to_string())?,
            None => return Ok(None),
        }
    };
    open_write_handle(&state, &path).map(Some)
}

#[tauri::command]
async fn stream_write(state: State<'_, AppState>, request: Request<'_>) -> Result<u64, String> {
    let handle: u64 = request
        .headers()
        .get("x-owlsend-handle")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "missing stream handle".to_string())?;
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.as_slice(),
        _ => return Err("raw body required".to_string()),
    };
    if bytes.len() > MAX_STREAM_CHUNK {
        return Err("chunk too large".to_string());
    }
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    let handle_ref = inner
        .writes
        .get_mut(&handle)
        .ok_or_else(|| "invalid stream handle".to_string())?;
    handle_ref
        .file
        .write_all(bytes)
        .map_err(|e| format!("write failed: {e}"))?;
    handle_ref.written += bytes.len() as u64;
    Ok(handle_ref.written)
}

#[tauri::command]
async fn stream_finish(state: State<'_, AppState>, handle: u64) -> Result<SavedFileInfo, String> {
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    finish_write_handle(&mut inner, handle)
}

#[tauri::command]
async fn stream_abort(state: State<'_, AppState>, handle: u64) -> Result<(), String> {
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    if let Some(write_handle) = inner.writes.remove(&handle) {
        let path = write_handle.path.clone();
        let final_path = write_handle.final_path.clone();
        drop(write_handle);
        inner.saved_paths.remove(&path);
        let _ = fs::remove_file(&path);
        if let Some(fp) = final_path {
            inner.saved_paths.remove(&fp);
        }
    }
    Ok(())
}

#[tauri::command]
async fn pick_save_dir(app: AppHandle, state: State<'_, AppState>) -> Result<Option<String>, String> {
    let dir = if let Some(dir) = env_path("OWLSEND_SPIKE_SAVE_DIR") {
        fs::create_dir_all(&dir).map_err(|e| format!("cannot create save dir: {e}"))?;
        dir
    } else {
        match app.dialog().file().blocking_pick_folder() {
            Some(fp) => fp.into_path().map_err(|_| "invalid folder path".to_string())?,
            None => return Ok(None),
        }
    };
    let canon = canonical(&dir)?;
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    let id = inner.next_id;
    inner.next_id += 1;
    inner.last_save_root = Some(canon.clone());
    inner.roots.insert(id, canon);
    Ok(Some(format!("root:{id}")))
}

#[tauri::command]
async fn write_folder_file(
    state: State<'_, AppState>,
    relative_path: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    if bytes.len() > MAX_FOLDER_WRITE {
        return Err("file too large for folder write".to_string());
    }
    // Destination root comes from the native dialog choice in pick_save_dir,
    // never from the renderer; the renderer only supplies relativePath + bytes.
    let root_path = {
        let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
        inner
            .last_save_root
            .clone()
            .ok_or_else(|| "no destination".to_string())?
    };
    let target = resolve_within(&root_path, &relative_path)?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("cannot create directory: {e}"))?;
    }
    if let Ok(md) = fs::symlink_metadata(&target) {
        if md.file_type().is_symlink() || is_reparse_point(&md) {
            return Err("invalid path".to_string());
        }
    }
    fs::write(&target, &bytes).map_err(|e| format!("write failed: {e}"))?;
    let canon = canonical(&target)?;
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    inner.saved_paths.insert(canon);
    Ok(())
}

#[tauri::command]
async fn pick_files(app: AppHandle, state: State<'_, AppState>) -> Result<Option<Vec<PickedFile>>, String> {
    let paths: Vec<PathBuf> = if let Some(list) = std::env::var_os("OWLSEND_SPIKE_PICK_PATHS") {
        std::env::split_paths(&list).filter(|p| p.is_file()).collect()
    } else {
        match app.dialog().file().blocking_pick_files() {
            Some(fps) => fps
                .into_iter()
                .filter_map(|f| f.into_path().ok())
                .collect(),
            None => return Ok(None),
        }
    };
    if paths.len() > MAX_PICK_FILES {
        return Err("too many files".to_string());
    }
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    let mut out = Vec::new();
    for path in paths {
        let name = match path.file_name().and_then(|n| n.to_str()) {
            Some(n) => n.to_string(),
            None => continue,
        };
        let (handle, size) = open_read_handle(&mut inner, &path)?;
        out.push(PickedFile {
            handle,
            name,
            size,
            mime: mime_for(&path),
        });
    }
    Ok(Some(out))
}

#[tauri::command]
async fn pick_folder(app: AppHandle, state: State<'_, AppState>) -> Result<Option<PickedFolder>, String> {
    let dir = if let Some(dir) = env_path("OWLSEND_SPIKE_PICK_FOLDER") {
        dir
    } else {
        match app.dialog().file().blocking_pick_folder() {
            Some(fp) => fp.into_path().map_err(|_| "invalid folder path".to_string())?,
            None => return Ok(None),
        }
    };
    let canon = canonical(&dir)?;
    let folder_name = canon
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("folder")
        .to_string();
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    let mut entries = Vec::new();
    walk_folder(&mut inner, &canon, &canon, &folder_name, 0, &mut entries)?;
    Ok(Some(PickedFolder {
        folder_name,
        entries,
    }))
}

#[tauri::command]
async fn read_chunk(
    state: State<'_, AppState>,
    handle: u64,
    offset: u64,
    length: u32,
) -> Result<Response, String> {
    if length as usize > MAX_STREAM_CHUNK {
        return Err("chunk too large".to_string());
    }
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    let read_handle = inner
        .reads
        .get_mut(&handle)
        .ok_or_else(|| "invalid read handle".to_string())?;
    if offset > read_handle.size {
        return Err("offset out of range".to_string());
    }
    let to_read = std::cmp::min(length as u64, read_handle.size - offset) as usize;
    read_handle
        .file
        .seek(SeekFrom::Start(offset))
        .map_err(|e| format!("seek failed: {e}"))?;
    let mut buf = vec![0u8; to_read];
    read_handle
        .file
        .read_exact(&mut buf)
        .map_err(|e| format!("read failed: {e}"))?;
    Ok(Response::new(buf))
}

#[tauri::command]
async fn reveal_path(app: AppHandle, state: State<'_, AppState>, token: String) -> Result<bool, String> {
    let path = if let Some(id) = token.strip_prefix("root:").and_then(|s| s.parse::<u64>().ok()) {
        let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
        inner
            .roots
            .get(&id)
            .cloned()
            .ok_or_else(|| "unknown root handle".to_string())?
    } else {
        let candidate = canonical(Path::new(&token))?;
        let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
        let allowed = inner.saved_paths.contains(&candidate)
            || inner
                .saved_paths
                .iter()
                .any(|saved| candidate.starts_with(saved))
            || inner.roots.values().any(|root| candidate.starts_with(root));
        if !allowed {
            return Err("path was not created or selected by OwlSend".to_string());
        }
        candidate
    };
    let md = fs::metadata(&path).map_err(|e| format!("path unavailable: {e}"))?;
    if md.is_dir() {
        app.opener()
            .open_path(path.to_string_lossy().to_string(), None::<&str>)
            .map_err(|e| format!("open failed: {e}"))?;
    } else {
        app.opener()
            .reveal_item_in_dir(&path)
            .map_err(|e| format!("reveal failed: {e}"))?;
    }
    Ok(true)
}

fn folder_parts(session: &FolderStream, relative_path: &str) -> Result<Vec<String>, String> {
    let mut parts = safe_relative_parts(relative_path)?;
    if parts.first().map(|s| s.as_str()) == Some(session.raw_folder_name.as_str())
        || parts.first().map(|s| s.as_str()) == Some(session.safe_folder_name.as_str())
    {
        parts.remove(0);
    }
    if parts.is_empty() {
        return Err("invalid path".to_string());
    }
    Ok(parts)
}

#[tauri::command]
async fn auto_save_stream_begin(
    state: State<'_, AppState>,
    name: String,
    size: u64,
) -> Result<Option<SavedFileInfo>, String> {
    let (enabled, dir) = {
        let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
        (inner.auto_save.enabled, PathBuf::from(&inner.auto_save.dir))
    };
    if !enabled {
        return Ok(None);
    }
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create autosave dir: {e}"))?;
    let canon_dir = canonical(&dir)?;
    let safe_name = sanitize_file_name(&name);
    let final_path = unique_path(&canon_dir, &safe_name);
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    let id = inner.next_id;
    inner.next_id += 1;
    let temp_path = canon_dir.join(format!(".owlsend-{id}.part"));
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)
        .map_err(|e| format!("cannot open file: {e}"))?;
    inner.writes.insert(
        id,
        WriteHandle {
            file,
            path: temp_path,
            final_path: Some(final_path.clone()),
            expected_size: Some(size),
            written: 0,
        },
    );
    Ok(Some(SavedFileInfo {
        handle: id,
        path: final_path.to_string_lossy().to_string(),
        name: safe_name,
        size: 0,
    }))
}

#[tauri::command]
async fn auto_save_stream_end(
    app: AppHandle,
    state: State<'_, AppState>,
    handle: u64,
) -> Result<AutoSaveResult, String> {
    let (path, name) = {
        let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
        let info = finish_write_handle(&mut inner, handle)?;
        (info.path, info.name)
    };
    notify_native(&app, "Saved", &name);
    Ok(AutoSaveResult {
        saved: true,
        path: Some(path),
    })
}

#[tauri::command]
async fn auto_save_folder_stream_begin(
    state: State<'_, AppState>,
    folder_name: String,
    total_bytes: u64,
) -> Result<Option<HandleInfo>, String> {
    let (enabled, dir) = {
        let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
        (inner.auto_save.enabled, PathBuf::from(&inner.auto_save.dir))
    };
    if !enabled {
        return Ok(None);
    }
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create autosave dir: {e}"))?;
    let canon_dir = canonical(&dir)?;
    let raw_folder_name = folder_name;
    let safe_folder_name = if raw_folder_name.trim().is_empty() {
        "folder".to_string()
    } else {
        sanitize_file_name(&raw_folder_name)
    };
    let final_root = unique_path(&canon_dir, &safe_folder_name);
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    let id = inner.next_id;
    inner.next_id += 1;
    let temp_root = canon_dir.join(format!(".owlsend-folder-{id}"));
    fs::create_dir_all(&temp_root).map_err(|e| format!("cannot create folder: {e}"))?;
    let root = canonical(&temp_root)?;
    inner.folder_streams.insert(
        id,
        FolderStream {
            root,
            final_root,
            raw_folder_name,
            safe_folder_name,
            total_bytes,
            entries: HashMap::new(),
            files_done: HashSet::new(),
            has_entries: false,
        },
    );
    Ok(Some(HandleInfo { handle: id }))
}

#[tauri::command]
async fn auto_save_folder_stream_open_file(
    state: State<'_, AppState>,
    handle: u64,
    relative_path: String,
) -> Result<HandleInfo, String> {
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    let (root, parts, already) = {
        let session = inner
            .folder_streams
            .get(&handle)
            .ok_or_else(|| "invalid folder handle".to_string())?;
        let parts = folder_parts(session, &relative_path)?;
        (
            session.root.clone(),
            parts,
            session.entries.contains_key(&relative_path),
        )
    };
    if already {
        return Err("duplicate_entry".to_string());
    }
    let target = resolve_within(&root, &parts.join("/"))?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("cannot create directory: {e}"))?;
    }
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .map_err(|e| format!("cannot open file: {e}"))?;
    let id = inner.next_id;
    inner.next_id += 1;
    inner.writes.insert(
        id,
        WriteHandle {
            file,
            path: target,
            final_path: None,
            expected_size: None,
            written: 0,
        },
    );
    if let Some(session) = inner.folder_streams.get_mut(&handle) {
        session.entries.insert(relative_path, id);
        session.has_entries = true;
    }
    Ok(HandleInfo { handle: id })
}

#[tauri::command]
async fn auto_save_folder_stream_file_end(
    state: State<'_, AppState>,
    handle: u64,
    relative_path: String,
    size: u64,
) -> Result<(), String> {
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    let entry_id = inner
        .folder_streams
        .get(&handle)
        .and_then(|s| s.entries.get(&relative_path).copied());
    if let Some(file_id) = entry_id {
        let wh = inner
            .writes
            .remove(&file_id)
            .ok_or_else(|| "invalid stream handle".to_string())?;
        let WriteHandle { mut file, path, written, .. } = wh;
        file.flush().map_err(|e| format!("flush failed: {e}"))?;
        drop(file);
        if written != size {
            let _ = fs::remove_file(&path);
            if let Some(session) = inner.folder_streams.get_mut(&handle) {
                session.entries.remove(&relative_path);
            }
            return Err("size_mismatch".to_string());
        }
        if let Some(session) = inner.folder_streams.get_mut(&handle) {
            session.entries.remove(&relative_path);
            session.files_done.insert(relative_path);
        }
        return Ok(());
    }
    if size != 0 {
        return Err("invalid_handle".to_string());
    }
    let (root, parts, done) = {
        let session = inner
            .folder_streams
            .get(&handle)
            .ok_or_else(|| "invalid folder handle".to_string())?;
        let parts = folder_parts(session, &relative_path)?;
        (
            session.root.clone(),
            parts,
            session.files_done.contains(&relative_path),
        )
    };
    if done {
        return Err("duplicate_entry".to_string());
    }
    let target = resolve_within(&root, &parts.join("/"))?;
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("cannot create directory: {e}"))?;
    }
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .map_err(|e| format!("cannot create file: {e}"))?;
    if let Some(session) = inner.folder_streams.get_mut(&handle) {
        session.files_done.insert(relative_path);
        session.has_entries = true;
    }
    Ok(())
}

#[tauri::command]
async fn auto_save_folder_stream_dir(
    state: State<'_, AppState>,
    handle: u64,
    relative_path: String,
) -> Result<(), String> {
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    let (root, parts) = {
        let session = inner
            .folder_streams
            .get(&handle)
            .ok_or_else(|| "invalid folder handle".to_string())?;
        let mut parts = safe_relative_parts(&relative_path)?;
        if parts.first().map(|s| s.as_str()) == Some(session.raw_folder_name.as_str())
            || parts.first().map(|s| s.as_str()) == Some(session.safe_folder_name.as_str())
        {
            parts.remove(0);
        }
        if parts.is_empty() {
            return Ok(());
        }
        (session.root.clone(), parts)
    };
    let target = resolve_within(&root, &parts.join("/"))?;
    fs::create_dir_all(&target).map_err(|e| format!("cannot create directory: {e}"))?;
    if let Some(session) = inner.folder_streams.get_mut(&handle) {
        session.has_entries = true;
    }
    Ok(())
}

#[tauri::command]
async fn auto_save_folder_stream_end(
    app: AppHandle,
    state: State<'_, AppState>,
    handle: u64,
) -> Result<AutoSaveResult, String> {
    let (temp_root, final_root, has_entries, open_entries) = {
        let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
        let session = inner
            .folder_streams
            .get(&handle)
            .ok_or_else(|| "invalid folder handle".to_string())?;
        (
            session.root.clone(),
            session.final_root.clone(),
            session.has_entries,
            !session.entries.is_empty(),
        )
    };
    if open_entries {
        return Err("incomplete_entry".to_string());
    }
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    let session = inner
        .folder_streams
        .remove(&handle)
        .ok_or_else(|| "invalid folder handle".to_string())?;
    if !has_entries {
        drop(inner);
        let _ = fs::remove_dir_all(&temp_root);
        return Ok(AutoSaveResult {
            saved: false,
            path: None,
        });
    }
    drop(inner);
    if final_root.exists() {
        let _ = fs::remove_dir_all(&temp_root);
        return Err("destination_exists".to_string());
    }
    fs::rename(&temp_root, &final_root).map_err(|e| {
        let _ = fs::remove_dir_all(&temp_root);
        format!("cannot finalize folder: {e}")
    })?;
    let canon = canonical(&final_root)?;
    {
        let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
        inner.saved_paths.insert(canon.clone());
    }
    let name = canon
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("folder")
        .to_string();
    notify_native(&app, "Saved folder", &format!("{} ({} files)", name, session.files_done.len()));
    Ok(AutoSaveResult {
        saved: true,
        path: Some(canon.to_string_lossy().to_string()),
    })
}

#[tauri::command]
async fn auto_save_folder_stream_abort(state: State<'_, AppState>, handle: u64) -> Result<(), String> {
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    if let Some(session) = inner.folder_streams.remove(&handle) {
        for file_id in session.entries.values() {
            if let Some(wh) = inner.writes.remove(file_id) {
                let path = wh.path.clone();
                drop(wh);
                let _ = fs::remove_file(&path);
            }
        }
        let _ = fs::remove_dir_all(&session.root);
        inner.saved_paths.remove(&session.root);
        inner.saved_paths.remove(&session.final_root);
    }
    Ok(())
}

#[tauri::command]
async fn write_folder_dir(state: State<'_, AppState>, relative_path: String) -> Result<(), String> {
    let root = {
        let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
        inner
            .last_save_root
            .clone()
            .ok_or_else(|| "no destination".to_string())?
    };
    let parts = safe_relative_parts(&relative_path)?;
    let target = resolve_within(&root, &parts.join("/"))?;
    fs::create_dir_all(&target).map_err(|e| format!("cannot create directory: {e}"))?;
    Ok(())
}

#[tauri::command]
async fn write_folder_file_stream_begin(
    state: State<'_, AppState>,
    relative_path: String,
    size: u64,
) -> Result<SavedFileInfo, String> {
    let root = {
        let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
        inner
            .last_save_root
            .clone()
            .ok_or_else(|| "no destination".to_string())?
    };
    let parts = safe_relative_parts(&relative_path)?;
    let target = resolve_within(&root, &parts.join("/"))?;
    if let Ok(md) = fs::symlink_metadata(&target) {
        if md.file_type().is_symlink() || is_reparse_point(&md) || md.is_dir() {
            return Err("invalid path".to_string());
        }
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("cannot create directory: {e}"))?;
    }
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    let id = inner.next_id;
    inner.next_id += 1;
    let parent = target
        .parent()
        .ok_or_else(|| "invalid path".to_string())?
        .to_path_buf();
    let temp_path = parent.join(format!(".owlsend-{id}.part"));
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)
        .map_err(|e| format!("cannot open file: {e}"))?;
    inner.writes.insert(
        id,
        WriteHandle {
            file,
            path: temp_path,
            final_path: Some(target.clone()),
            expected_size: Some(size),
            written: 0,
        },
    );
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file")
        .to_string();
    Ok(SavedFileInfo {
        handle: id,
        path: target.to_string_lossy().to_string(),
        name,
        size: 0,
    })
}

#[tauri::command]
async fn write_folder_file_stream_end(
    state: State<'_, AppState>,
    handle: u64,
) -> Result<SavedFileInfo, String> {
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    finish_write_handle(&mut inner, handle)
}

#[tauri::command]
async fn auto_save_get(state: State<'_, AppState>) -> Result<AutoSaveConfig, String> {
    let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    Ok(inner.auto_save.clone())
}

#[tauri::command]
async fn auto_save_set(
    state: State<'_, AppState>,
    patch: AutoSavePatch,
) -> Result<AutoSaveConfig, String> {
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    if let Some(enabled) = patch.enabled {
        inner.auto_save.enabled = enabled;
    }
    persist_auto_save(&inner);
    Ok(inner.auto_save.clone())
}

#[tauri::command]
async fn auto_save_pick_dir(app: AppHandle, state: State<'_, AppState>) -> Result<AutoSaveConfig, String> {
    let dir = if let Some(dir) = env_path("OWLSEND_SPIKE_SAVE_DIR") {
        fs::create_dir_all(&dir).map_err(|e| format!("cannot create save dir: {e}"))?;
        dir
    } else {
        match app.dialog().file().blocking_pick_folder() {
            Some(fp) => fp.into_path().map_err(|_| "invalid folder path".to_string())?,
            None => {
                let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
                return Ok(inner.auto_save.clone());
            }
        }
    };
    let canon = canonical(&dir)?;
    let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
    inner.auto_save.dir = canon.to_string_lossy().to_string();
    persist_auto_save(&inner);
    Ok(inner.auto_save.clone())
}

#[tauri::command]
async fn auto_save_save_file(
    app: AppHandle,
    state: State<'_, AppState>,
    arg: AutoSaveFileArg,
) -> Result<AutoSaveResult, String> {
    if arg.bytes.len() > MAX_AUTOSAVE_BYTES {
        return Err("file too large for autosave".to_string());
    }
    let (enabled, dir) = {
        let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
        (inner.auto_save.enabled, PathBuf::from(&inner.auto_save.dir))
    };
    if !enabled {
        return Ok(AutoSaveResult {
            saved: false,
            path: None,
        });
    }
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create autosave dir: {e}"))?;
    let target = unique_path(&dir, &sanitize_file_name(&arg.name));
    fs::write(&target, &arg.bytes).map_err(|e| format!("write failed: {e}"))?;
    let canon = canonical(&target)?;
    {
        let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
        inner.saved_paths.insert(canon.clone());
    }
    notify_native(
        &app,
        "Saved",
        &format!(
            "{}",
            canon.file_name().and_then(|n| n.to_str()).unwrap_or("file")
        ),
    );
    Ok(AutoSaveResult {
        saved: true,
        path: Some(canon.to_string_lossy().to_string()),
    })
}

#[tauri::command]
async fn auto_save_save_folder(
    app: AppHandle,
    state: State<'_, AppState>,
    arg: AutoSaveFolderArg,
) -> Result<AutoSaveResult, String> {
    let total: usize = arg.files.iter().map(|f| f.bytes.len()).sum();
    if total > MAX_AUTOSAVE_BYTES {
        return Err("folder too large for autosave".to_string());
    }
    let (enabled, dir) = {
        let inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
        (inner.auto_save.enabled, PathBuf::from(&inner.auto_save.dir))
    };
    if !enabled {
        return Ok(AutoSaveResult {
            saved: false,
            path: None,
        });
    }
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create autosave dir: {e}"))?;
    let folder_name = sanitize_file_name(&arg.folder_name);
    let root = unique_path(&dir, &folder_name);
    fs::create_dir_all(&root).map_err(|e| format!("cannot create folder: {e}"))?;
    let canon_root = canonical(&root)?;
    for f in &arg.files {
        let parts = safe_relative_parts(&f.relative_path)?;
        let rel = if parts.first().map(|s| s.as_str()) == Some(folder_name.as_str()) {
            parts[1..].join("/")
        } else {
            parts.join("/")
        };
        if rel.is_empty() {
            continue;
        }
        let target = resolve_within(&canon_root, &rel)?;
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("cannot create directory: {e}"))?;
        }
        fs::write(&target, &f.bytes).map_err(|e| format!("write failed: {e}"))?;
    }
    {
        let mut inner = state.0.lock().map_err(|_| "state unavailable".to_string())?;
        inner.saved_paths.insert(canon_root.clone());
    }
    notify_native(
        &app,
        "Saved folder",
        &format!("{} ({} files)", folder_name, arg.files.len()),
    );
    Ok(AutoSaveResult {
        saved: true,
        path: Some(canon_root.to_string_lossy().to_string()),
    })
}

#[tauri::command]
async fn device_name() -> Result<DeviceName, String> {
    let name = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "Windows PC".to_string());
    Ok(DeviceName {
        name,
        platform: "win32".to_string(),
    })
}

#[tauri::command]
async fn notify(app: AppHandle, title: String, body: String) -> Result<(), String> {
    if title.len() > 120 || body.len() > 300 {
        return Err("notification text too long".to_string());
    }
    notify_native(&app, &title, &body);
    Ok(())
}

#[tauri::command]
async fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = tauri::Url::parse(&url).map_err(|_| "invalid url".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("only http(s) links may be opened".to_string());
    }
    app.opener()
        .open_url(parsed.to_string(), None::<&str>)
        .map_err(|e| format!("open failed: {e}"))?;
    Ok(())
}

// --- Window, tray, deep links ----------------------------------------------

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn handle_deep_link(app: &AppHandle, raw: &str) {
    let Ok(url) = tauri::Url::parse(raw) else {
        return;
    };
    if url.scheme() != "owlsend" {
        return;
    }
    let action = url.host_str().unwrap_or("");
    let code: String = url
        .query_pairs()
        .find(|(k, _)| k == "code")
        .map(|(_, v)| v.to_string())
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(16)
        .collect();
    if code.is_empty() {
        return;
    }
    let hash = match action {
        "receive" => format!("#receive={code}"),
        "pair" => format!("#pair={code}"),
        _ => return,
    };
    if let Ok(mut pending) = PENDING_HASH.lock() {
        *pending = Some(hash.clone());
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        apply_pending_hash(&win);
    }
}

fn apply_pending_hash(win: &tauri::WebviewWindow) {
    let hash = match PENDING_HASH.lock() {
        Ok(mut pending) => pending.take(),
        Err(_) => None,
    };
    let Some(hash) = hash else { return };
    let already_there = win
        .url()
        .ok()
        .and_then(|url| url.fragment().map(|f| format!("#{f}")))
        .map(|frag| frag == hash)
        .unwrap_or(false);
    if already_there {
        return;
    }
    let js = format!("window.location.replace(window.location.pathname + {hash:?}); window.location.reload();");
    let _ = win.eval(js);
}

fn scan_args_for_deep_link(app: &AppHandle, args: &[String]) {
    for arg in args {
        if arg.starts_with("owlsend://") {
            handle_deep_link(app, arg);
        }
    }
}

fn create_main_window(app: &AppHandle) -> tauri::Result<()> {
    let app_for_new_window = app.clone();
    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("OwlSend")
        .inner_size(1120.0, 780.0)
        .min_inner_size(720.0, 520.0)
        .background_color(tauri::window::Color(18, 18, 20, 255))
        .drag_and_drop(false)
        .initialization_script(include_str!("../adapter.js"))
        .on_page_load(|window, payload| {
            if payload.event() == PageLoadEvent::Finished {
                apply_pending_hash(&window);
            }
        })
        .on_navigation(|url| {
            matches!(url.scheme(), "tauri")
                || url.host_str() == Some("tauri.localhost")
                || url.as_str() == "about:blank"
        })
        .on_new_window(move |url, _features| {
            if matches!(url.scheme(), "http" | "https") {
                let _ = app_for_new_window
                    .opener()
                    .open_url(url.to_string(), None::<&str>);
            }
            NewWindowResponse::Deny
        });

    if let Some(data_dir) = env_path("OWLSEND_SPIKE_DATA_DIR") {
        builder = builder.data_directory(data_dir.join("webview2"));
    }
    // Keep wry's WebView2 defaults and silence WebRTC verbose logging. Edge /
    // WebView2 159 ships with WebRTC logging active on this setup, which drops
    // DataChannel throughput from ~20 MiB/s to ~6 MiB/s (measured, see ADR).
    let mut browser_args = String::from(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --v=0 --vmodule=*/webrtc/*=0",
    );
    if let Ok(port) = std::env::var("OWLSEND_SPIKE_DEBUG_PORT") {
        if port.chars().all(|c| c.is_ascii_digit()) && !port.is_empty() {
            browser_args = format!(
                "--remote-debugging-port={port} --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,WebRtcHideLocalIpsWithMdns --v=0 --vmodule=*/webrtc/*=0"
            );
        }
    }
    builder = builder.additional_browser_args(&browser_args);

    let window = builder.build()?;
    let _ = window.set_focus();
    let win_for_close = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            if !QUITTING.load(Ordering::SeqCst) {
                api.prevent_close();
                let _ = win_for_close.hide();
            }
        }
    });
    Ok(())
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open_item = MenuItem::with_id(app, "tray-open", "Open OwlSend", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "tray-quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open_item, &quit_item])?;
    let icon = Image::from_bytes(include_bytes!("../icons/tray.png"))?;
    TrayIconBuilder::with_id("owlsend-tray")
        .icon(icon)
        .tooltip("OwlSend")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "tray-open" => show_main_window(app),
            "tray-quit" => {
                QUITTING.store(true, Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        })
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
    Ok(())
}

fn run() {
    let allow_multi = std::env::var("OWLSEND_SPIKE_ALLOW_MULTI").as_deref() == Ok("1");
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init());

    if !allow_multi {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            show_main_window(app);
            scan_args_for_deep_link(app, &args);
        }));
    }

    builder
        .setup(|app| {
            let handle = app.handle().clone();
            let config_dir = if let Some(data_dir) = env_path("OWLSEND_SPIKE_DATA_DIR") {
                data_dir.join("config")
            } else {
                handle
                    .path()
                    .app_config_dir()
                    .unwrap_or_else(|_| std::env::temp_dir().join("owlsend-tauri-spike"))
            };
            let config_path = config_dir.join("autosave.json");
            let default_dir = handle
                .path()
                .download_dir()
                .unwrap_or_else(|_| std::env::temp_dir())
                .join("OwlSend");
            let auto_save = fs::read_to_string(&config_path)
                .ok()
                .and_then(|raw| serde_json::from_str::<AutoSaveConfig>(&raw).ok())
                .unwrap_or(AutoSaveConfig {
                    enabled: false,
                    dir: default_dir.to_string_lossy().to_string(),
                });
            let bridge_listener = std::net::TcpListener::bind(("127.0.0.1", 0))
                .map_err(|e| format!("bridge bind failed: {e}"))?;
            let bridge_port = bridge_listener
                .local_addr()
                .map_err(|e| format!("bridge addr failed: {e}"))?
                .port();
            bridge_listener
                .set_nonblocking(true)
                .map_err(|e| format!("bridge nonblocking failed: {e}"))?;
            let bridge_token = format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            );
            app.manage(AppState(Mutex::new(StateInner {
                roots: HashMap::new(),
                last_save_root: None,
                writes: HashMap::new(),
                folder_streams: HashMap::new(),
                reads: HashMap::new(),
                saved_paths: HashSet::new(),
                next_id: 1,
                auto_save,
                config_path,
                bridge_port,
                bridge_token: bridge_token.clone(),
            })));
            start_bridge_server(bridge_listener, bridge_token, handle.clone());
            create_main_window(&handle)?;
            build_tray(&handle)?;
            let args: Vec<String> = std::env::args().collect();
            scan_args_for_deep_link(&handle, &args);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            pick_save_file,
            stream_write,
            stream_finish,
            stream_abort,
            pick_save_dir,
            write_folder_file,
            pick_files,
            pick_folder,
            read_chunk,
            reveal_path,
            auto_save_get,
            auto_save_set,
            auto_save_pick_dir,
            auto_save_save_file,
            auto_save_save_folder,
            auto_save_stream_begin,
            auto_save_stream_end,
            auto_save_folder_stream_begin,
            auto_save_folder_stream_open_file,
            auto_save_folder_stream_file_end,
            auto_save_folder_stream_dir,
            auto_save_folder_stream_end,
            auto_save_folder_stream_abort,
            write_folder_dir,
            write_folder_file_stream_begin,
            write_folder_file_stream_end,
            device_name,
            notify,
            open_external,
            bridge_info
        ])
        .run(tauri::generate_context!())
        .expect("error while running OwlSend");
}

fn main() {
    run();
}
