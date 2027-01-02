// Auto-save policy matrix: mode × peer type × trust × conflict × limit.
import test from "node:test";
import assert from "node:assert/strict";
import {
  autoSaveNoteText,
  basenameOfPath,
  conflictActionFor,
  constantAutoSaveDecision,
  evaluateAutoSave,
  normalizeAutoSaveConfig,
  savedDisplayName,
  savedNameDiffers,
  type AutoSaveConfig,
  type AutoSaveInput,
} from "../src/transfer/autoSavePolicy.ts";

const MIB = 1024 * 1024;
const ME = "user-me";
const ALICE = "user-alice";
const BOB = "user-bob";

function cfg(overrides: Partial<AutoSaveConfig> = {}): AutoSaveConfig {
  return normalizeAutoSaveConfig({
    mode: "trusted_contacts",
    dir: "C:\\Users\\me\\Downloads\\OwlSend",
    conflictPolicy: "rename",
    maxFileMb: 10,
    maxFolderMb: 20,
    minFreeMb: 1,
    trustedContacts: [ALICE],
    ...overrides,
  });
}

function input(overrides: Partial<AutoSaveInput> = {}): AutoSaveInput {
  return {
    peerKind: "contact",
    peerUserId: ALICE,
    selfUserId: ME,
    kind: "file",
    sizeBytes: 1024,
    ...overrides,
  };
}

test("normalizes new Tauri config with defaults and clamps limits", () => {
  const c = normalizeAutoSaveConfig({
    mode: "my_devices",
    dir: "D:\\recv",
    conflictPolicy: "skip",
    maxFileMb: 5,
    maxFolderMb: 0,
    minFreeMb: 10,
    trustedContacts: [" a ", "a", "", 42, "b"],
  });
  assert.equal(c.legacy, false);
  assert.equal(c.mode, "my_devices");
  assert.equal(c.enabled, true);
  assert.equal(c.dir, "D:\\recv");
  assert.equal(c.conflictPolicy, "skip");
  assert.equal(c.maxFileMb, 5);
  assert.equal(c.maxFolderMb, 0);
  assert.equal(c.minFreeMb, 10);
  assert.deepEqual(c.trustedContacts, ["a", "b"]);

  const empty = normalizeAutoSaveConfig({ mode: "ask" });
  assert.equal(empty.mode, "ask");
  assert.equal(empty.enabled, false);
  assert.equal(empty.conflictPolicy, "rename");
  assert.equal(empty.maxFileMb, 2048);
  assert.equal(empty.maxFolderMb, 8192);
  assert.equal(empty.minFreeMb, 512);
  assert.equal(empty.legacy, false);
  // An old shell that returns nothing shaped like a mode is treated as legacy.
  assert.equal(normalizeAutoSaveConfig({}).legacy, true);

  const bad = normalizeAutoSaveConfig({ mode: "nope", conflictPolicy: "bad", maxFileMb: -3 });
  assert.equal(bad.mode, "ask");
  assert.equal(bad.conflictPolicy, "rename");
  assert.equal(bad.maxFileMb, 2048);
});

test("legacy Electron {enabled, dir} config migrates without breaking old behaviour", () => {
  const on = normalizeAutoSaveConfig({ enabled: true, dir: "C:\\Old" });
  assert.equal(on.legacy, true);
  assert.equal(on.enabled, true);
  assert.equal(on.mode, "trusted_contacts");
  assert.equal(on.dir, "C:\\Old");
  assert.equal(on.conflictPolicy, "rename");

  const off = normalizeAutoSaveConfig({ enabled: false, dir: "C:\\Old" });
  assert.equal(off.legacy, true);
  assert.equal(off.enabled, false);
  assert.equal(off.mode, "ask");

  // Legacy on: contacts and devices auto-save, anonymous code rooms never do.
  const legacyOn = { ...on, maxFileMb: 2048 };
  assert.equal(legacyOn.legacy, true);
  assert.equal(evaluateAutoSave(legacyOn, input({ peerKind: "contact", peerUserId: BOB })).autoSave, true);
  assert.equal(evaluateAutoSave(legacyOn, input({ peerKind: "device", peerUserId: ME })).autoSave, true);
  assert.equal(evaluateAutoSave(legacyOn, input({ peerKind: "code", peerUserId: null })).autoSave, false);
  assert.equal(evaluateAutoSave(legacyOn, input({ peerKind: "unknown", peerUserId: null })).autoSave, false);
  assert.equal(evaluateAutoSave(legacyOn, input({ peerKind: "code" })).reason, "anonymous");

  const legacyOff = { ...off, maxFileMb: 2048 };
  assert.equal(evaluateAutoSave(legacyOff, input({ peerKind: "contact", peerUserId: ALICE })).autoSave, false);
  assert.equal(evaluateAutoSave(legacyOff, input({ peerKind: "contact", peerUserId: ALICE })).reason, "mode_ask");
});

