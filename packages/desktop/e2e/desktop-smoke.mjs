// Smoke test for the Electron shell: launches it, confirms the web app loads
// unmodified, the native API is exposed, and native folder-write works
// (nested path created on disk — the desktop's key upgrade over the web).
import { _electron as electron } from "playwright";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const desktopDir = fileURLToPath(new URL("..", import.meta.url));

async function main() {
  let failures = 0;
  const check = (n, ok, extra = "") => {
    console.log(`${ok ? "PASS" : "FAIL"}  ${n}${extra ? " — " + extra : ""}`);
    if (!ok) failures++;
  };

  // OWLSEND_URL overrides the server picker, so the shell loads the dev web app
  // directly instead of showing the setup screen.
  const app = await electron.launch({
    args: [join(desktopDir, "main.js")],
    env: { ...process.env, OWLSEND_URL: process.env.OWLSEND_URL || "http://localhost:5173" },
  });
  const destRoot = mkdtempSync(join(tmpdir(), "owlsend-native-"));
  const escapeName = `owlsend-escape-${process.pid}.txt`;
  try {
    const win = await app.firstWindow();
    await win.waitForLoadState("domcontentloaded");
    await win.locator(".brand-name").waitFor({ timeout: 20000 });

    const brand = await win.locator(".brand-name").textContent();
    check("Electron loaded the web app", brand === "OwlSend", `brand="${brand}"`);

    const isDesktop = await win.evaluate(() => Boolean(window.owlsend && window.owlsend.isDesktop));
    check("native API exposed to renderer (window.owlsend)", isDesktop);

    const deadIpc = await win.evaluate(
      () =>
        typeof window.owlsend.readFile === "undefined" &&
        typeof window.owlsend.notify === "undefined" &&
        typeof window.owlsend.pickFolder === "undefined",
    );
    check("dead IPC (readFile/notify/pickFolder) removed", deadIpc);

    // The destination root comes from the native dialog (stubbed here), not
    // from the renderer.
    await app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, destRoot);

    // Native folder write: renderer -> IPC -> fs, with a nested relativePath and
    // subdirectory creation.
    const bytes = Array.from(new TextEncoder().encode("hello native folder"));
    await win.evaluate(
      async ({ bytes }) => {
        await window.owlsend.pickSaveDir();
        await window.owlsend.writeFolderFile({ relativePath: "myfolder/sub/deep.txt", bytes });
      },
      { bytes },
    );

    const written = join(destRoot, "myfolder", "sub", "deep.txt");
    check("native write created nested file on disk", existsSync(written));
    check(
      "native file content correct",
      existsSync(written) && readFileSync(written, "utf8") === "hello native folder",
    );

    const rejected = await win.evaluate(
      async ({ bytes, escapeName }) => {
        try {
          await window.owlsend.writeFolderFile({ relativePath: `../${escapeName}`, bytes });
          return false;
        } catch {
          return true;
        }
      },
      { bytes, escapeName },
    );
    check("traversal path rejected", rejected);
    check("escaped file not created", !existsSync(join(tmpdir(), escapeName)));
  } finally {
    await app.close();
    rmSync(destRoot, { recursive: true, force: true });
  }

  console.log(`\n${failures === 0 ? "ALL DESKTOP SMOKE TESTS PASSED" : failures + " FAILED"}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("TEST ERROR:", e);
  process.exit(1);
});
