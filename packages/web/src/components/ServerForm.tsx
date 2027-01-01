import { useState } from "react";
import { getNative } from "../transfer/native";

function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message) return message;
  }
  return "Something went wrong.";
}

export function ServerForm({ initialUrl = "" }: { initialUrl?: string }) {
  const native = getNative();
  const [url, setUrl] = useState(initialUrl);
  const [busy, setBusy] = useState<"test" | "save" | null>(null);
  const [status, setStatus] = useState<{ kind: "ok" | "error" | "info"; text: string } | null>(null);

  async function testConnection() {
    if (!native?.serverTest || busy) return;
    setBusy("test");
    setStatus({ kind: "info", text: "Checking…" });
    try {
      const res = await native.serverTest(url);
      if (res.ok) {
        setStatus({ kind: "ok", text: `Server answered${res.url ? ` at ${res.url}` : ""}.` });
      } else {
        setStatus({ kind: "error", text: res.error || "Could not reach that address." });
      }
    } catch (error) {
      setStatus({ kind: "error", text: errorText(error) });
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    if (!native?.serverSet || busy) return;
    setBusy("save");
    setStatus({ kind: "info", text: "Saving…" });
    try {
      const res = await native.serverSet(url);
      if (!res.ok) {
        setStatus({ kind: "error", text: res.error || "Could not save that address." });
        setBusy(null);
        return;
      }
      setStatus({ kind: "ok", text: `Saved ${res.url ?? ""}. Reloading…` });
      window.setTimeout(() => window.location.reload(), 150);
    } catch (error) {
      setStatus({ kind: "error", text: errorText(error) });
      setBusy(null);
    }
  }

  return (
    <div>
      <div className="field">
        <label>Server address</label>
        <input
          className="input"
          type="text"
          value={url}
          placeholder="send.example.com"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          onChange={(e) => {
            setUrl(e.target.value);
            setStatus(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && url.trim()) void testConnection();
          }}
        />
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <button
          className="btn btn-primary"
          disabled={busy !== null || !url.trim()}
          onClick={() => void save()}
        >
          {busy === "save" ? "Saving…" : "Save & connect"}
        </button>
        <button
          className="btn btn-ghost"
          disabled={busy !== null || !url.trim()}
          onClick={() => void testConnection()}
        >
          {busy === "test" ? "Checking…" : "Test connection"}
        </button>
      </div>
      {status && (
        <p
          className={status.kind === "error" ? "error" : "muted"}
          style={{ margin: "10px 0 0", fontSize: 12.5 }}
        >
          {status.text}
        </p>
      )}
    </div>
  );
}
