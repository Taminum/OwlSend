// OwlSend desktop shell. Electron's renderer is Chromium, so the whole web app
// (WebRTC, signaling, accounts, contacts, history, folders) runs inside a
// BrowserWindow unmodified. On top of that we expose native folder IPC so the
// receiver can write a real folder tree to disk — no File System Access API
// limits, no zip fallback.
const { app, BrowserWindow, ipcMain, dialog, Notification, shell, Menu, Tray, nativeImage, nativeTheme } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const { sanitizeFileName, safeRelativeParts, resolveWithin, isInsideOrEqual } = require("./pathSafety");

// Brand owl, used for the window/taskbar and the tray. Packed into the asar
// under assets/ so it resolves at runtime (build/ is buildResources and isn't
// shipped inside the app).
const ICON_PATH = path.join(__dirname, "assets", "icon.png");
const TRAY_ICON_PATH = path.join(__dirname, "assets", "tray.png");

let mainWindow = null;
let tray = null;
// The directory the user picked via pick-save-dir in this window session. Only
// writes inside this directory are allowed; the renderer never supplies a root.
let lastSaveDir = null;
// Directories the main process itself wrote to or the user picked — the only
// roots shell.showItemInFolder may reveal.
const knownSaveRoots = new Set();
// Distinguishes "user closed the window" (hide to tray) from "user chose Quit"
// (actually exit). See the window 'close' handler.
let isQuitting = false;

// --- Which server to load ---
//
// The desktop app is a thin Chromium shell: it loads the web app straight from
// a OwlSend server, and that server's own bundle already knows its API and
// signaling URLs. So all the user has to choose is one thing — the address of
// their server. It's stored here and can be changed from the menu later.
//
// OWLSEND_URL overrides everything, for development and the e2e tests.

function serverConfigPath() {
  return path.join(app.getPath("userData"), "server.json");
}

function readServerUrl() {
  try {
    const parsed = JSON.parse(fs.readFileSync(serverConfigPath(), "utf8"));
    return typeof parsed.url === "string" && parsed.url ? parsed.url : null;
  } catch {
    return null;
  }
}

function writeServerUrl(url) {
  fs.writeFileSync(serverConfigPath(), JSON.stringify({ url }, null, 2));
}

// Turn user input into a bare origin: assume https when no scheme is given,
// drop any path/trailing slash. Returns null if it isn't a valid http(s) URL.
function normalizeServerUrl(input) {
  let s = String(input || "").trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

const SETUP_URL = pathToFileURL(path.join(__dirname, "setup.html")).href;

// The origin the shell is currently allowed to load and trust for IPC: the
// dev/test override, else the saved server origin.
function appOrigin() {
  const override = process.env.OWLSEND_URL;
  if (override) {
    try {
      const u = new URL(override);
      if (u.protocol === "http:" || u.protocol === "https:") return u.origin;
    } catch {
      /* ignore malformed override */
    }
  }
  return readServerUrl();
}

function senderFrameUrl(event) {
  try {
    return event.senderFrame && typeof event.senderFrame.url === "string" ? event.senderFrame.url : "";
  } catch {
    return "";
  }
}

function isFromMainWindow(event) {
  try {
    return Boolean(mainWindow) && event.sender === mainWindow.webContents;
  } catch {
    return false;
  }
}

// The remote web app loaded from the selected server may use the file APIs.
function isTrustedAppSender(event) {
  if (!isFromMainWindow(event)) return false;
  const url = senderFrameUrl(event);
  if (!url) return false;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const allowed = appOrigin();
    return Boolean(allowed) && u.origin === allowed;
  } catch {
    return false;
  }
}

// Only the local setup page may read/change the server setting.
function isTrustedSetupSender(event) {
  if (!isFromMainWindow(event)) return false;
  const url = senderFrameUrl(event);
  if (!url) return false;
  return url.split("#")[0].split("?")[0] === SETUP_URL;
}

function isAllowedNavigation(target) {
  if (!target) return false;
  if (target.split("#")[0].split("?")[0] === SETUP_URL) return true;
  try {
    const u = new URL(target);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const allowed = appOrigin();
    return Boolean(allowed) && u.origin === allowed;
  } catch {
    return false;
  }
}

function isBytePayload(value) {
  return Array.isArray(value) || ArrayBuffer.isView(value);
}

// Confirm an address is actually a OwlSend server before committing to it,
// so a typo lands on a clear message instead of a blank window.
async function testServer(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(`${url}/api/health`, { signal: controller.signal });
    if (!res.ok) return { ok: false, error: `Server responded with ${res.status}.` };
    const body = await res.json().catch(() => null);
    if (!body || body.status !== "ok") {
      return { ok: false, error: "That address answered, but it isn't a OwlSend server." };
    }
    return { ok: true };
  } catch (e) {
    return {
      ok: false,
      error: e && e.name === "AbortError" ? "Timed out reaching the server." : "Could not reach that address.",
    };
  } finally {
    clearTimeout(timer);
  }
}

