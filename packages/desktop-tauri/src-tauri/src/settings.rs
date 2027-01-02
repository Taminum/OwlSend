use std::{
    fs,
    path::Path,
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::Url;

use crate::autosave::{self, AutoSaveConfig};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CloseBehavior {
    #[default]
    Tray,
    Quit,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DesktopSettings {
    pub server_url: Option<String>,
    pub close_behavior: CloseBehavior,
    pub privacy_mode: bool,
    pub auto_save: AutoSaveConfig,
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            server_url: None,
            close_behavior: CloseBehavior::Tray,
            privacy_mode: false,
            auto_save: AutoSaveConfig::default(),
        }
    }
}

#[derive(Debug, Deserialize, Default)]
#[serde(default)]
struct LegacyAutoSaveFile {
    enabled: bool,
    dir: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    pub close_behavior: Option<CloseBehavior>,
    pub privacy_mode: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    pub server_url: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ServerResult {
    pub fn ok(url: String) -> Self {
        Self {
            ok: true,
            url: Some(url),
            error: None,
        }
    }

    pub fn err(error: impl Into<String>, url: Option<String>) -> Self {
        Self {
            ok: false,
            url,
            error: Some(error.into()),
        }
    }
}

/// Turn user input into a bare origin: assume https when no scheme is given,
/// drop any path/trailing slash. Rejects credentials and non-http(s) schemes.
pub fn normalize_server_url(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return None;
    }
    if trimmed
        .chars()
        .any(|c| c.is_control() || c.is_whitespace())
    {
        return None;
    }
    let parsed = match Url::parse(trimmed) {
        Ok(url) if matches!(url.scheme(), "http" | "https") => url,
        Ok(_) => return None,
        Err(_) => {
            if trimmed.contains("://") {
                return None;
            }
            Url::parse(&format!("https://{trimmed}")).ok()?
        }
    };
    if parsed.host_str().map(|h| h.is_empty()).unwrap_or(true) {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    Some(parsed.origin().ascii_serialization())
}

pub fn load_settings(path: &Path) -> DesktopSettings {
    let raw = fs::read_to_string(path).ok();
    let has_auto_save = raw
        .as_deref()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
        .and_then(|value| value.get("autoSave").cloned())
        .is_some();
    let mut settings = raw
        .as_deref()
        .and_then(|text| serde_json::from_str::<DesktopSettings>(text).ok())
        .unwrap_or_default();
    if !has_auto_save {
        // Migrate the old standalone autosave.json ({enabled, dir}) into
        // settings.json once, preserving the chosen folder.
        let legacy_path = path.parent().map(|parent| parent.join("autosave.json"));
        if let Some(legacy_path) = legacy_path {
            if let Ok(legacy_raw) = fs::read_to_string(&legacy_path) {
                if let Ok(legacy) = serde_json::from_str::<LegacyAutoSaveFile>(&legacy_raw) {
                    settings.auto_save = autosave::from_legacy(legacy.enabled, legacy.dir);
                    save_settings(path, &settings);
                }
            }
        }
    }
    settings.auto_save.normalize();
    if let Some(url) = settings.server_url.as_deref() {
        settings.server_url = normalize_server_url(url);
    }
    settings
}

pub fn save_settings(path: &Path, settings: &DesktopSettings) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(settings) {
        let _ = fs::write(path, json);
    }
}

