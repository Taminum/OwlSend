use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use serde::{Deserialize, Serialize};

pub const DEFAULT_MAX_FILE_MB: u64 = 2048;
pub const DEFAULT_MAX_FOLDER_MB: u64 = 8192;
pub const DEFAULT_MIN_FREE_MB: u64 = 512;
pub const MAX_LIMIT_MB: u64 = 10_000_000;
const MAX_TRUSTED_CONTACTS: usize = 1000;
const MIB: u64 = 1024 * 1024;
static BACKUP_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoSaveMode {
    #[default]
    Ask,
    MyDevices,
    TrustedContacts,
    Disabled,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictPolicy {
    #[default]
    Rename,
    Skip,
    Ask,
    Overwrite,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutoSaveConfig {
    // Kept in the wire format for older clients; derived from `mode`.
    pub enabled: bool,
    pub mode: AutoSaveMode,
    pub dir: String,
    pub conflict_policy: ConflictPolicy,
    pub max_file_mb: u64,
    pub max_folder_mb: u64,
    pub min_free_mb: u64,
    pub trusted_contacts: Vec<String>,
}

impl Default for AutoSaveConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            mode: AutoSaveMode::Ask,
            dir: String::new(),
            conflict_policy: ConflictPolicy::Rename,
            max_file_mb: DEFAULT_MAX_FILE_MB,
            max_folder_mb: DEFAULT_MAX_FOLDER_MB,
            min_free_mb: DEFAULT_MIN_FREE_MB,
            trusted_contacts: Vec::new(),
        }
    }
}

impl AutoSaveConfig {
    pub fn is_active(&self) -> bool {
        matches!(self.mode, AutoSaveMode::MyDevices | AutoSaveMode::TrustedContacts)
    }