function loadSetup(win) {
  win.loadFile(path.join(__dirname, "setup.html"));
}

// --- Start at login (Windows registry Run entry) ---

// A portable build runs from a temp extraction directory, so app.getPath("exe")
// changes every launch and would register a dead path. electron-builder exposes
// the real launcher location for portable builds; fall back to the exe path for
// an installed one.
function loginItemPath() {
  return process.env.PORTABLE_EXECUTABLE_FILE || app.getPath("exe");
}

// Registered with an explicit path + args, so the query has to match BOTH to
// read the state back — on Windows getLoginItemSettings compares the launch
// command, not just "is something registered". Keep this in sync with the set.
const LOGIN_ITEM_ARGS = ["--hidden"]; // start into the tray on boot

function getOpenAtLogin() {
  return app.getLoginItemSettings({ path: loginItemPath(), args: LOGIN_ITEM_ARGS }).openAtLogin;
}

function setOpenAtLogin(enabled) {
  app.setLoginItemSettings({
    openAtLogin: enabled,
    path: loginItemPath(),
    args: LOGIN_ITEM_ARGS,
  });
}

// Set on boot when launched by the login item, so the window starts hidden.
const startHidden = process.argv.includes("--hidden");

// Pick what to show on launch: env override, then a saved server, else setup.
function loadStart(win) {
  const override = process.env.OWLSEND_URL;
  if (override) return win.loadURL(override);
  const saved = readServerUrl();
  if (saved) return win.loadURL(saved);
  loadSetup(win);
}

function createWindow() {
  lastSaveDir = null;
  const win = new BrowserWindow({
    width: 1120,
    height: 780,
    backgroundColor: "#121214",
    icon: ICON_PATH,
    show: !startHidden, // launched by the login item -> stay in the tray
    autoHideMenuBar: true, // clean chrome; press Alt for the menu
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = win;

  // Links that ask for a new window (e.g. GitHub releases) open in the system
  // browser; everything else is denied. No Electron window inherits the preload.
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const u = new URL(url);
      if (u.protocol === "http:" || u.protocol === "https:") void shell.openExternal(u.href);
    } catch {
      /* malformed URL -> deny */
    }
    return { action: "deny" };
  });

  // The renderer may only navigate within the selected server (or to the local
  // setup page when switching servers). Anything else is blocked.
  const guardNavigation = (event, url) => {
    if (!isAllowedNavigation(url)) event.preventDefault();
  };
  win.webContents.on("will-navigate", guardNavigation);
  win.webContents.on("will-redirect", guardNavigation);

  // Closing the window hides it to the tray rather than quitting: the web app
  // (and its signaling connection) keeps running in the hidden renderer, so the
  // user stays online and incoming transfers still arrive. Only Quit, which
  // sets isQuitting, actually tears the app down.
  win.on("close", (e) => {
    if (!isQuitting) {
      e.preventDefault();
      win.hide();
    }
  });

  loadStart(win);
  return win;
}

function showWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray() {
  const icon = nativeImage.createFromPath(TRAY_ICON_PATH);
  tray = new Tray(icon);
  tray.setToolTip("OwlSend — running in the background");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open OwlSend", click: showWindow },
      { label: "Switch server…", click: () => mainWindow && loadSetup(mainWindow) },
      { type: "separator" },
      {
        label: "Start at login",
        type: "checkbox",
        checked: getOpenAtLogin(),
        // item.checked is the new state — Electron toggles it before firing.
        click: (item) => setOpenAtLogin(item.checked),
      },
      { type: "separator" },
      { label: "Quit", click: () => { isQuitting = true; app.quit(); } },
    ]),
  );
  // Windows/Linux convention: a plain click on the tray icon opens the window.
  tray.on("click", showWindow);
}

