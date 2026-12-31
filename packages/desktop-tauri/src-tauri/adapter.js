(function () {
  // Main-frame only (initialization_script, not ..._for_all_frames). The bridge
  // is exposed only to the bundled app origin, never to remote content.
  if (!/^(https?:\/\/tauri\.localhost|tauri:\/\/localhost)$/.test(window.location.origin)) return;

  function invoke(cmd, args, options) {
    return window.__TAURI_INTERNALS__.invoke(cmd, args, options);
  }

  // --- Native file reads (sender side) -------------------------------------
  // Read in bounded 4 MiB blocks over IPC, cached with a small global LRU so
  // the existing 64 KiB WebRTC chunk loop does not pay one IPC round trip per
  // chunk. Memory stays bounded regardless of file size.
  const READ_BLOCK = 4 * 1024 * 1024;
  const readCache = new Map();
  async function readBlock(handle, index, fileSize) {
    const key = `${handle}:${index}`;
    let block = readCache.get(key);
    if (block) {
      readCache.delete(key);
      readCache.set(key, block);
      return block;
    }
    const offset = index * READ_BLOCK;
    const length = Math.min(READ_BLOCK, fileSize - offset);
    const raw = await invoke("read_chunk", { handle, offset, length });
    block = raw instanceof ArrayBuffer ? raw : new Uint8Array(raw).buffer;
    readCache.set(key, block);
    while (readCache.size > 3) readCache.delete(readCache.keys().next().value);
    return block;
  }

  function makeNativeFile(meta) {
    return {
      name: meta.name || "file",
      size: meta.size || 0,
      type: meta.type || "application/octet-stream",
      lastModified: Date.now(),
      webkitRelativePath: meta.relativePath || "",
      slice(start, end) {
        const from = Math.max(0, Number(start) || 0);
        const to = end === undefined ? this.size : Math.min(this.size, Number(end) || 0);
        return {
          size: Math.max(0, to - from),
          async arrayBuffer() {
            if (to <= from) return new ArrayBuffer(0);
            const out = new Uint8Array(to - from);
            let pos = 0;
            while (pos < out.length) {
              const abs = from + pos;
              const index = Math.floor(abs / READ_BLOCK);
              const block = await readBlock(meta.handle, index, meta.size);
              const off = abs % READ_BLOCK;
              const take = Math.min(out.length - pos, READ_BLOCK - off, block.byteLength - off);
              if (take <= 0) break;
              out.set(new Uint8Array(block, off, take), pos);
              pos += take;
            }
            return out.buffer;
          },
          async text() {
            return new TextDecoder().decode(await this.arrayBuffer());
          },
        };
      },
      async arrayBuffer() {
        return this.slice(0, this.size).arrayBuffer();
      },
    };
  }

  // --- Streaming writes (receiver side) ------------------------------------
  // Tauri's custom-protocol IPC reads request bodies in 1 KiB chunks on
  // Windows (wry), capping upload throughput around 27 MiB/s. Chunks go over a
  // token-authenticated loopback WebSocket to Rust instead; an ack every 1 MiB
  // keeps the in-flight window bounded (16 MiB) and applies backpressure.
  let bridgePromise = null;
  function bridgeInfo() {
    if (!bridgePromise) bridgePromise = invoke("bridge_info");
    return bridgePromise;
  }
  const streams = new Map();
  const WINDOW_BYTES = 16 * 1024 * 1024;

  function resolveWaiters(st) {
    if (st.sent - st.acked < WINDOW_BYTES || st.closed) {
      const waiters = st.waiters;
      st.waiters = [];
      waiters.forEach((resolve) => resolve());
    }
  }

  async function openStream(handle) {
    const info = await bridgeInfo();
    const url = `ws://127.0.0.1:${info.port}/stream?token=${encodeURIComponent(info.token)}&handle=${handle}`;
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("stream bridge failed")), { once: true });
      ws.addEventListener("close", () => reject(new Error("stream bridge failed")), { once: true });
    });
    const st = { ws, handle, sent: 0, acked: 0, waiters: [], closed: false, fallback: false };
    ws.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        const msg = JSON.parse(ev.data);
        if (typeof msg.written === "number") {
          st.acked = msg.written;
          resolveWaiters(st);
        }
      } catch {
        /* control text (done) */
      }
    });
    ws.addEventListener("close", () => {
      st.closed = true;
      resolveWaiters(st);
    });
    streams.set(handle, st);
    return st;
  }

  function waitWindow(st) {
    if (st.closed) return Promise.reject(new Error("stream bridge closed"));
    if (st.sent - st.acked < WINDOW_BYTES) return Promise.resolve();
    return new Promise((resolve, reject) => {
      st.waiters.push(() => {
        if (st.closed) reject(new Error("stream bridge closed"));
        else resolve();
      });
    });
  }

  async function streamWrite(handle, bytes) {
    const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let st = streams.get(handle);
    if (!st) {
      try {
        st = await openStream(handle);
      } catch {
        // Fallback to the raw IPC command (slow, but keeps the transfer alive).
        return invoke("stream_write", buf, { headers: { "x-owlsend-handle": String(handle) } });
      }
    }
    if (st.ws.readyState !== WebSocket.OPEN) throw new Error("stream bridge closed");
    st.ws.send(buf);
    st.sent += buf.length;
    if (st.sent - st.acked >= WINDOW_BYTES) await waitWindow(st);
    return st.sent;
  }

  async function streamFinish(handle) {
    const st = streams.get(handle);
    if (st) {
      streams.delete(handle);
      if (st.ws.readyState === WebSocket.OPEN) {
        st.ws.send("finish");
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 10000);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          st.ws.addEventListener("message", (ev) => {
            if (ev.data === "done") done();
          });
          st.ws.addEventListener("close", done, { once: true });
        });
      }
      try { st.ws.close(); } catch {}
    }
    return invoke("stream_finish", { handle });
  }

  async function streamAbort(handle) {
    const st = streams.get(handle);
    if (st) {
      streams.delete(handle);
      try { st.ws.close(); } catch {}
    }
    await invoke("stream_abort", { handle }).catch(() => {});
  }

  window.owlsend = {
    isDesktop: true,
    __tauriSpike: true,
    streamSave: {
      begin: (name) => invoke("pick_save_file", { suggestedName: name || "download.bin" }),
      write: streamWrite,
      finish: streamFinish,
      abort: streamAbort,
    },
    pickFiles: async () => {
      const files = await invoke("pick_files");
      if (!files || !files.length) return null;
      return files.map((f) => makeNativeFile(f));
    },
    pickFolder: async () => {
      const sel = await invoke("pick_folder");
      if (!sel || !sel.entries || !sel.entries.length) return null;
      return {
        folderName: sel.folderName,
        entries: sel.entries.map((e) => ({
          relativePath: e.relativePath,
          file: makeNativeFile({ ...e, name: e.name, type: e.type }),
        })),
      };
    },
    pickSaveDir: () => invoke("pick_save_dir"),
    writeFolderFile: async ({ destRoot, relativePath, bytes }) => {
      await invoke("write_folder_file", {
        root: destRoot,
        relativePath,
        bytes: Array.from(bytes),
      });
      return true;
    },
    showInFolder: (token) => invoke("reveal_path", { token }),
    deviceName: () => invoke("device_name"),
    autoSaveGet: () => invoke("auto_save_get"),
    autoSaveSet: (patch) => invoke("auto_save_set", { patch: { enabled: Boolean(patch && patch.enabled) } }),
    autoSavePickDir: () => invoke("auto_save_pick_dir"),
    autoSaveFile: (arg) =>
      invoke("auto_save_save_file", {
        arg: {
          name: String(arg.name || "file"),
          bytes: Array.from(arg.bytes),
          fromContact: Boolean(arg.fromContact),
        },
      }),
    autoSaveFolder: (arg) =>
      invoke("auto_save_save_folder", {
        arg: {
          folderName: String(arg.folderName || "folder"),
          files: (arg.files || []).map((f) => ({
            relativePath: String(f.relativePath),
            bytes: Array.from(f.bytes),
          })),
          fromContact: Boolean(arg.fromContact),
        },
      }),
    notify: (title, body) => invoke("notify", { title: String(title), body: String(body) }),
    openExternal: (url) => invoke("open_external", { url: String(url) }),
  };
})();