    pub fn normalize(&mut self) {
        self.max_file_mb = self.max_file_mb.min(MAX_LIMIT_MB);
        self.max_folder_mb = self.max_folder_mb.min(MAX_LIMIT_MB);
        self.min_free_mb = self.min_free_mb.min(MAX_LIMIT_MB);
        self.trusted_contacts = normalize_trusted_contacts(&self.trusted_contacts);
        self.enabled = self.is_active();
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AutoSavePatch {
    pub enabled: Option<bool>,
    pub mode: Option<AutoSaveMode>,
    pub conflict_policy: Option<ConflictPolicy>,
    pub max_file_mb: Option<u64>,
    pub max_folder_mb: Option<u64>,
    pub min_free_mb: Option<u64>,
    pub trusted_contacts: Option<Vec<String>>,
}

pub fn normalize_trusted_contacts(input: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in input {
        let id = raw.trim();
        if id.is_empty() || id.len() > 128 || out.iter().any(|existing| existing == id) {
            continue;
        }
        out.push(id.to_string());
        if out.len() >= MAX_TRUSTED_CONTACTS {
            break;
        }
    }
    out
}

pub fn apply_patch(config: &mut AutoSaveConfig, patch: AutoSavePatch) {
    if let Some(mode) = patch.mode {
        config.mode = mode;
    } else if let Some(enabled) = patch.enabled {
        // Legacy toggle from an older client: "on" maps to the explicit
        // allowlist mode (fail closed for contacts not on the list), "off" asks.
        config.mode = if enabled {
            AutoSaveMode::TrustedContacts
        } else {
            AutoSaveMode::Ask
        };
    }
    if let Some(policy) = patch.conflict_policy {
        config.conflict_policy = policy;
    }
    if let Some(value) = patch.max_file_mb {
        config.max_file_mb = value;
    }
    if let Some(value) = patch.max_folder_mb {
        config.max_folder_mb = value;
    }
    if let Some(value) = patch.min_free_mb {
        config.min_free_mb = value;
    }
    if let Some(list) = patch.trusted_contacts {
        config.trusted_contacts = list;
    }
    config.normalize();
}

// Migrates the old Electron/Tauri `autosave.json` `{enabled, dir}`. The old
// toggle auto-saved every contact/device transfer; the closest safe new mode
// is "trusted contacts" with an explicit (initially empty) allowlist, so the
// user re-confirms who may write to disk. The folder is preserved.
pub fn from_legacy(enabled: bool, dir: String) -> AutoSaveConfig {
    let mut config = AutoSaveConfig {
        mode: if enabled {
            AutoSaveMode::TrustedContacts
        } else {
            AutoSaveMode::Ask
        },
        dir,
        ..AutoSaveConfig::default()
    };
    config.normalize();
    config
}

pub fn is_reserved_windows_name(segment: &str) -> bool {
    let stem = segment.split('.').next().unwrap_or("").to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL"
            | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
            | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
    )
}

pub fn sanitize_file_name(input: &str) -> String {
    let base = input.rsplit(['/', '\\']).next().unwrap_or("");
    let mut out: String = base
        .chars()
        .filter(|c| {
            !c.is_control() && !matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*' | '/' | '\\')
        })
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

// "name.txt" -> "name (1).txt"; folders keep the whole name: "Folder (1)".
pub fn unique_path(dir: &Path, name: &str, is_dir: bool) -> PathBuf {
    let candidate = dir.join(name);
    if !candidate.exists() {
        return candidate;
    }
    if is_dir {
        for n in 1..100000 {
            let c = dir.join(format!("{name} ({n})"));
            if !c.exists() {
                return c;
            }
        }
        return dir.join(format!("{name}-{}", std::process::id()));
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConflictAction {
    New,
    Renamed,
    Overwrite,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ConflictOutcome {
    Save {
        path: PathBuf,
        name: String,
        action: ConflictAction,
    },
    Skip,
    Ask,
}

pub fn resolve_conflict(
    dir: &Path,
    name: &str,
    policy: ConflictPolicy,
    is_dir: bool,
) -> ConflictOutcome {
    let candidate = dir.join(name);
    if !candidate.exists() {
        return ConflictOutcome::Save {
            path: candidate,
            name: name.to_string(),
            action: ConflictAction::New,
        };
    }
    match policy {
        ConflictPolicy::Rename => {
            let path = unique_path(dir, name, is_dir);
            let actual = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(name)
                .to_string();
            ConflictOutcome::Save {
                path,
                name: actual,
                action: ConflictAction::Renamed,
            }
        }
        ConflictPolicy::Skip => ConflictOutcome::Skip,
        ConflictPolicy::Ask => ConflictOutcome::Ask,
        ConflictPolicy::Overwrite => ConflictOutcome::Save {
            path: candidate,
            name: name.to_string(),
            action: ConflictAction::Overwrite,
        },
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoSaveBlock {
    pub reason: String,
    pub message: String,
}

impl AutoSaveBlock {
    pub fn new(reason: &str, message: impl Into<String>) -> Self {
        Self {
            reason: reason.to_string(),
            message: message.into(),
        }
    }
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

fn format_limit_mb(mb: u64) -> String {
    if mb >= 1024 && mb % 1024 == 0 {
        format!("{} GiB", mb / 1024)
    } else {
        format!("{mb} MB")
    }
}

pub fn check_size_limit(
    config: &AutoSaveConfig,
    is_folder: bool,
    size: u64,
) -> Result<(), AutoSaveBlock> {
    let (limit_mb, reason, label) = if is_folder {
        (config.max_folder_mb, "folder_too_large", "folder")
    } else {
        (config.max_file_mb, "file_too_large", "file")
    };
    if limit_mb == 0 {
        return Ok(());
    }
    let limit = limit_mb.saturating_mul(MIB);
    if size > limit {
        return Err(AutoSaveBlock::new(
            reason,
            format!(
                "This {label} is {} — above the {} auto-save limit. Save it manually or raise the limit in Settings → Automatic save.",
                format_bytes(size),
                format_limit_mb(limit_mb)
            ),
        ));
    }
    Ok(())
}

// `needed` includes temporary copies (the in-progress temp file plus any
// existing target that is being overwritten/merged while the temp copy exists).
pub fn needed_bytes(size: u64, existing_target: u64) -> u64 {
    size.saturating_add(existing_target)
}

pub fn free_space_ok(
    available: Option<u64>,
    needed: u64,
    min_free_mb: u64,
) -> Result<(), AutoSaveBlock> {
    let Some(available) = available else {
        return Ok(());
    };
    let reserve = min_free_mb.saturating_mul(MIB);
    let required = needed.saturating_add(reserve);
    if available < required {
        return Err(AutoSaveBlock::new(
            "not_enough_space",
            format!(
                "Not enough free disk space to auto-save: need {} (including {} kept free), only {} available. Save it manually to another drive or raise the limit in Settings → Automatic save.",
                format_bytes(required),
                format_bytes(reserve),
                format_bytes(available)
            ),
        ));
    }
    Ok(())
}

#[cfg(windows)]
pub fn available_space(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = dir
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut free: u64 = 0;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok != 0 {
        Some(free)
    } else {
        None
    }
}

#[cfg(not(windows))]
pub fn available_space(_dir: &Path) -> Option<u64> {
    None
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

fn is_link_or_reparse(md: &fs::Metadata) -> bool {
    md.file_type().is_symlink() || is_reparse_point(md)
}

pub fn existing_size(path: &Path) -> u64 {
    fn walk(path: &Path, depth: usize) -> u64 {
        if depth > 64 {
            return 0;
        }
        let Ok(md) = fs::symlink_metadata(path) else {
            return 0;
        };
        if is_link_or_reparse(&md) {
            return 0;
        }
        if md.is_file() {
            return md.len();
        }
        if md.is_dir() {
            let mut total = 0u64;
            if let Ok(entries) = fs::read_dir(path) {
                for entry in entries.flatten() {
                    total = total.saturating_add(walk(&entry.path(), depth + 1));
                }
            }
            return total;
        }
        0
    }
    walk(path, 0)
}

fn backup_path(target: &Path) -> PathBuf {
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let n = BACKUP_COUNTER.fetch_add(1, Ordering::Relaxed);
    parent.join(format!(".owlsend-bak-{}-{n}", std::process::id()))
}

fn replace_path(temp: &Path, target: &Path) -> Result<(), String> {
    if !target.exists() {
        return fs::rename(temp, target).map_err(|e| format!("cannot finalize: {e}"));
    }
    if let Ok(md) = fs::symlink_metadata(target) {
        if is_link_or_reparse(&md) {
            return Err("invalid path".to_string());
        }
    }
    let backup = backup_path(target);
    fs::rename(target, &backup).map_err(|e| format!("cannot replace target: {e}"))?;
    match fs::rename(temp, target) {
        Ok(()) => {
            if backup.is_dir() {
                let _ = fs::remove_dir_all(&backup);
            } else {
                let _ = fs::remove_file(&backup);
            }
            Ok(())
        }
        Err(e) => {
            let _ = fs::rename(&backup, target);
            Err(format!("cannot finalize: {e}"))
        }
    }
}

pub fn replace_file(temp: &Path, target: &Path) -> Result<(), String> {
    if let Ok(md) = fs::symlink_metadata(target) {
        if is_link_or_reparse(&md) || md.is_dir() {
            return Err("invalid path".to_string());
        }
    }
    replace_path(temp, target)
}

// Moves a finished temp file into place. Never overwrites unless `overwrite`
// is true (explicit policy/answer); a race with a new conflicting name picks a
// fresh unique name instead of clobbering or losing the received bytes.
pub fn place_temp_file(temp: &Path, target: &Path, overwrite: bool) -> Result<PathBuf, String> {
    let parent = target
        .parent()
        .ok_or_else(|| "invalid path".to_string())?;
    let name = target
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "invalid path".to_string())?;
    if !target.exists() {
        match fs::rename(temp, target) {
            Ok(()) => return Ok(target.to_path_buf()),
            Err(err) => {
                if !target.exists() {
                    return Err(format!("cannot finalize file: {err}"));
                }
            }
        }
    }
    if overwrite {
        if let Ok(md) = fs::symlink_metadata(target) {
            if is_link_or_reparse(&md) || md.is_dir() {
                return Err("invalid path".to_string());
            }
        }
        replace_file(temp, target)?;
        Ok(target.to_path_buf())
    } else {
        let unique = unique_path(parent, name, false);
        fs::rename(temp, &unique).map_err(|e| format!("cannot finalize file: {e}"))?;
        Ok(unique)
    }
}

// Folder root conflict resolved as Overwrite: merge the temp tree into the
// existing folder, applying the same overwrite rule to every file inside
// (existing files with the same relative path are replaced; unrelated files in
// the existing folder are kept; a file/dir clash renames the incoming item).
pub fn merge_folder_overwrite(src: &Path, dest: &Path) -> Result<(), String> {
    if let Ok(md) = fs::symlink_metadata(dest) {
        if is_link_or_reparse(&md) {
            return Err("invalid path".to_string());
        }
        if !md.is_dir() {
            replace_path(src, dest)?;
            return Ok(());
        }
    } else {
        fs::rename(src, dest).map_err(|e| format!("cannot finalize folder: {e}"))?;
        return Ok(());
    }
    merge_dir_contents(src, dest)?;
    let _ = fs::remove_dir_all(src);
    Ok(())
}

fn merge_dir_contents(src: &Path, dest: &Path) -> Result<(), String> {
    let entries = fs::read_dir(src).map_err(|e| format!("cannot read folder: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("cannot read folder: {e}"))?;
        let from = entry.path();
        let name_os = entry.file_name();
        let name = name_os.to_string_lossy().to_string();
        let to = dest.join(&name_os);
        let md = match fs::symlink_metadata(&from) {
            Ok(md) => md,
            Err(_) => continue,
        };
        if is_link_or_reparse(&md) {
            continue;
        }
        let target_md = fs::symlink_metadata(&to).ok();
        if md.is_dir() {
            match target_md {
                Some(tmd) if is_link_or_reparse(&tmd) => return Err("invalid path".to_string()),
                Some(tmd) if tmd.is_dir() => {
                    merge_dir_contents(&from, &to)?;
                    let _ = fs::remove_dir(&from);
                }
                Some(_) => {
                    let unique = unique_path(dest, &name, true);
                    fs::rename(&from, &unique).map_err(|e| format!("cannot merge folder: {e}"))?;
                }
                None => {
                    fs::rename(&from, &to).map_err(|e| format!("cannot merge folder: {e}"))?;
                }
            }
        } else if md.is_file() {
            match target_md {
                Some(tmd) if is_link_or_reparse(&tmd) => return Err("invalid path".to_string()),
                Some(tmd) if tmd.is_dir() => {
                    let unique = unique_path(dest, &name, false);
                    fs::rename(&from, &unique).map_err(|e| format!("cannot merge file: {e}"))?;
                }
                Some(_) => {
                    replace_file(&from, &to)?;
                }
                None => {
                    fs::rename(&from, &to).map_err(|e| format!("cannot merge file: {e}"))?;
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "owlsend-autosave-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sanitizes_names_and_reserved_windows_names() {
        assert_eq!(sanitize_file_name("C:\\tmp\\report.pdf"), "report.pdf");
        assert_eq!(sanitize_file_name("../../evil.txt"), "evil.txt");
        assert_eq!(sanitize_file_name("CON.txt"), "_CON.txt");
        assert_eq!(sanitize_file_name(" . "), "download.bin");
        assert_eq!(sanitize_file_name("photo. "), "photo");
        assert_eq!(sanitize_file_name("a<b>c:d\"e|f?g*h"), "abcdefgh");
        let long = "x".repeat(300);
        assert_eq!(sanitize_file_name(&long).chars().count(), 180);
    }

    #[test]
    fn conflict_rename_uses_unique_name_and_keeps_extension() {
        let dir = temp_dir("rename");
        fs::write(dir.join("report.pdf"), b"old").unwrap();
        let out = resolve_conflict(&dir, "report.pdf", ConflictPolicy::Rename, false);
        match out {
            ConflictOutcome::Save { path, name, action } => {
                assert_eq!(action, ConflictAction::Renamed);
                assert_eq!(name, "report (1).pdf");
                assert_eq!(path, dir.join("report (1).pdf"));
            }
            other => panic!("unexpected {other:?}"),
        }
        fs::write(dir.join("report (1).pdf"), b"x").unwrap();
        match resolve_conflict(&dir, "report.pdf", ConflictPolicy::Rename, false) {
            ConflictOutcome::Save { name, .. } => assert_eq!(name, "report (2).pdf"),
            other => panic!("unexpected {other:?}"),
        }
        // Missing name: no rename needed.
        match resolve_conflict(&dir, "fresh.txt", ConflictPolicy::Rename, false) {
            ConflictOutcome::Save { name, action, .. } => {
                assert_eq!(name, "fresh.txt");
                assert_eq!(action, ConflictAction::New);
            }
            other => panic!("unexpected {other:?}"),
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn conflict_policies_cover_skip_overwrite_and_ask() {
        let dir = temp_dir("policies");
        fs::write(dir.join("a.txt"), b"old").unwrap();
        assert_eq!(
            resolve_conflict(&dir, "a.txt", ConflictPolicy::Skip, false),
            ConflictOutcome::Skip
        );
        assert_eq!(
            resolve_conflict(&dir, "a.txt", ConflictPolicy::Ask, false),
            ConflictOutcome::Ask
        );
        match resolve_conflict(&dir, "a.txt", ConflictPolicy::Overwrite, false) {
            ConflictOutcome::Save { path, name, action } => {
                assert_eq!(action, ConflictAction::Overwrite);
                assert_eq!(name, "a.txt");
                assert_eq!(path, dir.join("a.txt"));
            }
            other => panic!("unexpected {other:?}"),
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn folder_conflict_renames_whole_name() {
        let dir = temp_dir("folder-rename");
        fs::create_dir_all(dir.join("Photos.v2")).unwrap();
        match resolve_conflict(&dir, "Photos.v2", ConflictPolicy::Rename, true) {
            ConflictOutcome::Save { name, .. } => assert_eq!(name, "Photos.v2 (1)"),
            other => panic!("unexpected {other:?}"),
        }
        match resolve_conflict(&dir, "Photos.v2", ConflictPolicy::Skip, true) {
            ConflictOutcome::Skip => {}
            other => panic!("unexpected {other:?}"),
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn size_limits_block_above_threshold_and_zero_is_unlimited() {
        let mut config = AutoSaveConfig {
            max_file_mb: 2,
            max_folder_mb: 4,
            ..AutoSaveConfig::default()
        };
        config.normalize();
        assert!(check_size_limit(&config, false, 2 * MIB).is_ok());
        let err = check_size_limit(&config, false, 2 * MIB + 1).unwrap_err();
        assert_eq!(err.reason, "file_too_large");
        assert!(err.message.contains("2 MB"));
        assert!(check_size_limit(&config, true, 4 * MIB).is_ok());
        let err = check_size_limit(&config, true, 4 * MIB + 1).unwrap_err();
        assert_eq!(err.reason, "folder_too_large");

        config.max_file_mb = 0;
        config.max_folder_mb = 0;
        assert!(check_size_limit(&config, false, 100 * 1024 * MIB).is_ok());
        assert!(check_size_limit(&config, true, 100 * 1024 * MIB).is_ok());
    }

    #[test]
    fn free_space_check_includes_temp_copy_and_reserve() {
        let size = 100 * MIB;
        let reserve_mb = 50;
        let reserve = reserve_mb * MIB;
        // Exactly enough for the temp copy + reserve.
        assert!(free_space_ok(Some(size + reserve), size, reserve_mb).is_ok());
        let err = free_space_ok(Some(size + reserve - 1), size, reserve_mb).unwrap_err();
        assert_eq!(err.reason, "not_enough_space");
        // Overwriting an existing 40 MiB target needs temp + existing + reserve.
        let needed = needed_bytes(size, 40 * MIB);
        assert_eq!(needed, 140 * MIB);
        assert!(free_space_ok(Some(needed + reserve), needed, reserve_mb).is_ok());
        assert!(free_space_ok(Some(needed + reserve - 1), needed, reserve_mb).is_err());
        // Unknown free space is not an error (the OS check may be unavailable).
        assert!(free_space_ok(None, size, reserve_mb).is_ok());
    }

    #[test]
    fn place_temp_file_never_overwrites_unless_asked() {
        let dir = temp_dir("place");
        let target = dir.join("file.txt");
        fs::write(&target, b"existing").unwrap();
        let temp = dir.join(".part-1");
        fs::write(&temp, b"new").unwrap();
        let actual = place_temp_file(&temp, &target, false).unwrap();
        assert_eq!(actual, dir.join("file (1).txt"));
        assert_eq!(fs::read(&target).unwrap(), b"existing");
        assert_eq!(fs::read(&actual).unwrap(), b"new");
        assert!(!temp.exists());

        let temp2 = dir.join(".part-2");
        fs::write(&temp2, b"replacement").unwrap();
        let actual2 = place_temp_file(&temp2, &target, true).unwrap();
        assert_eq!(actual2, target);
        assert_eq!(fs::read(&target).unwrap(), b"replacement");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_folder_overwrite_replaces_inner_conflicts_and_keeps_unrelated() {
        let dir = temp_dir("merge");
        let dest = dir.join("Folder");
        let src = dir.join(".tmp-folder");
        fs::create_dir_all(dest.join("sub")).unwrap();
        fs::create_dir_all(src.join("sub")).unwrap();
        fs::create_dir_all(src.join("newdir")).unwrap();
        fs::write(dest.join("a.txt"), b"old-a").unwrap();
        fs::write(dest.join("keep.txt"), b"keep").unwrap();
        fs::create_dir_all(dest.join("clash")).unwrap();
        fs::write(dest.join("clash/inner.txt"), b"inner").unwrap();
        fs::write(dest.join("sub/b.txt"), b"old-b").unwrap();
        fs::write(src.join("a.txt"), b"new-a").unwrap();
        fs::write(src.join("sub/b.txt"), b"new-b").unwrap();
        fs::write(src.join("newdir/c.txt"), b"new-c").unwrap();
        fs::write(src.join("added.txt"), b"added").unwrap();
        merge_folder_overwrite(&src, &dest).unwrap();
        assert!(!src.exists());
        assert_eq!(fs::read(dest.join("a.txt")).unwrap(), b"new-a");
        assert_eq!(fs::read(dest.join("keep.txt")).unwrap(), b"keep");
        assert_eq!(fs::read(dest.join("sub/b.txt")).unwrap(), b"new-b");
        assert_eq!(fs::read(dest.join("newdir/c.txt")).unwrap(), b"new-c");
        assert_eq!(fs::read(dest.join("added.txt")).unwrap(), b"added");

        // A file-vs-directory clash renames the incoming item instead of
        // deleting the existing directory.
        let src2 = dir.join(".tmp-folder-2");
        fs::create_dir_all(&src2).unwrap();
        fs::write(src2.join("clash"), b"file-clash").unwrap();
        merge_folder_overwrite(&src2, &dest).unwrap();
        assert!(dest.join("clash").is_dir());
        assert_eq!(fs::read(dest.join("clash/inner.txt")).unwrap(), b"inner");
        assert_eq!(fs::read(dest.join("clash (1)")).unwrap(), b"file-clash");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_patch_validates_limits_and_trusted_contacts() {
        let mut config = AutoSaveConfig::default();
        assert_eq!(config.mode, AutoSaveMode::Ask);
        assert_eq!(config.conflict_policy, ConflictPolicy::Rename);
        assert_eq!(config.max_file_mb, DEFAULT_MAX_FILE_MB);
        assert!(!config.enabled);

        apply_patch(
            &mut config,
            AutoSavePatch {
                mode: Some(AutoSaveMode::TrustedContacts),
                conflict_policy: Some(ConflictPolicy::Skip),
                max_file_mb: Some(3),
                max_folder_mb: Some(0),
                min_free_mb: Some(4),
                trusted_contacts: Some(vec![
                    " u1 ".to_string(),
                    "u1".to_string(),
                    "".to_string(),
                    "u2".to_string(),
                ]),
                ..AutoSavePatch::default()
            },
        );
        assert_eq!(config.mode, AutoSaveMode::TrustedContacts);
        assert!(config.enabled);
        assert_eq!(config.conflict_policy, ConflictPolicy::Skip);
        assert_eq!(config.max_file_mb, 3);
        assert_eq!(config.max_folder_mb, 0);
        assert_eq!(config.min_free_mb, 4);
        assert_eq!(config.trusted_contacts, vec!["u1".to_string(), "u2".to_string()]);

        // Legacy boolean toggle from an old client still works and maps to a
        // fail-closed mode.
        apply_patch(
            &mut config,
            AutoSavePatch {
                enabled: Some(false),
                ..AutoSavePatch::default()
            },
        );
        assert_eq!(config.mode, AutoSaveMode::Ask);
        assert!(!config.enabled);
        apply_patch(
            &mut config,
            AutoSavePatch {
                enabled: Some(true),
                ..AutoSavePatch::default()
            },
        );
        assert_eq!(config.mode, AutoSaveMode::TrustedContacts);
        assert!(config.enabled);
    }

    #[test]
    fn legacy_config_migrates_to_explicit_mode() {
        let on = from_legacy(true, "C:\\Recv".to_string());
        assert_eq!(on.mode, AutoSaveMode::TrustedContacts);
        assert!(on.enabled);
        assert!(on.trusted_contacts.is_empty());
        assert_eq!(on.dir, "C:\\Recv");
        assert_eq!(on.conflict_policy, ConflictPolicy::Rename);
        assert_eq!(on.max_file_mb, DEFAULT_MAX_FILE_MB);

        let off = from_legacy(false, "C:\\Recv".to_string());
        assert_eq!(off.mode, AutoSaveMode::Ask);
        assert!(!off.enabled);
        assert_eq!(off.dir, "C:\\Recv");
    }

    #[test]
    fn config_roundtrip_json_uses_camel_case() {
        let mut config = AutoSaveConfig {
            mode: AutoSaveMode::MyDevices,
            dir: "D:\\Auto".to_string(),
            conflict_policy: ConflictPolicy::Overwrite,
            max_file_mb: 1,
            max_folder_mb: 2,
            min_free_mb: 3,
            trusted_contacts: vec!["u1".to_string()],
            ..AutoSaveConfig::default()
        };
        config.normalize();
        let json = serde_json::to_string(&config).unwrap();
        assert!(json.contains("\"conflictPolicy\":\"overwrite\""));
        assert!(json.contains("\"maxFileMb\":1"));
        assert!(json.contains("\"trustedContacts\":[\"u1\"]"));
        assert!(json.contains("\"mode\":\"my_devices\""));
        assert!(json.contains("\"enabled\":true"));
        let parsed: AutoSaveConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.mode, AutoSaveMode::MyDevices);
        assert_eq!(parsed.conflict_policy, ConflictPolicy::Overwrite);
        assert_eq!(parsed.max_file_mb, 1);
        assert_eq!(parsed.dir, "D:\\Auto");
    }

    #[test]
    fn existing_size_sums_files_and_ignores_links() {
        let dir = temp_dir("size");
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("a.txt"), b"12345").unwrap();
        fs::write(dir.join("sub/b.txt"), b"123").unwrap();
        assert_eq!(existing_size(&dir), 8);
        assert_eq!(existing_size(&dir.join("a.txt")), 5);
        assert_eq!(existing_size(&dir.join("missing")), 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn available_space_is_reported_on_windows() {
        let dir = temp_dir("free");
        let free = available_space(&dir);
        assert!(free.unwrap_or(0) > 0);
        let _ = fs::remove_dir_all(&dir);
    }
}