function buildMenu() {
  const template = [
    {
      label: "OwlSend",
      submenu: [
        {
          label: "Switch server…",
          accelerator: "CmdOrCtrl+Shift+O",
          click: () => mainWindow && loadSetup(mainWindow),
        },
        { label: "Reload", accelerator: "CmdOrCtrl+R", click: () => mainWindow && mainWindow.reload() },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    // Clipboard shortcuts, so the address field and the app support copy/paste.
    { role: "editMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// A single instance only: relaunching the exe while it's in the tray should
// surface the existing window, not start a second app (two presences, two
// sessions). The lock is keyed on the user-data dir, so the e2e tests — each
// with its own --user-data-dir — are unaffected.
if (!app.requestSingleInstanceLock()) {
  isQuitting = true;
  app.quit();
} else {
  app.on("second-instance", showWindow);

  app.whenReady().then(() => {
    // The app is dark end-to-end; force the dark theme so Windows draws the
    // native title bar dark too (otherwise it defaults to a light/white bar that
    // clashes with the #121214 chrome).
    nativeTheme.themeSource = "dark";
    buildMenu();
    createTray();
    createWindow();
    app.on("activate", () => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win) showWindow();
      else createWindow();
    });
  });
}

// Fires on app.quit() (menu Quit, Ctrl+Q, or the tray). Marks the shutdown as
// real so the window 'close' handler stops hiding and lets the app exit.
app.on("before-quit", () => {
  isQuitting = true;
});

// --- Server selection IPC (used by setup.html) ---

ipcMain.handle("server:get", (event) => {
  if (!isTrustedSetupSender(event) && !isTrustedAppSender(event)) throw new Error("not_allowed");
  return readServerUrl();
});

ipcMain.handle("server:test", async (event, url) => {
  if (!isTrustedSetupSender(event) && !isTrustedAppSender(event)) {
    return { ok: false, error: "not_allowed" };
  }
  const normalized = normalizeServerUrl(url);
  if (!normalized) return { ok: false, error: "That doesn't look like a valid address." };
  return { ...(await testServer(normalized)), url: normalized };
});

ipcMain.handle("server:set", (event, url) => {
  // Only the local setup page may redirect the shell. Without this guard a
  // compromised remote page could silently point the app at an attacker's
  // server and phish the next sign-in.
  if (!isTrustedSetupSender(event)) return { ok: false, error: "not_allowed" };
  const normalized = normalizeServerUrl(url);
  if (!normalized) return { ok: false, error: "invalid" };
  lastSaveDir = null;
  writeServerUrl(normalized);
  if (mainWindow) mainWindow.loadURL(normalized);
  return { ok: true, url: normalized };
});

app.on("window-all-closed", () => {
  // The window hides rather than closes, so this normally never fires — the app
  // lives on in the tray. It only fires during a real Quit, where exiting is
  // exactly what we want.
  if (isQuitting && process.platform !== "darwin") app.quit();
});

// --- Auto-save config (desktop-local, NOT synced to the account: someone may
// want auto-save on their home PC but not on a shared work machine) ---

function configPath() {
  return path.join(app.getPath("userData"), "autosave.json");
}

function defaultConfig() {
  return { enabled: false, dir: path.join(app.getPath("downloads"), "OwlSend") };
}

function readConfig() {
  try {
    const raw = fs.readFileSync(configPath(), "utf8");
    const parsed = JSON.parse(raw);
    return {
      enabled: Boolean(parsed.enabled),
      dir: typeof parsed.dir === "string" && parsed.dir ? parsed.dir : defaultConfig().dir,
    };
  } catch {
    return defaultConfig();
  }
}

function writeConfig(config) {
  fs.writeFileSync(configPath(), JSON.stringify(config, null, 2));
}

// Never overwrite: "file.txt" -> "file (1).txt" -> "file (2).txt" ...
function uniquePath(dir, name) {
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  let candidate = path.join(dir, name);
  let n = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${stem} (${n})${ext}`);
    n += 1;
  }
  return candidate;
}

ipcMain.handle("autosave:get", (event) => {
  if (!isTrustedAppSender(event)) throw new Error("not_allowed");
  return readConfig();
});

// The renderer may only toggle the switch. The directory is chosen exclusively
// through the native dialog (autosave:pick-dir) and kept in the main process —
// a renderer-supplied `dir` is ignored.
ipcMain.handle("autosave:set", (event, patch) => {
  if (!isTrustedAppSender(event)) throw new Error("not_allowed");
  const current = readConfig();
  const enabled = patch && typeof patch.enabled === "boolean" ? patch.enabled : current.enabled;
  const next = { enabled, dir: current.dir };
  writeConfig(next);
  return next;
});

// Pick the auto-save folder; persists it and returns the updated config.
ipcMain.handle("autosave:pick-dir", async (event) => {
  if (!isTrustedAppSender(event)) throw new Error("not_allowed");
  const res = await dialog.showOpenDialog({
    properties: ["openDirectory", "createDirectory"],
    defaultPath: readConfig().dir,
  });
  if (res.canceled || !res.filePaths[0]) return readConfig();
  const next = { ...readConfig(), dir: res.filePaths[0] };
  writeConfig(next);
  return next;
});

// Save an incoming file into the configured auto-save folder. Eligibility is
// decided here from main-process state (the persisted switch and a directory
// chosen through the dialog) rather than a renderer-supplied boolean. The
// one-time-code flow simply never calls this; it keeps the manual prompt.
ipcMain.handle("autosave:save-file", async (event, arg) => {
  if (!isTrustedAppSender(event)) throw new Error("not_allowed");
  const config = readConfig();
  if (!config.enabled) return { saved: false };
  const { name, bytes } = arg ?? {};
  if (!isBytePayload(bytes)) throw new Error("invalid_payload");
  await fs.promises.mkdir(config.dir, { recursive: true });
  const safeName = sanitizeFileName(name, "file");
  const target = uniquePath(config.dir, safeName);
  await fs.promises.writeFile(target, Buffer.from(bytes));
  knownSaveRoots.add(path.resolve(config.dir));

  if (Notification.isSupported()) {
    const note = new Notification({ title: "Saved", body: path.basename(target) });
    // Windows Notification has no action buttons; clicking the toast opens the
    // folder. macOS also shows a "Show" action.
    note.on("click", () => shell.showItemInFolder(target));
    note.show();
  }
  return { saved: true, path: target };
});

// Never overwrite a folder either: "MyFolder" -> "MyFolder (1)" ...
function uniqueDir(parent, name) {
  let candidate = path.join(parent, name);
  let n = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(parent, `${name} (${n})`);
    n += 1;
  }
  return candidate;
}

// Auto-save a whole received folder tree, same gating as single files.
ipcMain.handle("autosave:save-folder", async (event, arg) => {
  if (!isTrustedAppSender(event)) throw new Error("not_allowed");
  const config = readConfig();
  if (!config.enabled) return { saved: false };
  const { folderName, files } = arg ?? {};
  if (!Array.isArray(files)) throw new Error("invalid_payload");
  await fs.promises.mkdir(config.dir, { recursive: true });
  const safeName = sanitizeFileName(folderName, "folder");
  const root = uniqueDir(config.dir, safeName);
  let written = 0;

  for (const f of files) {
    if (!f || !isBytePayload(f.bytes)) continue;
    const parts = safeRelativeParts(f.relativePath);
    if (!parts) continue; // reject traversal / absolute / empty segments
    // relativePath is like "MyFolder/sub/a.txt"; drop the leading folder segment
    // so files land under our (possibly de-duplicated) root.
    if (parts[0] === safeName) parts.shift();
    if (parts.length === 0) continue;
    const target = resolveWithin(root, parts);
    if (!target) continue; // guard traversal
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, Buffer.from(f.bytes));
    written += 1;
  }

  if (written === 0) return { saved: false };
  knownSaveRoots.add(path.resolve(config.dir));
  if (Notification.isSupported()) {
    const note = new Notification({ title: "Saved folder", body: `${path.basename(root)} (${written} files)` });
    note.on("click", () => shell.showItemInFolder(root));
    note.show();
  }
  return { saved: true, path: root };
});

ipcMain.handle("autosave:show-in-folder", (event, fullPath) => {
  if (!isTrustedAppSender(event)) throw new Error("not_allowed");
  if (typeof fullPath !== "string" || !fullPath) return false;
  const roots = [readConfig().dir, lastSaveDir, ...knownSaveRoots].filter(Boolean);
  if (!roots.some((root) => isInsideOrEqual(root, fullPath))) return false;
  shell.showItemInFolder(path.resolve(fullPath));
  return true;
});

// --- Native folder IPC ---

// Choose a destination directory to save a received folder into. The main
// process remembers it; write-folder-file writes only inside this root.
ipcMain.handle("pick-save-dir", async (event) => {
  if (!isTrustedAppSender(event)) throw new Error("not_allowed");
  const res = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] });
  if (res.canceled || !res.filePaths[0]) return null;
  lastSaveDir = res.filePaths[0];
  knownSaveRoots.add(path.resolve(lastSaveDir));
  return lastSaveDir;
});

// Write one received file's bytes to <lastSaveDir>/relativePath, creating dirs
// as needed. The root comes from the main-process dialog choice, never from the
// renderer, and relativePath is validated against traversal.
ipcMain.handle("write-folder-file", async (event, arg) => {
  if (!isTrustedAppSender(event)) throw new Error("not_allowed");
  if (!lastSaveDir) throw new Error("no_destination");
  const { relativePath, bytes } = arg ?? {};
  if (!isBytePayload(bytes)) throw new Error("invalid_payload");
  const parts = safeRelativeParts(relativePath);
  if (!parts) throw new Error("invalid path");
  const target = resolveWithin(lastSaveDir, parts);
  if (!target) throw new Error("invalid path");
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await fs.promises.writeFile(target, Buffer.from(bytes));
  return true;
});

// This machine's name, used as the default label when pairing this device.
ipcMain.handle("device-name", (event) => {
  if (!isTrustedAppSender(event)) throw new Error("not_allowed");
  const host = os.hostname();
  return { name: host || "Windows PC", platform: process.platform };
});
