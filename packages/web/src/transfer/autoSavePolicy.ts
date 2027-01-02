// Local auto-save policy: who may drop files into the auto-save folder without
// asking, which conflict rule applies, and whether size/free-space limits force
// a manual save instead. Pure functions so the policy can be unit-tested
// exhaustively and reused by every receive flow (contacts, own devices, code
// rooms).

export type AutoSaveMode = "ask" | "my_devices" | "trusted_contacts" | "disabled";
export type ConflictPolicy = "rename" | "skip" | "ask" | "overwrite";
export type PeerKind = "contact" | "device" | "code" | "unknown";
export type ConflictAction = "save" | "rename" | "skip" | "ask" | "overwrite";

export interface AutoSaveNote {
  reason: string;
  message: string;
  skipped?: boolean;
}

export interface AutoSaveConfig {
  // Legacy boolean kept in the wire format for older shells; derived from the
  // mode for new configs. `legacy` marks a config from an old shell (Electron)
  // that does not know about modes or conflict policies.
  enabled: boolean;
  mode: AutoSaveMode;
  dir: string;
  conflictPolicy: ConflictPolicy;
  maxFileMb: number;
  maxFolderMb: number;
  minFreeMb: number;
  trustedContacts: string[];
  legacy?: boolean;
}

export interface AutoSavePatch {
  enabled?: boolean;
  mode?: AutoSaveMode;
  conflictPolicy?: ConflictPolicy;
  maxFileMb?: number;
  maxFolderMb?: number;
  minFreeMb?: number;
  trustedContacts?: string[];
}

export type AutoSaveBlockReason =
  | "mode_ask"
  | "mode_disabled"
  | "anonymous"
  | "unverified_peer"
  | "not_my_device"
  | "not_trusted_contact"
  | "no_dir"
  | "file_too_large"
  | "folder_too_large"
  | "not_enough_space";

export interface AutoSaveDecision {
  autoSave: boolean;
  conflictPolicy: ConflictPolicy;
  conflictAction: ConflictAction;
  reason?: AutoSaveBlockReason;
  message?: string;
  // Set only when the user should be told why an otherwise eligible transfer
  // was not auto-saved (size/space limit, conflict skip). Normal "ask" modes
  // do not need a banner on every incoming file.
  note?: AutoSaveNote;
}

export interface AutoSaveInput {
  peerKind: PeerKind;
  peerUserId?: string | null;
  peerDeviceId?: string | null;
  selfUserId?: string | null;
  kind: "file" | "folder";
  sizeBytes: number;
  freeBytes?: number | null;
  conflictExists?: boolean;
}

export const AUTO_SAVE_MODES: AutoSaveMode[] = ["ask", "my_devices", "trusted_contacts", "disabled"];
export const CONFLICT_POLICIES: ConflictPolicy[] = ["rename", "skip", "ask", "overwrite"];

export const DEFAULT_MAX_FILE_MB = 2048;
export const DEFAULT_MAX_FOLDER_MB = 8192;
export const DEFAULT_MIN_FREE_MB = 512;
export const MAX_LIMIT_MB = 10_000_000;
const MAX_TRUSTED_CONTACTS = 1000;
const MIB = 1024 * 1024;

export const DEFAULT_AUTO_SAVE_CONFIG: AutoSaveConfig = {
  enabled: false,
  mode: "ask",
  dir: "",
  conflictPolicy: "rename",
  maxFileMb: DEFAULT_MAX_FILE_MB,
  maxFolderMb: DEFAULT_MAX_FOLDER_MB,
  minFreeMb: DEFAULT_MIN_FREE_MB,
  trustedContacts: [],
};

export function isAutoSaveMode(value: unknown): value is AutoSaveMode {
  return typeof value === "string" && (AUTO_SAVE_MODES as string[]).includes(value);
}

export function isConflictPolicy(value: unknown): value is ConflictPolicy {
  return typeof value === "string" && (CONFLICT_POLICIES as string[]).includes(value);
}

function clampLimit(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return Math.min(MAX_LIMIT_MB, Math.floor(value));
}

export function normalizeTrustedContacts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const id = item.trim().slice(0, 128);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_TRUSTED_CONTACTS) break;
  }
  return out;
}

// Accept both the new Tauri config and the legacy Electron `{enabled, dir}`
// shape. A config without `mode` is flagged `legacy` so the old shell keeps its
// original behaviour (auto-save for contacts/devices, never for code rooms) and
// the settings UI shows the legacy toggle instead of controls the shell ignores.
export function normalizeAutoSaveConfig(raw: unknown): AutoSaveConfig {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const legacy = r.mode === undefined;
  const rawEnabled = Boolean(r.enabled);
  let mode: AutoSaveMode;
  if (isAutoSaveMode(r.mode)) mode = r.mode;
  else if (legacy) mode = rawEnabled ? "trusted_contacts" : "ask";
  else mode = "ask";
  const enabled = legacy ? rawEnabled : mode === "my_devices" || mode === "trusted_contacts";
  return {
    enabled,
    mode,
    dir: typeof r.dir === "string" ? r.dir : "",
    conflictPolicy: isConflictPolicy(r.conflictPolicy) ? r.conflictPolicy : "rename",
    maxFileMb: clampLimit(r.maxFileMb, DEFAULT_MAX_FILE_MB),
    maxFolderMb: clampLimit(r.maxFolderMb, DEFAULT_MAX_FOLDER_MB),
    minFreeMb: clampLimit(r.minFreeMb, DEFAULT_MIN_FREE_MB),
    trustedContacts: normalizeTrustedContacts(r.trustedContacts),
    legacy,
  };
}

