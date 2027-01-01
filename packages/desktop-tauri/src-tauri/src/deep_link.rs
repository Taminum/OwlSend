use tauri::Url;

const ROOM_CODE_ALPHABET: &str = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const ROOM_CODE_LENGTH: usize = 8;
const PAIR_CODE_LENGTH: usize = 6;
const MAX_LINK_LEN: usize = 512;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DeepLinkAction {
    Receive(String),
    Pair(String),
}

impl DeepLinkAction {
    pub fn hash(&self) -> String {
        match self {
            DeepLinkAction::Receive(code) => format!("#receive={code}"),
            DeepLinkAction::Pair(code) => format!("#pair={code}"),
        }
    }
}

/// Parse and validate an `owlsend://` deep link. Only the two known actions are
/// accepted, only a single `code` query parameter is allowed (no tokens or
/// other secrets), and the code must match the exact room / pairing format.
pub fn parse_deep_link(raw: &str) -> Option<DeepLinkAction> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_LINK_LEN {
        return None;
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let url = Url::parse(trimmed).ok()?;
    if !url.scheme().eq_ignore_ascii_case("owlsend") {
        return None;
    }
    if url.port().is_some() || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    if url.fragment().is_some() {
        return None;
    }
    if !matches!(url.path(), "" | "/") {
        return None;
    }
    let action = url.host_str()?.to_ascii_lowercase();
    if !matches!(action.as_str(), "receive" | "pair") {
        return None;
    }
    let mut code: Option<String> = None;
    for (key, value) in url.query_pairs() {
        if key != "code" || code.is_some() {
            return None;
        }
        code = Some(value.to_string());
    }
    let code = code?;
    match action.as_str() {
        "receive" => validate_room_code(&code).map(DeepLinkAction::Receive),
        "pair" => validate_pair_code(&code).map(DeepLinkAction::Pair),
        _ => None,
    }
}

fn validate_room_code(raw: &str) -> Option<String> {
    let upper = raw.to_ascii_uppercase();
    if upper.len() != ROOM_CODE_LENGTH {
        return None;
    }
    if !upper
        .chars()
        .all(|c| ROOM_CODE_ALPHABET.contains(c))
    {
        return None;
    }
    Some(upper)
}

fn validate_pair_code(raw: &str) -> Option<String> {
    if raw.len() != PAIR_CODE_LENGTH || !raw.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(raw.to_string())
}

/// Register the `owlsend://` protocol handler under HKCU for the current user,
/// so Windows can launch the app for deep links even before an installer adds
/// its own entry. Idempotent; errors are non-fatal.
#[cfg(windows)]
pub fn register_protocol_handler() -> Result<(), String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let exe = crate::autostart::current_exe_path()?;
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = hkcu
        .create_subkey(r"Software\Classes\owlsend")
        .map_err(|e| format!("cannot register protocol: {e}"))?;
    key.set_value("", &"URL:OwlSend Protocol")
        .map_err(|e| format!("cannot register protocol: {e}"))?;
    key.set_value("URL Protocol", &"")
        .map_err(|e| format!("cannot register protocol: {e}"))?;
    let (command_key, _) = hkcu
        .create_subkey(r"Software\Classes\owlsend\shell\open\command")
        .map_err(|e| format!("cannot register protocol: {e}"))?;
    command_key
        .set_value("", &format!("\"{exe}\" \"%1\""))
        .map_err(|e| format!("cannot register protocol: {e}"))?;
    Ok(())
}

#[cfg(not(windows))]
pub fn register_protocol_handler() -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_valid_receive_and_pair_links() {
        assert_eq!(
            parse_deep_link("owlsend://receive?code=ABCD2345"),
            Some(DeepLinkAction::Receive("ABCD2345".to_string()))
        );
        assert_eq!(
            parse_deep_link("OWLSEND://Receive?code=abcd2345"),
            Some(DeepLinkAction::Receive("ABCD2345".to_string()))
        );
        assert_eq!(
            parse_deep_link("owlsend://pair?code=123456"),
            Some(DeepLinkAction::Pair("123456".to_string()))
        );
        assert_eq!(
            DeepLinkAction::Receive("ABCD2345".to_string()).hash(),
            "#receive=ABCD2345"
        );
        assert_eq!(
            DeepLinkAction::Pair("123456".to_string()).hash(),
            "#pair=123456"
        );
    }

    #[test]
    fn rejects_invalid_actions_codes_and_extra_parameters() {
        // Wrong scheme, unknown action, path, fragment, credentials/port.
        assert_eq!(parse_deep_link("https://receive?code=ABCD2345"), None);
        assert_eq!(parse_deep_link("owlsend://open?code=ABCD2345"), None);
        assert_eq!(parse_deep_link("owlsend://receive/extra?code=ABCD2345"), None);
        assert_eq!(parse_deep_link("owlsend://receive?code=ABCD2345#x"), None);
        assert_eq!(parse_deep_link("owlsend://user@receive?code=ABCD2345"), None);
        assert_eq!(parse_deep_link("owlsend://receive:80?code=ABCD2345"), None);
        // Code validation: length, alphabet, digits for pairing.
        assert_eq!(parse_deep_link("owlsend://receive?code=ABCD234"), None);
        assert_eq!(parse_deep_link("owlsend://receive?code=ABCD23450"), None);
        assert_eq!(parse_deep_link("owlsend://receive?code=ABCD1234"), None);
        assert_eq!(parse_deep_link("owlsend://receive?code=../../etc"), None);
        assert_eq!(parse_deep_link("owlsend://pair?code=12345"), None);
        assert_eq!(parse_deep_link("owlsend://pair?code=1234567"), None);
        assert_eq!(parse_deep_link("owlsend://pair?code=12a456"), None);
        assert_eq!(parse_deep_link("owlsend://receive"), None);
        // Secrets / unexpected query parameters are never forwarded.
        assert_eq!(
            parse_deep_link("owlsend://receive?code=ABCD2345&token=secret"),
            None
        );
        assert_eq!(
            parse_deep_link("owlsend://pair?code=123456&claimSecret=abc"),
            None
        );
        assert_eq!(
            parse_deep_link("owlsend://receive?code=ABCD2345&code=WXYZ6789"),
            None
        );
        assert_eq!(parse_deep_link(&format!("owlsend://receive?code=ABCD2345&pad={}", "x".repeat(600))), None);
    }

}
