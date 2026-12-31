// Auto-save behaviour in the Electron shell. Drives the native bridge the same
// way the renderer does and checks what lands on disk:
//  - toggle on + dialog-picked dir -> written with no prompt
//  - renderer-supplied dir         -> ignored (only the dialog picks the folder)
//  - same name again               -> de-duplicated ("hi (1).txt")
//  - traversal entries             -> rejected
//  - folder changed mid-session    -> next file uses the new folder, no restart
//  - toggle off                    -> NOT auto-saved
import { _electron as electron } from "playwright";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const bytesOf = (s) => Array.from(new TextEncoder().encode(s));

function startFakeServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === "/api/health") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      res.setHeader("content-type", "text/html");
      res.end("<!doctype html><html><body><div id='fake-app'>FAKE SERVER</div></body></html>");
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function main() {
  let failures = 0;
  const check = (n, ok, extra = "") => {
    console.log(`${ok ? "PASS" : "FAIL"}  ${n}${extra ? " — " + extra : ""}`);
    if (!ok) failures++;
  };

  const { server, url } = await startFakeServer();
  const userData = mkdtempSync(join(tmpdir(), "owlsend-ud-"));
  const saveDir = mkdtempSync(join(tmpdir(), "owlsend-save-"));
  const saveDir2 = mkdtempSync(join(tmpdir(), "owlsend-save2-"));
  const escapeName = `owlsend-escape-${process.pid}.txt`;
  // Isolate the config file so we don't touch the real user's autosave.json.
  const app = await electron.launch({
    args: [join(desktopDir, "main.js"), `--user-data-dir=${userData}`],
    env: { ...process.env, OWLSEND_URL: url },
  });

  const save = (win, arg) => win.evaluate((a) => window.owlsend.autoSaveFile(a), arg);

  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");

    // Stub the native folder dialog in the main process, then drive the real
    // autoSavePickDir IPC path.
    const pickDir = async (dir) => {
      await app.evaluate(({ dialog }, d) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [d] });
      }, dir);
      return win.evaluate(() => window.owlsend.autoSavePickDir());
    };

    // Default is OFF, so nothing is saved yet.
    const initial = await win.evaluate(() => window.owlsend.autoSaveGet());
    check("auto-save defaults to off", initial.enabled === false, JSON.stringify(initial));
    const r0 = await save(win, { name: "before.txt", bytes: bytesOf("x") });
    check("nothing saved while off", r0.saved === false);

    // Turn it on. A renderer-supplied dir must be ignored.
    const toggled = await win.evaluate(
      (dir) => window.owlsend.autoSaveSet({ enabled: true, dir }),
      saveDir2,
    );
    check("autoSaveSet ignores renderer-supplied dir", toggled.enabled === true && toggled.dir !== saveDir2, JSON.stringify(toggled));

    // Pick the folder through the (stubbed) native dialog.
    const picked = await pickDir(saveDir);
    check("dialog-picked folder is saved", picked.dir === saveDir, JSON.stringify(picked));

    // Contact transfer -> written, no dialog.
    const r1 = await save(win, { name: "hi.txt", bytes: bytesOf("first") });
    check("file auto-saved", r1.saved === true && existsSync(r1.path), JSON.stringify(r1));
    check("saved content correct", r1.path && readFileSync(r1.path, "utf8") === "first");
    check("saved into configured folder", r1.path && r1.path.startsWith(saveDir));

    // Same name again -> de-duplicated, original untouched.
    const r2 = await save(win, { name: "hi.txt", bytes: bytesOf("second") });
    check("duplicate name de-duplicated", r2.path && r2.path.endsWith("hi (1).txt"), r2.path);
    check("original not overwritten", readFileSync(join(saveDir, "hi.txt"), "utf8") === "first");

    // Folder auto-save: whole tree written under the configured folder, with
    // traversal/absolute entries rejected.
    const folderFiles = [
      { relativePath: "MyFolder/a.txt", bytes: bytesOf("A") },
      { relativePath: "MyFolder/sub/b.txt", bytes: bytesOf("B") },
      { relativePath: `../${escapeName}`, bytes: bytesOf("EVIL") },
      { relativePath: `MyFolder/../../${escapeName}`, bytes: bytesOf("EVIL") },
      { relativePath: "/abs.txt", bytes: bytesOf("EVIL") },
    ];
    const rf = await win.evaluate(
      (ff) => window.owlsend.autoSaveFolder({ folderName: "MyFolder", files: ff }),
      folderFiles,
    );
    check("folder auto-saved", rf.saved === true && existsSync(rf.path), JSON.stringify(rf));
    check("nested folder file written", rf.path && existsSync(join(rf.path, "sub", "b.txt")));
    check("folder file content correct", rf.path && readFileSync(join(rf.path, "a.txt"), "utf8") === "A");
    check("traversal entry rejected", !existsSync(join(tmpdir(), escapeName)));
    check("absolute entry rejected", !existsSync("/abs.txt") && !existsSync(join(saveDir, "abs.txt")));

    // Change the folder mid-session -> next file uses it, no restart.
    await pickDir(saveDir2);
    const r4 = await save(win, { name: "moved.txt", bytes: bytesOf("m") });
    check("new folder used mid-session (no restart)", r4.path && r4.path.startsWith(saveDir2), r4.path);

    // Toggle off -> stops saving.
    await win.evaluate(() => window.owlsend.autoSaveSet({ enabled: false }));
    const r5 = await save(win, { name: "after.txt", bytes: bytesOf("a") });
    check("toggling off stops auto-save", r5.saved === false);
  } finally {
    await app.close();
    server.close();
    for (const d of [userData, saveDir, saveDir2]) rmSync(d, { recursive: true, force: true });
  }

  console.log(`\n${failures === 0 ? "ALL AUTO-SAVE TESTS PASSED" : failures + " FAILED"}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("TEST ERROR:", e);
  process.exit(1);
});