test("Ask every time and Disabled ask for every peer type", () => {
  for (const mode of ["ask", "disabled"] as const) {
    const c = cfg({ mode });
    const expectedReason = mode === "ask" ? "mode_ask" : "mode_disabled";
    for (const peerKind of ["contact", "device", "code", "unknown"] as const) {
      const decision = evaluateAutoSave(
        c,
        input({
          peerKind,
          peerUserId: peerKind === "device" ? ME : ALICE,
        }),
      );
      assert.equal(decision.autoSave, false, `${mode}/${peerKind}`);
      assert.equal(decision.reason, expectedReason, `${mode}/${peerKind}`);
      assert.equal(decision.note, undefined, `${mode}/${peerKind} must not show a limit note`);
    }
  }
});

test("My devices only auto-saves verified own devices and asks for contacts/codes", () => {
  const c = cfg({ mode: "my_devices", trustedContacts: [] });
  assert.equal(evaluateAutoSave(c, input({ peerKind: "device", peerUserId: ME })).autoSave, true);
  // A device call is verified by the server as belonging to the same account.
  assert.equal(
    evaluateAutoSave(c, input({ peerKind: "device", peerUserId: ME, peerDeviceId: "dev-2" })).autoSave,
    true,
  );
  // A contact is never auto-saved in this mode, even if it is in trustedContacts.
  const contact = evaluateAutoSave(c, input({ peerKind: "contact", peerUserId: ALICE }));
  assert.equal(contact.autoSave, false);
  assert.equal(contact.reason, "not_my_device");
  // A device claimed for another account fails closed.
  const foreign = evaluateAutoSave(c, input({ peerKind: "device", peerUserId: BOB }));
  assert.equal(foreign.autoSave, false);
  assert.equal(foreign.reason, "unverified_peer");
  const missing = evaluateAutoSave(c, input({ peerKind: "device", peerUserId: null }));
  assert.equal(missing.autoSave, false);
  assert.equal(missing.reason, "unverified_peer");
  const anonymous = evaluateAutoSave(c, input({ peerKind: "code", peerUserId: null }));
  assert.equal(anonymous.autoSave, false);
  assert.equal(anonymous.reason, "anonymous");
});

test("Trusted contacts auto-saves only the explicit allowlist", () => {
  const c = cfg({ mode: "trusted_contacts", trustedContacts: [ALICE] });
  assert.equal(evaluateAutoSave(c, input({ peerKind: "contact", peerUserId: ALICE })).autoSave, true);
  const other = evaluateAutoSave(c, input({ peerKind: "contact", peerUserId: BOB }));
  assert.equal(other.autoSave, false);
  assert.equal(other.reason, "not_trusted_contact");
  const missingId = evaluateAutoSave(c, input({ peerKind: "contact", peerUserId: null }));
  assert.equal(missingId.autoSave, false);
  assert.equal(missingId.reason, "not_trusted_contact");
  // Own devices are not contacts: ask in this mode.
  const device = evaluateAutoSave(c, input({ peerKind: "device", peerUserId: ME }));
  assert.equal(device.autoSave, false);
  assert.equal(device.reason, "not_trusted_contact");
  // Code rooms are never trusted, even if their id string collides with a contact id.
  const code = evaluateAutoSave(c, input({ peerKind: "code", peerUserId: ALICE }));
  assert.equal(code.autoSave, false);
  assert.equal(code.reason, "anonymous");
  // Empty allowlist asks for everyone.
  const empty = cfg({ mode: "trusted_contacts", trustedContacts: [] });
  assert.equal(evaluateAutoSave(empty, input({ peerKind: "contact", peerUserId: ALICE })).autoSave, false);
});

test("size limits block auto-save with a clear note and never block normal ask modes", () => {
  const c = cfg({ mode: "trusted_contacts", trustedContacts: [ALICE], maxFileMb: 10, maxFolderMb: 20 });
  const okFile = evaluateAutoSave(c, input({ kind: "file", sizeBytes: 10 * MIB }));
  assert.equal(okFile.autoSave, true);
  const bigFile = evaluateAutoSave(c, input({ kind: "file", sizeBytes: 10 * MIB + 1 }));
  assert.equal(bigFile.autoSave, false);
  assert.equal(bigFile.reason, "file_too_large");
  assert.match(bigFile.message ?? "", /auto-save limit/);
  assert.equal(bigFile.note?.reason, "file_too_large");
  assert.match(bigFile.note?.message ?? "", /10 MB/);

  const okFolder = evaluateAutoSave(c, input({ kind: "folder", sizeBytes: 20 * MIB }));
  assert.equal(okFolder.autoSave, true);
  const bigFolder = evaluateAutoSave(c, input({ kind: "folder", sizeBytes: 20 * MIB + 1 }));
  assert.equal(bigFolder.autoSave, false);
  assert.equal(bigFolder.reason, "folder_too_large");
  assert.equal(bigFolder.note?.reason, "folder_too_large");

  // 0 = unlimited.
  const unlimited = cfg({ mode: "trusted_contacts", trustedContacts: [ALICE], maxFileMb: 0, maxFolderMb: 0 });
  assert.equal(evaluateAutoSave(unlimited, input({ kind: "file", sizeBytes: 500 * MIB })).autoSave, true);
  assert.equal(evaluateAutoSave(unlimited, input({ kind: "folder", sizeBytes: 500 * MIB })).autoSave, true);

  // Limits only apply after identity/mode eligibility: an untrusted contact
  // gets the trust reason, not a limit note.
  const untrustedBig = evaluateAutoSave(c, input({ peerKind: "contact", peerUserId: BOB, sizeBytes: 50 * MIB }));
  assert.equal(untrustedBig.autoSave, false);
  assert.equal(untrustedBig.reason, "not_trusted_contact");
  assert.equal(untrustedBig.note, undefined);
});

