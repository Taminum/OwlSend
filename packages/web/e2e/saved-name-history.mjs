// Receiver history keeps showing the name a file/folder was actually saved as
// after a restart, with the original sender name as "sent as"; the sender's
// history keeps the original name. The receiver page runs with a mocked
// desktop auto-save bridge so the shared web UI takes the native streaming
// auto-save path (rename conflict and ask -> Keep both both surface as a
// renamed saved name), without needing a real Tauri shell.
//
// Prereqs: api, signaling, web dev server and Postgres with the seeded
// alice@example.com / bob2@example.com users (as in the other web e2e tests).
import { chromium } from "playwright";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const WEB = process.env.WEB || "http://localhost:5173";
const API = process.env.API || "http://localhost:8081";
const FILE_RENAME = "restart-dup.txt";
const FILE_KEEPBOTH = "ask-me.txt";
const BATCH_FILES = ["batch-a.txt", "batch-b.txt"];
const FOLDER_RENAME = "FolderRename";
const FOLDER_HISTORY = `${FOLDER_RENAME}/ (2 files)`;
const FOLDER_SAVED_HISTORY = `${FOLDER_RENAME} (1)/ (2 files)`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loginContext(browser, email, password) {
  const context = await browser.newContext();
  const res = await context.request.post(`${API}/auth/login`, { data: { email, password } });
  if (!res.ok()) throw new Error(`login failed for ${email}: ${res.status()}`);
  const { user } = await res.json();
  return { context, userId: user.id };
}

// Minimal in-page window.owlsend bridge: desktop auto-save for Alice's
// transfers (trusted_contacts mode), returning "name (1)" when a pre-existing
// file/folder already uses the sender's name.
function installMockNativeBridge({ aliceId, initialFiles, initialFolders }) {
  const files = new Set(initialFiles.map((n) => n.toLowerCase()));
  const folders = new Set(initialFolders.map((n) => n.toLowerCase()));
  const handles = new Map();
  let nextHandle = 1;
  const config = {
    enabled: true,
    mode: "trusted_contacts",
    dir: "C:\\owlsend-mock",
    conflictPolicy: "rename",
    maxFileMb: 2048,
    maxFolderMb: 8192,
    minFreeMb: 512,
    trustedContacts: [aliceId],
  };
  function uniqueFile(name) {
    if (!files.has(name.toLowerCase())) return name;
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    for (let n = 1; n < 1000; n++) {
      const candidate = `${stem} (${n})${ext}`;
      if (!files.has(candidate.toLowerCase())) return candidate;
    }
    return `${stem}-${Date.now()}${ext}`;
  }
  function uniqueFolder(name) {
    if (!folders.has(name.toLowerCase())) return name;
    for (let n = 1; n < 1000; n++) {
      const candidate = `${name} (${n})`;
      if (!folders.has(candidate.toLowerCase())) return candidate;
    }
    return `${name}-${Date.now()}`;
  }
  window.owlsend = {
    isDesktop: true,
    autoSaveGet: async () => ({ ...config, trustedContacts: [...config.trustedContacts] }),
    autoSaveSet: async (patch) => ({ ...config, ...patch, enabled: true }),
    autoSavePickDir: async () => ({ ...config }),
    showInFolder: async () => true,
    notify: async () => {},
    notifyTransfer: async () => {},
    autoSaveStreamBegin: async ({ name, size }) => {
      const handle = `f${nextHandle++}`;
      const saved = uniqueFile(name);
      handles.set(handle, { kind: "file", name: saved, senderName: name, size, written: 0 });
      return {
        handle,
        path: `C:\\owlsend-mock\\${saved}`,
        name: saved,
        senderName: name,
        size,
      };
    },
    autoSaveStreamWrite: async ({ handle, chunk }) => {
      const h = handles.get(handle);
      if (!h) throw new Error("invalid_handle");
      h.written += chunk.byteLength;
    },
    autoSaveStreamEnd: async ({ handle }) => {
      const h = handles.get(handle);
      if (!h) throw new Error("invalid_handle");
      if (h.written !== h.size) throw new Error("size_mismatch");
      handles.delete(handle);
      files.add(h.name.toLowerCase());
      return {
        saved: true,
        path: `C:\\owlsend-mock\\${h.name}`,
        name: h.name,
        senderName: h.senderName,
        renamed: h.name !== h.senderName,
      };
    },
    autoSaveStreamAbort: async ({ handle }) => {
      handles.delete(handle);
    },
    autoSaveFolderStreamBegin: async ({ folderName, totalBytes }) => {
      const handle = `d${nextHandle++}`;
      const saved = uniqueFolder(folderName);
      handles.set(handle, {
        kind: "folder",
        name: saved,
        senderName: folderName,
        totalBytes,
        files: new Map(),
      });
      return {
        handle,
        path: `C:\\owlsend-mock\\${saved}`,
        name: saved,
        senderName: folderName,
        size: totalBytes,
      };
    },
    autoSaveFolderStreamWrite: async ({ handle, relativePath, chunk }) => {
      const h = handles.get(handle);
      if (!h) throw new Error("invalid_handle");
      const entry = h.files.get(relativePath) || { written: 0 };
      entry.written += chunk.byteLength;
      h.files.set(relativePath, entry);
    },
    autoSaveFolderStreamFileEnd: async ({ handle, relativePath, size }) => {
      const h = handles.get(handle);
      if (!h) throw new Error("invalid_handle");
      const entry = h.files.get(relativePath) || { written: 0 };
      if (entry.written !== size) throw new Error("size_mismatch");
      entry.done = true;
    },
    autoSaveFolderStreamDir: async () => {},
    autoSaveFolderStreamEnd: async ({ handle }) => {
      const h = handles.get(handle);
      if (!h) throw new Error("invalid_handle");
      handles.delete(handle);
      folders.add(h.name.toLowerCase());
      return {
        saved: true,
        path: `C:\\owlsend-mock\\${h.name}`,
        name: h.name,
        senderName: h.senderName,
        renamed: h.name !== h.senderName,
      };
    },
    autoSaveFolderStreamAbort: async ({ handle }) => {
      handles.delete(handle);
    },
    writeFolderFileStreamBegin: async () => ({ handle: "w1" }),
    writeFolderFileStreamChunk: async () => {},
    writeFolderFileStreamEnd: async () => {},
    writeFolderFileStreamAbort: async () => {},
    writeFolderDir: async () => {},
  };
}

