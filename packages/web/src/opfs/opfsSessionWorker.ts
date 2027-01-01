// Dedicated worker that writes received data straight to OPFS.
//
// createSyncAccessHandle() is only available inside a Worker (never on the main
// thread), and its synchronous write() is the fast, well-supported path. Writes
// go to an EXPLICIT offset (write(data, { at })), not append: a resumed transfer
// may replay chunks we already have, and offset-addressed writes keep the file
// correct regardless of arrival order.
//
// The session manages a map of open handles (one per manifest entry id for a
// folder, or a single "main" handle for a file) so a folder of thousands of
// files uses one worker and one open handle at a time.
import { Zip, ZipPassThrough } from "fflate";
import type { ToOpfsWorker, FromOpfsWorker } from "./opfsMessages";

interface SyncAccessHandle {
  read(buffer: ArrayBufferView | ArrayBuffer, options?: { at?: number }): number;
  write(buffer: ArrayBufferView | ArrayBuffer, options?: { at?: number }): number;
  flush(): void;
  close(): void;
  getSize(): number;
}

const ctx = self as unknown as Worker;

let rootName = "";
let kind: "file" | "folder" = "file";
let dirHandle: FileSystemDirectoryHandle | null = null;
const handles = new Map<string, SyncAccessHandle>();

function post(msg: FromOpfsWorker): void {
  ctx.postMessage(msg);
}

ctx.onmessage = async (event: MessageEvent<ToOpfsWorker>) => {
  const msg = event.data;
  try {
    switch (msg.type) {
      case "init": {
        rootName = msg.rootName;
        kind = msg.kind;
        const root = await navigator.storage.getDirectory();
        if (kind === "folder") {
          dirHandle = await root.getDirectoryHandle(rootName, { create: true });
        }
        post({ type: "ready" });
        break;
      }
      case "open": {
        if (handles.has(msg.key)) {
          post({ type: "ok", reqId: msg.reqId });
          break;
        }
        const root = await navigator.storage.getDirectory();
        const fh =
          kind === "folder"
            ? await (dirHandle ?? root).getFileHandle(msg.key, { create: true })
            : await root.getFileHandle(rootName, { create: true });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const handle = (await (fh as any).createSyncAccessHandle()) as SyncAccessHandle;
        handles.set(msg.key, handle);
        post({ type: "ok", reqId: msg.reqId });
        break;
      }
      case "write": {
        const handle = handles.get(msg.key);
        if (!handle) throw new Error("write before open");
        handle.write(new Uint8Array(msg.data), { at: msg.at });
        post({ type: "ok", reqId: msg.reqId });
        break;
      }
      case "close": {
        const handle = handles.get(msg.key);
        if (!handle) throw new Error("close before open");
        handle.flush();
        const size = handle.getSize();
        handle.close();
        handles.delete(msg.key);
        if (msg.expectedSize >= 0 && size !== msg.expectedSize) {
          throw new Error(`size_mismatch:${size}:${msg.expectedSize}`);
        }
        post({ type: "ok", reqId: msg.reqId, size });
        break;
      }
      case "zip": {
        const out = handles.get("main");
        if (!out) throw new Error("zip before open");
        const root = await navigator.storage.getDirectory();
        const sourceDir = await root.getDirectoryHandle(msg.sourceRoot);
        let offset = 0;
        let zipError: Error | null = null;
        const zip = new Zip((err, dat) => {
          if (err) {
            zipError = err instanceof Error ? err : new Error(String(err));
            return;
          }
          if (dat && dat.length) {
            out.write(dat, { at: offset });
            offset += dat.length;
          }
        });
        const buffer = new Uint8Array(1024 * 1024);
        const addEmpty = (name: string): void => {
          const pass = new ZipPassThrough(name);
          zip.add(pass);
          if (zipError) throw zipError;
          pass.push(new Uint8Array(0), true);
          if (zipError) throw zipError;
        };
        for (const dir of msg.dirs) addEmpty(`${dir}/`);
        for (const file of msg.files) {
          if (file.size === 0) {
            addEmpty(file.relativePath);
            continue;
          }
          const fh = await sourceDir.getFileHandle(file.entryKey);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const source = (await (fh as any).createSyncAccessHandle()) as SyncAccessHandle;
          try {
            if (source.getSize() !== file.size) throw new Error("zip_source_size_mismatch");
            const pass = new ZipPassThrough(file.relativePath);
            zip.add(pass);
            if (zipError) throw zipError;
            let pos = 0;
            while (pos < file.size) {
              const want = Math.min(buffer.byteLength, file.size - pos);
              const n = source.read(buffer.subarray(0, want), { at: pos });
              if (n <= 0) throw new Error("zip_read_failed");
              const isLast = pos + n >= file.size;
              pass.push(buffer.subarray(0, n), isLast);
              if (zipError) throw zipError;
              pos += n;
            }
          } finally {
            try {
              source.close();
            } catch {
              /* already closed */
            }
          }
        }
        zip.end();
        if (zipError) throw zipError;
        post({ type: "ok", reqId: msg.reqId, size: offset });
        break;
      }
      case "finalize": {
        for (const [key, handle] of handles) {
          try {
            handle.flush();
            handle.close();
          } catch {
            /* already closed */
          }
          handles.delete(key);
        }
        post({ type: "ok", reqId: msg.reqId });
        break;
      }
      case "abort": {
        for (const [key, handle] of handles) {
          try {
            handle.close();
          } catch {
            /* already closed */
          }
          handles.delete(key);
        }
        try {
          const root = await navigator.storage.getDirectory();
          await root.removeEntry(rootName, { recursive: kind === "folder" });
        } catch {
          /* entry may not exist */
        }
        post({ type: "ok", reqId: msg.reqId });
        break;
      }
    }
  } catch (err) {
    const reqId = "reqId" in msg ? msg.reqId : null;
    // A write past the browser's actual OPFS quota (the estimate() pre-check is
    // optimistic and can pass while the real write still fails). Flag it so the
    // UI can say "not enough space" instead of a generic save error.
    const quota =
      (err instanceof DOMException && err.name === "QuotaExceededError") ||
      (err instanceof Error && /quota/i.test(err.message));
    post({ type: "error", reqId, error: err instanceof Error ? err.message : String(err), quota });
  }
};
