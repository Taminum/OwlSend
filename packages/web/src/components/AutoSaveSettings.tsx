import { useEffect, useState } from "react";
import { api, contactName, type ContactEntry } from "../api";
import { useAuth } from "../auth/AuthContext";
import {
  AUTO_SAVE_MODES,
  CONFLICT_POLICIES,
  isLegacyAutoSaveConfig,
  normalizeAutoSaveConfig,
  type AutoSaveConfig,
  type AutoSaveMode,
  type AutoSavePatch,
  type ConflictPolicy,
} from "../transfer/autoSavePolicy";

const MODE_INFO: Record<AutoSaveMode, { title: string; description: string }> = {
  ask: {
    title: "Ask every time",
    description:
      "Incoming files and folders stay in staging until you click Save. Nothing is written to disk automatically.",
  },
  my_devices: {
    title: "My devices only",
    description:
      "Transfers from your own paired devices are saved automatically. Contacts and one-time codes always ask.",
  },
  trusted_contacts: {
    title: "Trusted contacts",
    description:
      "Only the contacts you mark below are saved automatically. Everyone else — and every code room — asks.",
  },
  disabled: {
    title: "Disabled",
    description: "Automatic saving is off. Every incoming file and folder asks before saving.",
  },
};

const CONFLICT_INFO: Record<ConflictPolicy, string> = {
  rename: "Keep both — rename the new one (name (1).ext)",
  skip: "Skip the new one — keep the existing file",
  ask: "Ask me each time a name conflicts",
  overwrite: "Overwrite the existing file (warning)",
};

function LimitInput({
  id,
  label,
  hint,
  value,
  disabled,
  onCommit,
}: {
  id: string;
  label: string;
  hint: string;
  value: number;
  disabled?: boolean;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => {
    setDraft(String(value));
  }, [value]);
  function commit() {
    const n = Number(draft);
    if (draft.trim() === "" || !Number.isFinite(n) || n < 0) {
      setDraft(String(value));
      return;
    }
    const next = Math.min(10_000_000, Math.floor(n));
    setDraft(String(next));
    if (next !== value) onCommit(next);
  }
  return (
    <div className="field autosave-limit">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="input"
        type="number"
        min={0}
        max={10_000_000}
        step={1}
        value={draft}
        disabled={disabled}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        }}
      />
      <span className="file-sub">{hint}</span>
    </div>
  );
}

