// Typed surface of the Electron preload bridge (window.owlsend). Streaming
// methods are optional so an older shell degrades explicitly instead of being
// handed whole-file byte arrays (which would defeat bounded memory).

export interface AutoSaveConfig {
  enabled: boolean;
  dir: string;
}

export interface StreamBeginResult {
  handle: string;
  path?: string;
  name?: string;
  size?: number;
}

export interface StreamEndResult {
  saved: boolean;
  path?: string;
}

// Tauri/desktop native save dialog + streaming write (manual single-file save).
export interface NativeStreamSave {
  begin: (name: string) => Promise<StreamBeginResult | null>;
  write: (handle: string, bytes: Uint8Array) => Promise<number | void>;
  finish: (handle: string) => Promise<StreamEndResult & { name?: string; size?: number }>;
  abort: (handle: string) => Promise<void>;
}

export interface OwlSendNative {
  isDesktop: boolean;
  __tauriSpike?: boolean;
  streamSave?: NativeStreamSave;
  pickFiles?: () => Promise<File[] | null>;
  pickFolder?: () => Promise<{ folderName: string; entries: { relativePath: string; file: File }[]; dirs?: string[] } | null>;
  notify?: (title: string, body: string) => Promise<void>;
  pickSaveDir: () => Promise<string | null>;
  // Legacy whole-bytes writers (kept for an older shell / small files).
  writeFolderFile: (arg: { relativePath: string; bytes: Uint8Array }) => Promise<boolean>;
  deviceName?: () => Promise<{ name: string; platform: string }>;
  autoSaveGet?: () => Promise<AutoSaveConfig>;
  autoSaveSet?: (patch: { enabled?: boolean }) => Promise<AutoSaveConfig>;
  autoSavePickDir?: () => Promise<AutoSaveConfig>;
  autoSaveFile?: (arg: { name: string; bytes: Uint8Array }) => Promise<{ saved: boolean; path?: string }>;
  autoSaveFolder?: (arg: {
    folderName: string;
    files: { relativePath: string; bytes: Uint8Array }[];
  }) => Promise<{ saved: boolean; path?: string }>;
  showInFolder?: (fullPath: string) => Promise<boolean>;

  // Streaming auto-save (contact flow): main chooses the directory, the
  // renderer streams chunks over IPC with bounded buffers.
  autoSaveStreamBegin?: (arg: { name: string; size: number }) => Promise<StreamBeginResult>;
  autoSaveStreamWrite?: (arg: { handle: string; chunk: ArrayBuffer }) => Promise<void>;
  autoSaveStreamEnd?: (arg: { handle: string }) => Promise<StreamEndResult>;
  autoSaveStreamAbort?: (arg: { handle: string }) => Promise<void>;

  autoSaveFolderStreamBegin?: (arg: { folderName: string; totalBytes: number }) => Promise<StreamBeginResult>;
  autoSaveFolderStreamWrite?: (arg: { handle: string; relativePath: string; chunk: ArrayBuffer }) => Promise<void>;
  autoSaveFolderStreamFileEnd?: (arg: { handle: string; relativePath: string; size: number }) => Promise<void>;
  autoSaveFolderStreamDir?: (arg: { handle: string; relativePath: string }) => Promise<void>;
  autoSaveFolderStreamEnd?: (arg: { handle: string }) => Promise<StreamEndResult>;
  autoSaveFolderStreamAbort?: (arg: { handle: string }) => Promise<void>;

  // Streaming manual folder save (after pickSaveDir): relative paths only,
  // main validates and resolves them under the picked root.
  writeFolderFileStreamBegin?: (arg: { relativePath: string; size: number }) => Promise<StreamBeginResult>;
  writeFolderFileStreamChunk?: (arg: { handle: string; chunk: ArrayBuffer }) => Promise<void>;
  writeFolderFileStreamEnd?: (arg: { handle: string }) => Promise<void>;
  writeFolderFileStreamAbort?: (arg: { handle: string }) => Promise<void>;
  writeFolderDir?: (arg: { relativePath: string }) => Promise<void>;
}

declare global {
  interface Window {
    owlsend?: OwlSendNative;
  }
}

export function getNative(): OwlSendNative | undefined {
  return typeof window !== "undefined" ? window.owlsend : undefined;
}

export function isDesktop(): boolean {
  return Boolean(getNative()?.isDesktop);
}

export function nativeStreamingAvailable(native: OwlSendNative | undefined = getNative()): boolean {
  return Boolean(
    native?.isDesktop &&
      native.autoSaveStreamBegin &&
      native.autoSaveStreamWrite &&
      native.autoSaveStreamEnd &&
      native.autoSaveStreamAbort &&
      native.autoSaveFolderStreamBegin &&
      native.autoSaveFolderStreamWrite &&
      native.autoSaveFolderStreamFileEnd &&
      native.autoSaveFolderStreamDir &&
      native.autoSaveFolderStreamEnd &&
      native.autoSaveFolderStreamAbort &&
      native.writeFolderFileStreamBegin &&
      native.writeFolderFileStreamChunk &&
      native.writeFolderFileStreamEnd &&
      native.writeFolderFileStreamAbort &&
      native.writeFolderDir,
  );
}