pub async fn test_server(input: &str) -> ServerResult {
    let Some(url) = normalize_server_url(input) else {
        return ServerResult::err("That doesn't look like a valid address.", None);
    };
    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    {
        Ok(client) => client,
        Err(_) => return ServerResult::err("Could not reach that address.", Some(url)),
    };
    match client.get(format!("{url}/api/health")).send().await {
        Ok(response) => {
            let status = response.status();
            if !status.is_success() {
                return ServerResult::err(
                    format!("Server responded with {}.", status.as_u16()),
                    Some(url),
                );
            }
            match response.json::<serde_json::Value>().await {
                Ok(body)
                    if body.get("status").and_then(|value| value.as_str()) == Some("ok") =>
                {
                    ServerResult::ok(url)
                }
                _ => ServerResult::err(
                    "That address answered, but it isn't an OwlSend server.",
                    Some(url),
                ),
            }
        }
        Err(error) if error.is_timeout() => {
            ServerResult::err("Timed out reaching the server.", Some(url))
        }
        Err(_) => ServerResult::err("Could not reach that address.", Some(url)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_origins() {
        assert_eq!(
            normalize_server_url("send.example.com"),
            Some("https://send.example.com".to_string())
        );
        assert_eq!(
            normalize_server_url("  http://127.0.0.1:18081/some/path?x=1  "),
            Some("http://127.0.0.1:18081".to_string())
        );
        assert_eq!(
            normalize_server_url("HTTPS://Send.Example.com:443/"),
            Some("https://send.example.com".to_string())
        );
        assert_eq!(
            normalize_server_url("http://[::1]:8080"),
            Some("http://[::1]:8080".to_string())
        );
    }

    #[test]
    fn rejects_invalid_or_unsafe_addresses() {
        assert_eq!(normalize_server_url(""), None);
        assert_eq!(normalize_server_url("   "), None);
        assert_eq!(normalize_server_url("ftp://example.com"), None);
        assert_eq!(normalize_server_url("javascript:alert(1)"), None);
        assert_eq!(normalize_server_url("https://user:pass@example.com"), None);
        assert_eq!(normalize_server_url("https://user@example.com"), None);
        assert_eq!(normalize_server_url("http://example.com/with space"), None);
        assert_eq!(normalize_server_url("http://"), None);
        assert_eq!(normalize_server_url("a".repeat(3000).as_str()), None);
    }

    #[test]
    fn settings_roundtrip_and_normalize_loaded_url() {
        let dir = std::env::temp_dir().join(format!("owlsend-settings-test-{}", std::process::id()));
        let path = dir.join("settings.json");
        let mut settings = DesktopSettings {
            server_url: Some("https://send.example.com".to_string()),
            close_behavior: CloseBehavior::Quit,
            privacy_mode: true,
            auto_save: AutoSaveConfig {
                mode: autosave::AutoSaveMode::TrustedContacts,
                dir: "D:\\Recv".to_string(),
                conflict_policy: autosave::ConflictPolicy::Skip,
                max_file_mb: 5,
                max_folder_mb: 6,
                min_free_mb: 7,
                trusted_contacts: vec!["u1".to_string()],
                ..AutoSaveConfig::default()
            },
        };
        settings.auto_save.normalize();
        save_settings(&path, &settings);
        let loaded = load_settings(&path);
        assert_eq!(loaded.server_url.as_deref(), Some("https://send.example.com"));
        assert_eq!(loaded.close_behavior, CloseBehavior::Quit);
        assert!(loaded.privacy_mode);
        assert_eq!(loaded.auto_save.mode, autosave::AutoSaveMode::TrustedContacts);
        assert!(loaded.auto_save.enabled);
        assert_eq!(loaded.auto_save.dir, "D:\\Recv");
        assert_eq!(loaded.auto_save.conflict_policy, autosave::ConflictPolicy::Skip);
        assert_eq!(loaded.auto_save.max_file_mb, 5);
        assert_eq!(loaded.auto_save.max_folder_mb, 6);
        assert_eq!(loaded.auto_save.min_free_mb, 7);
        assert_eq!(loaded.auto_save.trusted_contacts, vec!["u1".to_string()]);

        fs::write(&path, r#"{"serverUrl":"http://127.0.0.1:9/x","closeBehavior":"tray"}"#).unwrap();
        let loaded = load_settings(&path);
        assert_eq!(loaded.server_url.as_deref(), Some("http://127.0.0.1:9"));
        assert_eq!(loaded.close_behavior, CloseBehavior::Tray);
        assert!(!loaded.privacy_mode);
        assert_eq!(loaded.auto_save.mode, autosave::AutoSaveMode::Ask);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_legacy_autosave_json_into_settings() {
        let dir = std::env::temp_dir().join(format!(
            "owlsend-settings-migrate-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        fs::write(
            dir.join("autosave.json"),
            r#"{"enabled":true,"dir":"D:\\OldRecv"}"#,
        )
        .unwrap();
        let loaded = load_settings(&path);
        assert_eq!(loaded.auto_save.mode, autosave::AutoSaveMode::TrustedContacts);
        assert!(loaded.auto_save.enabled);
        assert_eq!(loaded.auto_save.dir, "D:\\OldRecv");
        assert!(loaded.auto_save.trusted_contacts.is_empty());
        // Migration is persisted into settings.json.
        let persisted = fs::read_to_string(&path).unwrap();
        assert!(persisted.contains("\"autoSave\""));
        assert!(persisted.contains("D:\\\\OldRecv"));
        // A second load uses settings.json and ignores the legacy file.
        fs::write(dir.join("autosave.json"), r#"{"enabled":false,"dir":"E:\\Other"}"#).unwrap();
        let again = load_settings(&path);
        assert_eq!(again.auto_save.mode, autosave::AutoSaveMode::TrustedContacts);
        assert_eq!(again.auto_save.dir, "D:\\OldRecv");
        let _ = fs::remove_dir_all(&dir);
    }
}
