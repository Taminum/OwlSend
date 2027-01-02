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

  async function drainStream(handle) {
    const st = streams.get(handle);
    if (!st) return;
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

  async function streamFinish(handle) {
    await drainStream(handle);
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

  const folderStreams = new Map();
  function folderSession(handle) {
    const key = String(handle);
    let map = folderStreams.get(key);
    if (!map) {
      map = new Map();
      folderStreams.set(key, map);
    }
    return map;
  }

  function beginResult(res) {
    if (!res) return { declined: true, reason: "unavailable", message: "Auto-save is unavailable." };
    if (res.declined || res.handle === undefined || res.handle === null) {
      return {
        declined: true,
        reason: res.reason,
        message: res.message,
      };
    }
    return {
      handle: String(res.handle),
      path: res.path,
      name: res.name,
      senderName: res.senderName,
      size: res.size,
    };
  }

  function saveResult(res) {
    if (!res) return { saved: false };
    return {
      saved: Boolean(res.saved),
      path: res.path,
      name: res.name,
      senderName: res.senderName,
      renamed: res.renamed,
      reason: res.reason,
      message: res.message,
    };
  }

  const autoSaveStream = {
    begin: async ({ name, size }) => {
      const res = await invoke("auto_save_stream_begin", {
        name: String(name || "file"),
        size: Number(size) || 0,
      });
      return beginResult(res);
    },
    write: async ({ handle, chunk }) => {
      await streamWrite(Number(handle), chunk);
    },
    end: async ({ handle }) => {
      const h = Number(handle);
      await drainStream(h);
      const res = await invoke("auto_save_stream_end", { handle: h });
      return saveResult(res);
    },
    abort: async ({ handle }) => {
      await streamAbort(Number(handle));
    },
  };

  const autoSaveFolderStream = {
    begin: async ({ folderName, totalBytes }) => {
      const res = await invoke("auto_save_folder_stream_begin", {
        folderName: String(folderName || "folder"),
        totalBytes: Number(totalBytes) || 0,
      });
      const out = beginResult(res);
      if (out.declined) return out;
      folderStreams.set(out.handle, new Map());
      return out;
    },
    write: async ({ handle, relativePath, chunk }) => {
      const fh = String(handle);
      const map = folderSession(fh);
      let fileHandle = map.get(relativePath);
      if (fileHandle === undefined) {
        const res = await invoke("auto_save_folder_stream_open_file", {
          handle: Number(fh),
          relativePath: String(relativePath),
        });
        fileHandle = res.handle;
        map.set(relativePath, fileHandle);
      }
      await streamWrite(fileHandle, chunk);
    },
    fileEnd: async ({ handle, relativePath, size }) => {
      const fh = String(handle);
      const map = folderSession(fh);
      const fileHandle = map.get(relativePath);
      if (fileHandle !== undefined) {
        await drainStream(fileHandle);
        map.delete(relativePath);
      }
      await invoke("auto_save_folder_stream_file_end", {
        handle: Number(fh),
        relativePath: String(relativePath),
        size: Number(size) || 0,
      });
    },
    dir: async ({ handle, relativePath }) => {
      await invoke("auto_save_folder_stream_dir", {
        handle: Number(handle),
        relativePath: String(relativePath),
      });
    },
    end: async ({ handle }) => {
      const fh = String(handle);
      const map = folderStreams.get(fh);
      if (map) {
        for (const fileHandle of map.values()) await drainStream(fileHandle).catch(() => {});
        map.clear();
      }
      const res = await invoke("auto_save_folder_stream_end", { handle: Number(fh) });
      folderStreams.delete(fh);
      return saveResult(res);
    },
    abort: async ({ handle }) => {
      const fh = String(handle);
      const map = folderStreams.get(fh);
      if (map) {
        for (const fileHandle of map.values()) {
          const st = streams.get(fileHandle);
          if (st) {
            streams.delete(fileHandle);
            try { st.ws.close(); } catch {}
          }
        }
        map.clear();
      }
      folderStreams.delete(fh);
      await invoke("auto_save_folder_stream_abort", { handle: Number(fh) }).catch(() => {});
    },
  };

  const writeFolderStream = {
    dir: ({ relativePath }) => invoke("write_folder_dir", { relativePath: String(relativePath) }),
    begin: async ({ relativePath, size }) => {
      const res = await invoke("write_folder_file_stream_begin", {
        relativePath: String(relativePath),
        size: Number(size) || 0,
      });
      return beginResult(res);
    },
    chunk: async ({ handle, chunk }) => {
      await streamWrite(Number(handle), chunk);
    },
    end: async ({ handle }) => {
      const h = Number(handle);
      await drainStream(h);
      await invoke("write_folder_file_stream_end", { handle: h });
    },
    abort: async ({ handle }) => {
      await streamAbort(Number(handle));
    },
  };

  window.owlsend = {
    isDesktop: true,
    isTauri: true,
    __tauriSpike: true,
    // Session tokens live in the Windows Credential Manager, keyed by the API
    // server base URL. Never localStorage/sessionStorage; no token is logged.
    credentials: {
      get: (server) => invoke("credentials_get", { server: String(server || "") }),
      set: (server, token) => invoke("credentials_set", { server: String(server || ""), token: String(token || "") }),
      delete: (server) => invoke("credentials_delete", { server: String(server || "") }),
    },
    streamSave: {
      begin: async (name) => {
        const res = await invoke("pick_save_file", { suggestedName: name || "download.bin" });
        return res ? { ...res, handle: String(res.handle) } : null;
      },
      write: (handle, bytes) => streamWrite(Number(handle), bytes),
      finish: async (handle) => {
        const res = await streamFinish(Number(handle));
        return { ...res, saved: true, handle: String(res.handle) };
      },
      abort: (handle) => streamAbort(Number(handle)),
    },
    autoSaveStreamBegin: autoSaveStream.begin,
    autoSaveStreamWrite: autoSaveStream.write,
    autoSaveStreamEnd: autoSaveStream.end,
    autoSaveStreamAbort: autoSaveStream.abort,
    autoSaveFolderStreamBegin: autoSaveFolderStream.begin,
    autoSaveFolderStreamWrite: autoSaveFolderStream.write,
    autoSaveFolderStreamFileEnd: autoSaveFolderStream.fileEnd,
    autoSaveFolderStreamDir: autoSaveFolderStream.dir,
    autoSaveFolderStreamEnd: autoSaveFolderStream.end,
    autoSaveFolderStreamAbort: autoSaveFolderStream.abort,
    writeFolderFileStreamBegin: writeFolderStream.begin,
    writeFolderFileStreamChunk: writeFolderStream.chunk,
    writeFolderFileStreamEnd: writeFolderStream.end,
    writeFolderFileStreamAbort: writeFolderStream.abort,
    writeFolderDir: writeFolderStream.dir,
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
    writeFolderFile: async ({ relativePath, bytes }) => {
      await invoke("write_folder_file", {
        relativePath,
        bytes: Array.from(bytes),
      });
      return true;
    },
    showInFolder: (token) => invoke("reveal_path", { token }),
    deviceName: () => invoke("device_name"),
    autoSaveGet: () => invoke("auto_save_get"),
    autoSaveSet: (patch) => {
      const next = {};
      if (patch && typeof patch.enabled === "boolean") next.enabled = patch.enabled;
      if (patch && patch.mode !== undefined) next.mode = String(patch.mode);
      if (patch && patch.conflictPolicy !== undefined) next.conflictPolicy = String(patch.conflictPolicy);
      if (patch && typeof patch.maxFileMb === "number") next.maxFileMb = patch.maxFileMb;
      if (patch && typeof patch.maxFolderMb === "number") next.maxFolderMb = patch.maxFolderMb;
      if (patch && typeof patch.minFreeMb === "number") next.minFreeMb = patch.minFreeMb;
      if (patch && Array.isArray(patch.trustedContacts)) {
        next.trustedContacts = patch.trustedContacts.map((id) => String(id));
      }
      return invoke("auto_save_set", { patch: next });
    },
    autoSavePickDir: () => invoke("auto_save_pick_dir"),
    autoSaveFile: (arg) =>
      invoke("auto_save_save_file", {
        arg: {
          name: String(arg.name || "file"),
          bytes: Array.from(arg.bytes),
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
        },
      }),
    notify: (title, body) => invoke("notify", { title: String(title), body: String(body) }),
    appConfig: () => invoke("app_config"),
    settingsGet: () => invoke("settings_get"),
    settingsSet: (patch) =>
      invoke("settings_set", {
        patch: {
          closeBehavior: patch && patch.closeBehavior ? String(patch.closeBehavior) : undefined,
          privacyMode: patch && typeof patch.privacyMode === "boolean" ? patch.privacyMode : undefined,
        },
      }),
    serverGet: () => invoke("server_get"),
    serverTest: (url) => invoke("server_test", { url: String(url ?? "") }),
    serverSet: (url) => invoke("server_set", { url: String(url ?? "") }),
    autostartGet: () => invoke("autostart_get"),
    autostartSet: (enabled) => invoke("autostart_set", { enabled: Boolean(enabled) }),
    setTransferStatus: (status) =>
      invoke("tray_set_status", {
        status: {
          active: Number(status && status.active) || 0,
          label: status && status.label ? String(status.label) : null,
        },
      }),
    notifyTransfer: (event) =>
      invoke("notify_transfer", {
        event: {
          kind: String((event && event.kind) || ""),
          direction: event && event.direction ? String(event.direction) : null,
          name: event && event.name ? String(event.name) : null,
          size: event && event.size ? String(event.size) : null,
          count: event && typeof event.count === "number" ? event.count : null,
          reason: event && event.reason ? String(event.reason) : null,
        },
      }),
    openExternal: (url) => invoke("open_external", { url: String(url) }),
  };
})();