export function isLegacyAutoSaveConfig(raw: unknown): boolean {
  return !raw || typeof raw !== "object" || (raw as Record<string, unknown>).mode === undefined;
}

export function conflictActionFor(policy: ConflictPolicy, exists: boolean): ConflictAction {
  if (!exists) return "save";
  switch (policy) {
    case "rename":
      return "rename";
    case "skip":
      return "skip";
    case "ask":
      return "ask";
    case "overwrite":
      return "overwrite";
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function mbLabel(mb: number): string {
  if (mb >= 1024 && mb % 1024 === 0) return `${mb / 1024} GiB`;
  return `${mb} MB`;
}

export function evaluateAutoSave(config: AutoSaveConfig, input: AutoSaveInput): AutoSaveDecision {
  const conflictAction = conflictActionFor(config.conflictPolicy, Boolean(input.conflictExists));
  const base = { conflictPolicy: config.conflictPolicy, conflictAction };
  const ask = (
    reason: AutoSaveBlockReason,
    message?: string,
    note?: AutoSaveNote,
  ): AutoSaveDecision => ({ ...base, autoSave: false, reason, ...(message ? { message } : {}), ...(note ? { note } : {}) });

  // Legacy shells (Electron) only had an on/off switch. Preserve their
  // contact/device auto-save behaviour, but never treat an anonymous code room
  // as trusted.
  if (config.legacy) {
    if (!config.enabled) return ask("mode_ask");
    if (input.peerKind === "code" || input.peerKind === "unknown") return ask("anonymous");
  } else {
    if (config.mode === "disabled") return ask("mode_disabled");
    if (config.mode === "ask") return ask("mode_ask");
    if (input.peerKind === "code" || input.peerKind === "unknown") return ask("anonymous");
    if (config.mode === "my_devices") {
      if (input.peerKind !== "device") return ask("not_my_device");
      if (!input.selfUserId || !input.peerUserId || input.peerUserId !== input.selfUserId) {
        return ask("unverified_peer");
      }
    } else if (config.mode === "trusted_contacts") {
      if (input.peerKind !== "contact") return ask("not_trusted_contact");
      if (!input.peerUserId || !config.trustedContacts.includes(input.peerUserId)) {
        return ask("not_trusted_contact");
      }
    }
  }

  if (!config.dir || !config.dir.trim()) {
    return ask("no_dir", "Choose an auto-save folder in Settings → Automatic save.");
  }

  if (input.kind === "file" && config.maxFileMb > 0) {
    const limit = config.maxFileMb * MIB;
    if (input.sizeBytes > limit) {
      const message = `This file is ${formatBytes(input.sizeBytes)}, above the ${mbLabel(
        config.maxFileMb,
      )} auto-save limit. Save it manually or raise the limit in Settings → Automatic save.`;
      return ask("file_too_large", message, { reason: "file_too_large", message });
    }
  }
  if (input.kind === "folder" && config.maxFolderMb > 0) {
    const limit = config.maxFolderMb * MIB;
    if (input.sizeBytes > limit) {
      const message = `This folder is ${formatBytes(input.sizeBytes)}, above the ${mbLabel(
        config.maxFolderMb,
      )} auto-save limit. Save it manually or raise the limit in Settings → Automatic save.`;
      return ask("folder_too_large", message, { reason: "folder_too_large", message });
    }
  }
  if (
    typeof input.freeBytes === "number" &&
    Number.isFinite(input.freeBytes) &&
    config.minFreeMb > 0
  ) {
    const required = input.sizeBytes + config.minFreeMb * MIB;
    if (input.freeBytes < required) {
      const message = `Not enough free disk space to auto-save this ${
        input.kind
      }: need ${formatBytes(required)} including ${mbLabel(
        config.minFreeMb,
      )} kept free, only ${formatBytes(input.freeBytes)} available. Save it manually to another drive.`;
      return ask("not_enough_space", message, { reason: "not_enough_space", message });
    }
  }

  return { ...base, autoSave: true };
}

export function constantAutoSaveDecision(enabled: boolean): AutoSaveDecision {
  return {
    autoSave: enabled,
    conflictPolicy: "rename",
    conflictAction: "save",
  };
}

// UI helpers: show the name actually written to disk when it differs from the
// sender's name, and keep the sender name visible as "sent as".
export function savedDisplayName(senderName: string, savedName?: string): string {
  return savedName || senderName;
}

export function savedNameDiffers(senderName: string, savedName?: string): boolean {
  return Boolean(savedName && savedName !== senderName);
}

// Older shells (Electron) only return the final path; derive the actual saved
// name from it so the UI can still show the renamed name next to "sent as".
export function basenameOfPath(path?: string): string | undefined {
  if (!path) return undefined;
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : undefined;
}

export function autoSaveNoteText(note?: AutoSaveNote): string | undefined {
  if (!note) return undefined;
  if (note.skipped) return "Skipped — already exists";
  return note.message || note.reason;
}
