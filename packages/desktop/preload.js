// Exposes a small, safe native API to the web app's renderer. The web detects
// window.owlsend to unlock native folder handling; everything else is unchanged.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("owlsend", {
  isDesktop: true,
  pickSaveDir: () => ipcRenderer.invoke("pick-save-dir"),
  writeFolderFile: (arg) => ipcRenderer.invoke("write-folder-file", arg),
  // Auto-save (desktop-local config)
  deviceName: () => ipcRenderer.invoke("device-name"),
  autoSaveGet: () => ipcRenderer.invoke("autosave:get"),
  autoSaveSet: (patch) => ipcRenderer.invoke("autosave:set", patch),
  autoSavePickDir: () => ipcRenderer.invoke("autosave:pick-dir"),
  autoSaveFile: (arg) => ipcRenderer.invoke("autosave:save-file", arg),
  autoSaveFolder: (arg) => ipcRenderer.invoke("autosave:save-folder", arg),
  showInFolder: (fullPath) => ipcRenderer.invoke("autosave:show-in-folder", fullPath),
  // Streaming writers (bounded memory): chunks are <= 1 MiB and land in temp
  // files/dirs that are renamed into place only after the full size checks out.
  autoSaveStreamBegin: (arg) => ipcRenderer.invoke("autosave:stream-begin", arg),
  autoSaveStreamWrite: (arg) => ipcRenderer.invoke("autosave:stream-write", arg),
  autoSaveStreamEnd: (arg) => ipcRenderer.invoke("autosave:stream-end", arg),
  autoSaveStreamAbort: (arg) => ipcRenderer.invoke("autosave:stream-abort", arg),
  autoSaveFolderStreamBegin: (arg) => ipcRenderer.invoke("autosave:folder-stream-begin", arg),
  autoSaveFolderStreamWrite: (arg) => ipcRenderer.invoke("autosave:folder-stream-write", arg),
  autoSaveFolderStreamFileEnd: (arg) => ipcRenderer.invoke("autosave:folder-stream-file-end", arg),
  autoSaveFolderStreamDir: (arg) => ipcRenderer.invoke("autosave:folder-stream-dir", arg),
  autoSaveFolderStreamEnd: (arg) => ipcRenderer.invoke("autosave:folder-stream-end", arg),
  autoSaveFolderStreamAbort: (arg) => ipcRenderer.invoke("autosave:folder-stream-abort", arg),
  writeFolderFileStreamBegin: (arg) => ipcRenderer.invoke("write-folder-file-stream-begin", arg),
  writeFolderFileStreamChunk: (arg) => ipcRenderer.invoke("write-folder-file-stream-chunk", arg),
  writeFolderFileStreamEnd: (arg) => ipcRenderer.invoke("write-folder-file-stream-end", arg),
  writeFolderFileStreamAbort: (arg) => ipcRenderer.invoke("write-folder-file-stream-abort", arg),
  writeFolderDir: (arg) => ipcRenderer.invoke("write-folder-dir", arg),
  // Server selection. `set` only takes effect from the local setup page; the
  // main process rejects it from a remote origin.
  server: {
    get: () => ipcRenderer.invoke("server:get"),
    test: (url) => ipcRenderer.invoke("server:test", url),
    set: (url) => ipcRenderer.invoke("server:set", url),
  },
});