test("free disk space reserve blocks auto-save with a note", () => {
  const c = cfg({ mode: "trusted_contacts", trustedContacts: [ALICE], minFreeMb: 100, maxFileMb: 0 });
  const size = 50 * MIB;
  const enough = evaluateAutoSave(c, input({ sizeBytes: size, freeBytes: size + 100 * MIB }));
  assert.equal(enough.autoSave, true);
  const short = evaluateAutoSave(c, input({ sizeBytes: size, freeBytes: size + 100 * MIB - 1 }));
  assert.equal(short.autoSave, false);
  assert.equal(short.reason, "not_enough_space");
  assert.equal(short.note?.reason, "not_enough_space");
  assert.match(short.message ?? "", /Not enough free disk space/);
  // No estimate from the platform: the Rust side still checks real disk space.
  assert.equal(evaluateAutoSave(c, input({ sizeBytes: size, freeBytes: null })).autoSave, true);
  // 0 reserve disables the check.
  const noReserve = cfg({ mode: "trusted_contacts", trustedContacts: [ALICE], minFreeMb: 0, maxFileMb: 0 });
  assert.equal(evaluateAutoSave(noReserve, input({ sizeBytes: size, freeBytes: 0 })).autoSave, true);
});

test("conflict policy is carried into every decision and maps existing names", () => {
  const cases = [
    ["rename", "rename"],
    ["skip", "skip"],
    ["ask", "ask"],
    ["overwrite", "overwrite"],
  ] as const;
  for (const [policy, action] of cases) {
    assert.equal(conflictActionFor(policy, true), action);
    assert.equal(conflictActionFor(policy, false), "save");
    const c = cfg({ mode: "trusted_contacts", trustedContacts: [ALICE], conflictPolicy: policy });
    const conflict = evaluateAutoSave(c, input({ conflictExists: true }));
    assert.equal(conflict.autoSave, true);
    assert.equal(conflict.conflictPolicy, policy);
    assert.equal(conflict.conflictAction, action);
    const fresh = evaluateAutoSave(c, input({ conflictExists: false }));
    assert.equal(fresh.conflictAction, "save");
    // Even a blocked/ask decision still reports the configured conflict policy.
    const blocked = evaluateAutoSave(c, input({ peerKind: "contact", peerUserId: BOB, conflictExists: true }));
    assert.equal(blocked.conflictPolicy, policy);
    assert.equal(blocked.conflictAction, action);
  }
});

test("missing auto-save folder asks instead of guessing a destination", () => {
  const c = cfg({ mode: "trusted_contacts", trustedContacts: [ALICE], dir: "" });
  const d = evaluateAutoSave(c, input());
  assert.equal(d.autoSave, false);
  assert.equal(d.reason, "no_dir");
  assert.equal(d.note, undefined);
});

test("display helpers distinguish sender name and saved name", () => {
  assert.equal(savedDisplayName("report.pdf"), "report.pdf");
  assert.equal(savedDisplayName("report.pdf", "report (1).pdf"), "report (1).pdf");
  assert.equal(savedNameDiffers("report.pdf", "report.pdf"), false);
  assert.equal(savedNameDiffers("report.pdf", "report (1).pdf"), true);
  assert.equal(savedNameDiffers("report.pdf", undefined), false);
  assert.equal(
    autoSaveNoteText({ reason: "skipped_exists", message: "Skipped — already exists", skipped: true }),
    "Skipped — already exists",
  );
  assert.equal(autoSaveNoteText({ reason: "file_too_large", message: "Too big" }), "Too big");
  assert.equal(autoSaveNoteText(undefined), undefined);
  assert.equal(basenameOfPath("D:\\Recv\\report (1).pdf"), "report (1).pdf");
  assert.equal(basenameOfPath("/home/me/recv/report (1).pdf"), "report (1).pdf");
  assert.equal(basenameOfPath(undefined), undefined);
});

test("constant decision helper mirrors the old boolean switch", () => {
  assert.equal(constantAutoSaveDecision(true).autoSave, true);
  assert.equal(constantAutoSaveDecision(false).autoSave, false);
});
