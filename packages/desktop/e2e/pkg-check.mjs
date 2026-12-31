import { _electron as electron } from "playwright";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const exe = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "win-unpacked", "OwlSend.exe");
const app = await electron.launch({
  executablePath: exe,
  env: { ...process.env, OWLSEND_URL: "http://localhost:5173" },
});
try {
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await win.locator(".brand-name").waitFor({ timeout: 20000 });
  const brand = await win.locator(".brand-name").textContent();
  const isDesktop = await win.evaluate(() => Boolean(window.owlsend && window.owlsend.isDesktop));
  console.log("packaged exe loaded app:", brand === "OwlSend", "| native API:", isDesktop);
  process.exitCode = brand === "OwlSend" && isDesktop ? 0 : 1;
} finally {
  await app.close();
}