function contactCard(page) {
  return page.locator(".card").filter({ has: page.locator(".panel-title", { hasText: "Send to a contact" }) });
}
function contactRow(page) {
  return contactCard(page)
    .locator(".file-row")
    .filter({ has: page.locator(".file-name", { hasText: /^Bob$/ }) })
    .first();
}
async function hideGlobalTransfers(page) {
  const hide = page.locator(".global-transfers button[title='Hide']");
  if (await hide.isVisible().catch(() => false)) {
    await hide.click({ timeout: 3000 }).catch(() => {});
    await sleep(150);
  }
}
async function closeReceivedModal(page) {
  const modal = page.locator(".received-modal");
  if (await modal.isVisible().catch(() => false)) {
    await modal.locator('button[title="Close"]').first().click({ timeout: 3000 }).catch(() => {});
    await modal.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  }
}
async function sendContactFile(alice, name, content) {
  await sendContactFiles(alice, [{ name, content }]);
}
async function sendContactFiles(alice, files) {
  await alice.locator(".nav-item", { hasText: "Send" }).click();
  const row = contactRow(alice);
  await row.locator(".file-sub.online-tag").waitFor({ timeout: 30000 });
  await hideGlobalTransfers(alice);
  const [chooser] = await Promise.all([
    alice.waitForEvent("filechooser"),
    row.getByRole("button", { name: "Send" }).click(),
  ]);
  await chooser.setFiles(
    files.map((f) => ({ name: f.name, mimeType: "text/plain", buffer: Buffer.from(f.content) })),
  );
}
async function sendContactFolder(alice, folderDir) {
  await alice.locator(".nav-item", { hasText: "Send" }).click();
  const row = contactRow(alice);
  await row.locator(".file-sub.online-tag").waitFor({ timeout: 30000 });
  await hideGlobalTransfers(alice);
  const [chooser] = await Promise.all([
    alice.waitForEvent("filechooser"),
    row.getByRole("button", { name: "Pick a folder" }).click(),
  ]);
  await chooser.setFiles(folderDir);
}
async function waitApiRow(context, fileName, pred = () => true, timeout = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const res = await context.request.get(`${API}/transfers`);
    if (res.ok()) {
      const { transfers } = await res.json();
      const row = transfers.find((t) => t.fileName === fileName && pred(t));
      if (row) return row;
    }
    await sleep(250);
  }
  return null;
}
async function openHistory(page) {
  await page.locator(".nav-item", { hasText: "History" }).click();
  await page.locator(".panel-title", { hasText: "History" }).waitFor({ timeout: 15000 });
}
async function waitHistoryRow(page, shownName, timeout = 15000) {
  const row = page
    .locator(".view .file-row")
    .filter({ has: page.locator(".file-name", { hasText: shownName }) })
    .first();
  await row.waitFor({ state: "visible", timeout });
  return (await row.innerText()).replace(/\s+/g, " ").trim();
}
async function waitGlobalRow(page, text, timeout = 45000) {
  const row = page
    .locator(".global-transfers .file-row")
    .filter({ hasText: text })
    .last();
  await row.waitFor({ state: "visible", timeout });
  return (await row.innerText()).replace(/\s+/g, " ").trim();
}