// Desktop-only: automatic save modes, folder, conflict policy, limits and the
// trusted-contacts allowlist. Stored locally by the desktop shell (settings.json
// in Tauri, autosave.json in the older Electron shell) and never synced to the
// account. The legacy Electron bridge only knows {enabled, dir}, so it keeps the
// original toggle UI and the old contact/device behaviour.
export function AutoSaveSettings() {
  const { user } = useAuth();
  const native = typeof window !== "undefined" ? window.owlsend : undefined;
  const [config, setConfig] = useState<AutoSaveConfig | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [contacts, setContacts] = useState<ContactEntry[] | null>(null);
  const [contactsError, setContactsError] = useState(false);

  useEffect(() => {
    if (!native?.autoSaveGet) return;
    let cancelled = false;
    void native
      .autoSaveGet()
      .then((raw) => {
        if (!cancelled) setConfig(normalizeAutoSaveConfig(raw));
      })
      .catch(() => {
        if (!cancelled) setError("Couldn't load automatic save settings.");
      });
    return () => {
      cancelled = true;
    };
  }, [native]);

  const wantsContacts = Boolean(config && !config.legacy && config.mode === "trusted_contacts");
  useEffect(() => {
    if (!wantsContacts || !user) return;
    let cancelled = false;
    setContactsError(false);
    void api
      .listContacts()
      .then((res) => {
        if (!cancelled) setContacts(res.accepted);
      })
      .catch(() => {
        if (!cancelled) {
          setContactsError(true);
          setContacts([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [wantsContacts, user]);

  // Not the desktop app (or an older shell without auto-save) — render nothing.
  if (!native?.isDesktop || !native.autoSaveGet || !config) return null;

  const legacy = Boolean(config.legacy || isLegacyAutoSaveConfig(config));

  async function save(patch: AutoSavePatch) {
    if (!native?.autoSaveSet || busy) return;
    setBusy(true);
    setError(null);
    try {
      const raw = await native.autoSaveSet!(patch);
      setConfig(normalizeAutoSaveConfig(raw));
      window.dispatchEvent(new Event("owlsend-autosave"));
    } catch {
      setError("Couldn't save automatic save settings.");
    } finally {
      setBusy(false);
    }
  }

  async function changeDir() {
    if (!native?.autoSavePickDir) return;
    setError(null);
    try {
      const raw = await native.autoSavePickDir();
      setConfig(normalizeAutoSaveConfig(raw));
      window.dispatchEvent(new Event("owlsend-autosave"));
    } catch {
      setError("Couldn't choose that folder.");
    }
  }

  async function toggleLegacy() {
    if (!native?.autoSaveSet || busy) return;
    setBusy(true);
    setError(null);
    try {
      const raw = await native.autoSaveSet({ enabled: !config?.enabled });
      setConfig(normalizeAutoSaveConfig(raw));
      window.dispatchEvent(new Event("owlsend-autosave"));
    } catch {
      setError("Couldn't save automatic save settings.");
    } finally {
      setBusy(false);
    }
  }

  function toggleTrusted(userId: string) {
    const next = config!.trustedContacts.includes(userId)
      ? config!.trustedContacts.filter((id) => id !== userId)
      : [...config!.trustedContacts, userId];
    void save({ trustedContacts: next });
  }

  if (legacy) {
    return (
      <div className="card">
        <div className="section-label">Automatic save</div>
        <label className="rs-switch-row">
          <span>
            <div className="file-name">Save incoming files automatically</div>
            <div className="file-sub">
              Contact and device transfers land in the folder below with no prompt. One-time-code
              transfers still ask. Update the desktop app for auto-save modes, conflict rules and
              limits.
            </div>
          </span>
          <button
            className={`rs-switch ${config.enabled ? "on" : ""}`}
            role="switch"
            aria-checked={config.enabled}
            disabled={busy}
            onClick={() => void toggleLegacy()}
          >
            <span className="rs-switch-knob" />
          </button>
        </label>
        {config.enabled && (
          <div className="rs-path-row">
            <span className="rs-path" title={config.dir}>
              {config.dir}
            </span>
            <button className="btn btn-ghost btn-sm" onClick={() => void changeDir()}>
              Change…
            </button>
          </div>
        )}
        {error && (
          <p className="error" style={{ margin: "8px 0 0" }}>
            {error}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="card">
      <div className="section-label">Automatic save</div>

      <div
        className="autosave-modes"
        role="radiogroup"
        aria-label="Automatic save mode"
      >
        {AUTO_SAVE_MODES.map((mode) => (
          <label key={mode} className="autosave-option">
            <input
              type="radio"
              name="autosave-mode"
              value={mode}
              aria-label={MODE_INFO[mode].title}
              checked={config.mode === mode}
              disabled={busy}
              onChange={() => void save({ mode })}
            />
            <span>
              <span className="file-name">{MODE_INFO[mode].title}</span>
              <span className="file-sub">{MODE_INFO[mode].description}</span>
            </span>
          </label>
        ))}
      </div>

      <div className="rs-path-row">
        <span className="rs-path" title={config.dir || undefined}>
          {config.dir || "No folder selected"}
        </span>
        <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void changeDir()}>
          Change…
        </button>
      </div>

      {wantsContacts && (
        <div className="autosave-section">
          <div className="section-label">Trusted contacts</div>
          <p className="file-sub" style={{ marginTop: -4 }}>
            Auto-save only from the people checked here. Contacts are managed in the Contacts view.
          </p>
          {!user ? (
            <p className="file-sub">Sign in to choose trusted contacts.</p>
          ) : contactsError ? (
            <p className="file-sub">Couldn't load contacts.</p>
          ) : contacts === null ? (
            <p className="file-sub">Loading contacts…</p>
          ) : contacts.length === 0 ? (
            <p className="file-sub">No accepted contacts yet. Add one in Contacts first.</p>
          ) : (
            <ul className="file-list autosave-contacts">
              {contacts.map((c) => {
                const checked = config.trustedContacts.includes(c.user.id);
                return (
                  <li key={c.user.id} className="file-row">
                    <label className="autosave-contact-row">
                      <input
                        type="checkbox"
                        aria-label={`Trust ${contactName(c)}`}
                        checked={checked}
                        disabled={busy}
                        onChange={() => toggleTrusted(c.user.id)}
                      />
                      <span className="file-meta">
                        <span className="file-name">{contactName(c)}</span>
                        <span className="file-sub">
                          {checked ? "Auto-save is on for this contact" : "Asks before saving"}
                        </span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      <div className="autosave-section">
        <div className="field">
          <label htmlFor="autosave-conflict">When a file or folder with the same name already exists</label>
          <select
            id="autosave-conflict"
            className="input"
            value={config.conflictPolicy}
            disabled={busy}
            onChange={(e) => void save({ conflictPolicy: e.target.value as ConflictPolicy })}
          >
            {CONFLICT_POLICIES.map((policy) => (
              <option key={policy} value={policy}>
                {CONFLICT_INFO[policy]}
              </option>
            ))}
          </select>
          {config.conflictPolicy === "overwrite" && (
            <span className="autosave-warning">
              Warning: existing files and folders with the same name in the auto-save folder will be
              replaced. Nothing is overwritten silently, but this cannot be undone.
            </span>
          )}
          {config.conflictPolicy === "skip" && (
            <span className="file-sub">
              A conflicting incoming file is not saved; it stays in staging with status “Skipped —
              already exists” so you can still save it manually.
            </span>
          )}
          {config.conflictPolicy === "ask" && (
            <span className="file-sub">
              A native dialog asks whether to overwrite, keep both (rename) or skip each conflicting
              file or folder.
            </span>
          )}
        </div>
      </div>

      <div className="autosave-section">
        <div className="section-label">Limits</div>
        <div className="autosave-limits">
          <LimitInput
            id="autosave-max-file"
            label="Maximum auto-saved file size (MB)"
            hint="0 = no limit. Larger files ask and stay in staging."
            value={config.maxFileMb}
            disabled={busy}
            onCommit={(value) => void save({ maxFileMb: value })}
          />
          <LimitInput
            id="autosave-max-folder"
            label="Maximum auto-saved folder size (MB)"
            hint="0 = no limit. Larger folders ask and stay in staging."
            value={config.maxFolderMb}
            disabled={busy}
            onCommit={(value) => void save({ maxFolderMb: value })}
          />
          <LimitInput
            id="autosave-min-free"
            label="Keep free disk space (MB)"
            hint="Auto-save is skipped when the drive would have less free space left (including temporary copies)."
            value={config.minFreeMb}
            disabled={busy}
            onCommit={(value) => void save({ minFreeMb: value })}
          />
        </div>
      </div>

      {error && (
        <p className="error" style={{ margin: "8px 0 0" }}>
          {error}
        </p>
      )}
    </div>
  );
}
