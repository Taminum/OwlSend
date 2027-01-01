//! Session token storage in the Windows Credential Manager.
//!
//! Tokens are kept as Generic credentials keyed by the API server base URL
//! (`owlsend.auth:<canonical server>`), so different servers never overwrite
//! each other's session. The token is only ever returned to the bundled app
//! origin over Tauri IPC; it is never written to disk, localStorage or logs.

const SERVICE: &str = "OwlSend";
const ACCOUNT: &str = "OwlSend";
const TARGET_PREFIX: &str = "owlsend.auth:";
const MAX_SERVER_CHARS: usize = 400;
const MAX_TOKEN_BYTES: usize = 8192;

/// Canonical server key: scheme + host + non-default port + path, with a
/// trailing slash removed and no query/fragment/credentials. Only http(s) is
/// accepted, matching what the API client can talk to.
pub fn normalize_server(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("server is required".to_string());
    }
    let url = tauri::Url::parse(trimmed).map_err(|_| "invalid server".to_string())?;
    match url.scheme() {
        "http" | "https" => {}
        _ => return Err("unsupported server scheme".to_string()),
    }
    if url.host_str().is_none() {
        return Err("invalid server".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("invalid server".to_string());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("invalid server".to_string());
    }
    let origin = url.origin().ascii_serialization();
    let path = url.path().trim_end_matches('/');
    let canonical = if path.is_empty() {
        origin
    } else {
        format!("{origin}{path}")
    };
    if canonical.chars().count() > MAX_SERVER_CHARS {
        return Err("server is too long".to_string());
    }
    Ok(canonical)
}

pub fn credential_target(server: &str) -> Result<String, String> {
    let canonical = normalize_server(server)?;
    Ok(format!("{TARGET_PREFIX}{canonical}"))
}

fn validate_token(token: &str) -> Result<(), String> {
    if token.is_empty() || token.len() > MAX_TOKEN_BYTES {
        return Err("invalid token".to_string());
    }
    if !token.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("invalid token".to_string());
    }
    Ok(())
}

#[cfg(windows)]
fn entry_for(server: &str) -> Result<keyring::Entry, String> {
    let target = credential_target(server)?;
    keyring::Entry::new_with_target(&target, SERVICE, ACCOUNT)
        .map_err(|e| format!("credential store unavailable: {e}"))
}

#[tauri::command]
pub async fn credentials_get(server: String) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let entry = entry_for(&server)?;
        match entry.get_password() {
            Ok(token) => Ok(Some(token)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(format!("credential read failed: {e}")),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = server;
        Err("credential storage is only available on Windows".to_string())
    }
}

#[tauri::command]
pub async fn credentials_set(server: String, token: String) -> Result<(), String> {
    validate_token(&token)?;
    #[cfg(windows)]
    {
        let entry = entry_for(&server)?;
        entry
            .set_password(&token)
            .map_err(|e| format!("credential write failed: {e}"))
    }
    #[cfg(not(windows))]
    {
        let _ = server;
        Err("credential storage is only available on Windows".to_string())
    }
}

#[tauri::command]
pub async fn credentials_delete(server: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        let entry = entry_for(&server)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(format!("credential delete failed: {e}")),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = server;
        Err("credential storage is only available on Windows".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_key_is_stable_and_normalized() {
        assert_eq!(
            normalize_server("https://send.example/api/").unwrap(),
            "https://send.example/api"
        );
        assert_eq!(
            normalize_server("  HTTPS://Send.Example:443/api  ").unwrap(),
            "https://send.example/api"
        );
        assert_eq!(
            normalize_server("http://127.0.0.1:8092/").unwrap(),
            "http://127.0.0.1:8092"
        );
    }

    #[test]
    fn different_servers_get_different_credentials() {
        let a = credential_target("http://127.0.0.1:8092").unwrap();
        let b = credential_target("http://127.0.0.1:8093").unwrap();
        let c = credential_target("https://send.example/api").unwrap();
        assert_ne!(a, b);
        assert_ne!(a, c);
        assert_ne!(b, c);
        assert_eq!(a, "owlsend.auth:http://127.0.0.1:8092");
    }

    #[test]
    fn invalid_servers_are_rejected() {
        for raw in [
            "",
            "   ",
            "not a url",
            "file:///C:/Windows",
            "javascript:alert(1)",
            "https://user:pass@send.example/api",
            "https://send.example/api?x=1",
            "https://send.example/api#frag",
        ] {
            assert!(normalize_server(raw).is_err(), "expected rejection for {raw:?}");
        }
    }

    #[test]
    fn token_shape_is_validated() {
        assert!(validate_token("header.payload.signature").is_ok());
        assert!(validate_token("").is_err());
        assert!(validate_token("has space").is_err());
        assert!(validate_token("line\nbreak").is_err());
        assert!(validate_token(&"a".repeat(MAX_TOKEN_BYTES + 1)).is_err());
    }
}