async function main() {
  const browser = await chromium.launch({
    args: ["--disable-features=WebRtcHideLocalIpsWithMdns"],
  });
  let failures = 0;
  const check = (n, ok, extra = "") => {
    console.log(`${ok ? "PASS" : "FAIL"}  ${n}${extra ? " — " + extra : ""}`);
    if (!ok) failures++;
  };

  const folderRoot = mkdtempSync(join(tmpdir(), "owlsend-saved-"));
  const folderDir = join(folderRoot, FOLDER_RENAME);
  mkdirSync(join(folderDir, "sub"), { recursive: true });
  writeFileSync(join(folderDir, "notes.txt"), "notes");
  writeFileSync(join(folderDir, "sub", "data.bin"), Buffer.alloc(64, 7));

  try {
    const alice = await loginContext(browser, "alice@example.com", "hunter2pass");
    const bob = await loginContext(browser, "bob2@example.com", "bobpass1234");
    await alice.context.request.post(`${API}/contacts`, { data: { userId: bob.userId } });
    await bob.context.request.post(`${API}/contacts`, { data: { userId: alice.userId } });

    // Clean rows from any previous run so file names stay unambiguous.
    const testFileNames = [FILE_RENAME, FILE_KEEPBOTH, ...BATCH_FILES];
    for (const who of [alice, bob]) {
      const res = await who.context.request.get(`${API}/transfers`);
      for (const t of (await res.json()).transfers.filter(
        (x) => testFileNames.includes(x.fileName) || x.fileName === FOLDER_HISTORY,
      )) {
        await who.context.request.delete(`${API}/transfers/${t.id}`);
      }
    }

    await bob.context.addInitScript(installMockNativeBridge, {
      aliceId: alice.userId,
      initialFiles: [...testFileNames],
      initialFolders: [FOLDER_RENAME],
    });

    const alicePage = await alice.context.newPage();
    const bobPage = await bob.context.newPage();
    alicePage.on("console", (m) => m.type() === "error" && console.log("[alice console error]", m.text()));
    bobPage.on("console", (m) => m.type() === "error" && console.log("[bob console error]", m.text()));
    await alicePage.goto(WEB);
    await bobPage.goto(WEB);
    await alicePage.locator(".nav-item", { hasText: "Send" }).click();
    await bobPage.locator(".nav-item", { hasText: "Send" }).click();
    await alicePage.locator(".header-status .pulse-line").first().waitFor({ timeout: 20000 });
    await bobPage.locator(".header-status .pulse-line").first().waitFor({ timeout: 20000 });
    check("both peers online (presence)", true);

    // Delay the sender's first history POST so the recipient's saved-name
    // update races ahead of the row (404) and must be retried from the queue.
    let delayedOnce = false;
    await alicePage.route("**/transfers", async (route) => {
      if (route.request().method() === "POST" && !delayedOnce) {
        delayedOnce = true;
        await sleep(1200);
      }
      await route.continue();
    });

    // --- 1. Rename conflict: restart-dup.txt -> restart-dup (1).txt ---
    await sendContactFile(alicePage, FILE_RENAME, "dup-content-new");
    const bobModalText = await waitGlobalRow(bobPage, "restart-dup (1).txt");
    check(
      "receiver live row shows the saved name and 'sent as'",
      bobModalText.includes("restart-dup (1).txt") && bobModalText.includes("sent as restart-dup.txt"),
      bobModalText,
    );

    const bobSaved = await waitApiRow(
      bob.context,
      FILE_RENAME,
      (t) => t.savedName === "restart-dup (1).txt",
    );
    check(
      "recipient saved name reached the API (retried past the sender's POST race)",
      Boolean(bobSaved) && bobSaved.direction === "received",
      JSON.stringify(bobSaved),
    );
    const aliceRow = await waitApiRow(alice.context, FILE_RENAME);
    check(
      "sender row stays the original name with no savedName",
      Boolean(aliceRow) && aliceRow.fileName === "restart-dup.txt" && aliceRow.savedName === null,
      JSON.stringify(aliceRow),
    );

    // --- Restart the receiver app (page reload) and check History ---
    await bobPage.reload();
    await bobPage.locator(".sidebar").waitFor({ timeout: 20000 });
    await openHistory(bobPage);
    const bobHistory1 = await waitHistoryRow(bobPage, "restart-dup (1).txt");
    check(
      "after restart receiver History shows the saved name + sent as",
      bobHistory1.includes("restart-dup (1).txt") && bobHistory1.includes("sent as restart-dup.txt"),
      bobHistory1,
    );
    const pendingLeft = await bobPage.evaluate(() =>
      localStorage.getItem("owlsend.pendingSavedNames.v1"),
    );
    check("pending saved-name queue is empty after sync", pendingLeft === null, String(pendingLeft));

    // Sender History (after a reload too) keeps the original name.
    await alicePage.unroute("**/transfers");
    await alicePage.reload();
    await alicePage.locator(".sidebar").waitFor({ timeout: 20000 });
    await openHistory(alicePage);
    const aliceHistory1 = await waitHistoryRow(alicePage, "restart-dup.txt");
    check(
      "sender History keeps the original name without sent as",
      aliceHistory1.includes("restart-dup.txt") &&
        !aliceHistory1.includes("restart-dup (1).txt") &&
        !aliceHistory1.includes("sent as"),
      aliceHistory1,
    );

    // --- 2. Folder rename: FolderRename -> FolderRename (1) ---
    await sendContactFolder(alicePage, folderDir);
    const bobFolderRow = await waitGlobalRow(bobPage, "FolderRename (1)/");
    check(
      "receiver live folder row shows the saved folder name",
      bobFolderRow.includes("FolderRename (1)/") && bobFolderRow.includes("sent as FolderRename"),
      bobFolderRow,
    );
    const bobFolderSaved = await waitApiRow(
      bob.context,
      FOLDER_HISTORY,
      (t) => t.savedName === FOLDER_SAVED_HISTORY,
    );
    check(
      "folder saved name reached the API",
      Boolean(bobFolderSaved),
      JSON.stringify(bobFolderSaved),
    );
    const aliceFolderRow = await waitApiRow(alice.context, FOLDER_HISTORY);
    check(
      "sender folder row stays the original folder name",
      Boolean(aliceFolderRow) && aliceFolderRow.savedName === null,
      JSON.stringify(aliceFolderRow),
    );

    await bobPage.reload();
    await bobPage.locator(".sidebar").waitFor({ timeout: 20000 });
    await openHistory(bobPage);
    const bobHistoryFolder = await waitHistoryRow(bobPage, "FolderRename (1)/ (2 files)");
    check(
      "after restart receiver History shows the saved folder name + sent as",
      bobHistoryFolder.includes("FolderRename (1)/ (2 files)") &&
        bobHistoryFolder.includes("sent as FolderRename/ (2 files)"),
      bobHistoryFolder,
    );

    // --- 3. ask -> Keep both (rename): ask-me.txt -> ask-me (1).txt ---
    await sendContactFile(alicePage, FILE_KEEPBOTH, "keepboth-content");
    const bobAskRow = await waitGlobalRow(bobPage, "ask-me (1).txt");
    check(
      "receiver live row shows the Keep both name",
      bobAskRow.includes("ask-me (1).txt") && bobAskRow.includes("sent as ask-me.txt"),
      bobAskRow,
    );
    const bobAskSaved = await waitApiRow(
      bob.context,
      FILE_KEEPBOTH,
      (t) => t.savedName === "ask-me (1).txt",
    );
    check("Keep both saved name reached the API", Boolean(bobAskSaved), JSON.stringify(bobAskSaved));

    await bobPage.reload();
    await bobPage.locator(".sidebar").waitFor({ timeout: 20000 });
    await openHistory(bobPage);
    const bobHistoryAsk = await waitHistoryRow(bobPage, "ask-me (1).txt");
    check(
      "after restart receiver History shows the Keep both name + sent as",
      bobHistoryAsk.includes("ask-me (1).txt") && bobHistoryAsk.includes("sent as ask-me.txt"),
      bobHistoryAsk,
    );

    await alicePage.reload();
    await alicePage.locator(".sidebar").waitFor({ timeout: 20000 });
    await openHistory(alicePage);
    const aliceHistoryAsk = await waitHistoryRow(alicePage, "ask-me.txt");
    check(
      "sender History shows the original name for the Keep both transfer",
      aliceHistoryAsk.includes("ask-me.txt") &&
        !aliceHistoryAsk.includes("ask-me (1).txt") &&
        !aliceHistoryAsk.includes("sent as"),
      aliceHistoryAsk,
    );
    await closeReceivedModal(bobPage);

    // --- 4. Batch of two files: each history row gets its own saved name ---
    await sendContactFiles(alicePage, [
      { name: BATCH_FILES[0], content: "batch-a" },
      { name: BATCH_FILES[1], content: "batch-b" },
    ]);
    const bobBatchA = await waitApiRow(bob.context, BATCH_FILES[0], (t) => t.savedName === "batch-a (1).txt");
    const bobBatchB = await waitApiRow(bob.context, BATCH_FILES[1], (t) => t.savedName === "batch-b (1).txt");
    check(
      "batch: each file row gets its own saved name (no cross-attachment)",
      Boolean(bobBatchA) &&
        Boolean(bobBatchB) &&
        bobBatchA.id !== bobBatchB.id &&
        bobBatchA.savedName === "batch-a (1).txt" &&
        bobBatchB.savedName === "batch-b (1).txt",
      JSON.stringify([bobBatchA, bobBatchB]),
    );

    await bobPage.reload();
    await bobPage.locator(".sidebar").waitFor({ timeout: 20000 });
    await openHistory(bobPage);
    const bobHistoryBatchA = await waitHistoryRow(bobPage, "batch-a (1).txt");
    const bobHistoryBatchB = await waitHistoryRow(bobPage, "batch-b (1).txt");
    check(
      "after restart receiver History shows both batch saved names + sent as",
      bobHistoryBatchA.includes("sent as batch-a.txt") && bobHistoryBatchB.includes("sent as batch-b.txt"),
      `${bobHistoryBatchA} | ${bobHistoryBatchB}`,
    );

    // Cleanup history rows created by this run.
    try {
      for (const who of [alice, bob]) {
        const res = await who.context.request.get(`${API}/transfers`);
        for (const t of (await res.json()).transfers.filter(
          (x) => testFileNames.includes(x.fileName) || x.fileName === FOLDER_HISTORY,
        )) {
          await who.context.request.delete(`${API}/transfers/${t.id}`);
        }
      }
    } catch {
      /* best-effort cleanup */
    }
  } finally {
    await browser.close();
    rmSync(folderRoot, { recursive: true, force: true });
  }

  console.log(`\n${failures === 0 ? "ALL SAVED-NAME HISTORY TESTS PASSED" : failures + " FAILED"}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("TEST ERROR:", err);
  process.exit(1);
});
