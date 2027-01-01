// Message protocol between the main thread (OpfsSession) and the dedicated
// OPFS worker. Chunk data crosses as a transferable ArrayBuffer so the bytes are
// moved (not copied) to the worker that performs the synchronous disk write.
//
// One worker/session serves either a single received file (kind "file", stored
// as one OPFS root entry) or a whole received folder (kind "folder", stored as
// an OPFS directory with one file per manifest entry id). That keeps 1000-file
// folders to one worker instead of one worker per file.

export interface ZipSourceFile {
  relativePath: string;
  entryKey: string;
  size: number;
}

export type ToOpfsWorker =
  | { type: "init"; rootName: string; kind: "file" | "folder" }
  | { type: "open"; reqId: number; key: string }
  | { type: "write"; reqId: number; key: string; at: number; data: ArrayBuffer }
  | { type: "close"; reqId: number; key: string; expectedSize: number }
  | { type: "zip"; reqId: number; sourceRoot: string; files: ZipSourceFile[]; dirs: string[] }
  | { type: "finalize"; reqId: number }
  | { type: "abort"; reqId: number };

export type FromOpfsWorker =
  | { type: "ready" }
  | { type: "ok"; reqId: number; size?: number }
  | { type: "error"; reqId: number | null; error: string; quota?: boolean };
