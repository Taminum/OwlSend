use std::path::Path;

use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutostartStatus {
    /// True only when the Run entry points at this executable with --hidden.
    pub enabled: bool,
    /// True when any OwlSend Run entry exists (even for another path).
    pub registered: bool,
    pub command: Option<String>,
    pub matches_current_exe: bool,
}

impl AutostartStatus {
    fn disabled() -> Self {
        Self {
            enabled: false,
            registered: false,
            command: None,
            matches_current_exe: false,
        }
    }
}

pub fn current_exe_path() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| format!("cannot locate executable: {e}"))?;
    let exe = dunce::canonicalize(&exe).unwrap_or(exe);
    let exe = dunce::simplified(&exe);
    Ok(exe.to_string_lossy().to_string())
}

pub fn expected_command(exe: &str) -> String {
    format!("\"{exe}\" --hidden")
}

/// Split a Run entry into (executable path, arguments). Windows stores a quoted
/// path when it contains spaces; unquoted entries split at the first space.
pub fn parse_run_command(command: &str) -> (Option<String>, Vec<String>) {
    let trimmed = command.trim();
    if let Some(rest) = trimmed.strip_prefix('"') {
        if let Some(end) = rest.find('"') {
            let path = rest[..end].to_string();
            let args = rest[end + 1..]
                .split_whitespace()
                .map(|s| s.to_string())
                .collect();
            return (if path.is_empty() { None } else { Some(path) }, args);
        }
        return (None, Vec::new());
    }
    let mut parts = trimmed.split_whitespace();
    let path = parts.next().map(|s| s.to_string());
    let args = parts.map(|s| s.to_string()).collect();
    (path, args)
}

fn same_path(a: &str, b: &str) -> bool {
    let norm = |p: &str| -> String {
        let path = Path::new(p);
        let resolved = dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        dunce::simplified(&resolved)
            .to_string_lossy()
            .trim_end_matches(['\\', '/'])
            .to_ascii_lowercase()
    };
    norm(a) == norm(b)
}

pub fn evaluate_run_command(command: Option<String>, current_exe: &str) -> AutostartStatus {
    let Some(command) = command else {
        return AutostartStatus::disabled();
    };
    let (path, args) = parse_run_command(&command);
    let matches = path
        .as_deref()
        .map(|p| same_path(p, current_exe))
        .unwrap_or(false);
    let has_hidden = args.iter().any(|arg| arg == "--hidden");
    AutostartStatus {
        enabled: matches && has_hidden,
        registered: true,
        command: Some(command),
        matches_current_exe: matches,
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
    use winreg::RegKey;

    const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const VALUE_NAME: &str = "OwlSend";

    fn read_run_value() -> Result<Option<String>, String> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let key = match hkcu.open_subkey_with_flags(RUN_KEY, KEY_READ) {
            Ok(key) => key,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("cannot open startup registry key: {error}")),
        };
        match key.get_value::<String, _>(VALUE_NAME) {
            Ok(value) => Ok(Some(value)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(format!("cannot read startup registry value: {error}")),
        }
    }

    pub fn get_status() -> Result<AutostartStatus, String> {
        let current = current_exe_path()?;
        let command = read_run_value()?;
        Ok(evaluate_run_command(command, &current))
    }

    pub fn set_enabled(enabled: bool) -> Result<AutostartStatus, String> {
        let current = current_exe_path()?;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let (key, _) = hkcu
            .create_subkey_with_flags(RUN_KEY, KEY_READ | KEY_WRITE)
            .map_err(|e| format!("cannot open startup registry key: {e}"))?;
        if enabled {
            key.set_value(VALUE_NAME, &expected_command(&current))
                .map_err(|e| format!("cannot enable start with Windows: {e}"))?;
        } else {
            match key.delete_value(VALUE_NAME) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(format!("cannot disable start with Windows: {error}")),
            }
        }
        let command = read_run_value()?;
        Ok(evaluate_run_command(command, &current))
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;

    pub fn get_status() -> Result<AutostartStatus, String> {
        Ok(AutostartStatus::disabled())
    }

    pub fn set_enabled(_enabled: bool) -> Result<AutostartStatus, String> {
        Err("start with Windows is only supported on Windows".to_string())
    }
}

pub fn get_status() -> Result<AutostartStatus, String> {
    platform::get_status()
}

pub fn set_enabled(enabled: bool) -> Result<AutostartStatus, String> {
    platform::set_enabled(enabled)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_and_parses_quoted_command() {
        let exe = r"C:\Program Files\OwlSend\OwlSend.exe";
        let command = expected_command(exe);
        assert_eq!(command, r#""C:\Program Files\OwlSend\OwlSend.exe" --hidden"#);
        let (path, args) = parse_run_command(&command);
        assert_eq!(path.as_deref(), Some(exe));
        assert_eq!(args, vec!["--hidden".to_string()]);
    }

    #[test]
    fn parses_unquoted_command() {
        let (path, args) = parse_run_command("C:\\OwlSend\\owlsend.exe --hidden");
        assert_eq!(path.as_deref(), Some("C:\\OwlSend\\owlsend.exe"));
        assert_eq!(args, vec!["--hidden".to_string()]);
    }

    #[test]
    fn evaluates_matching_and_foreign_entries() {
        let exe = r"C:\Apps\OwlSend\owlsend.exe";
        let matching = evaluate_run_command(Some(expected_command(exe)), exe);
        assert!(matching.enabled);
        assert!(matching.registered);
        assert!(matching.matches_current_exe);

        let other = evaluate_run_command(
            Some(r#""C:\Old\OwlSend.exe" --hidden"#.to_string()),
            exe,
        );
        assert!(!other.enabled);
        assert!(other.registered);
        assert!(!other.matches_current_exe);

        let missing_flag = evaluate_run_command(Some(format!("\"{exe}\"")), exe);
        assert!(!missing_flag.enabled);
        assert!(missing_flag.matches_current_exe);

        let none = evaluate_run_command(None, exe);
        assert!(!none.enabled);
        assert!(!none.registered);
    }

    #[test]
    fn same_path_is_case_insensitive() {
        assert!(same_path(
            r"C:\Apps\OwlSend\owlsend.exe",
            r"c:\apps\owlsend\OWLSEND.EXE"
        ));
        assert!(!same_path(
            r"C:\Apps\OwlSend\owlsend.exe",
            r"C:\Apps\OwlSend\other.exe"
        ));
    }
}
