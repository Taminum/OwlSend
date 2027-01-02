// Compatibility facade for the streaming transfer core (see src/transfer/*).
// UI code imports its types and save helpers from here.
export type {
  FolderEntry,
  FolderProgress,
  FolderReceipt,
  FolderStart,
  IncomingFile,
  IncomingFolder,
  ProtocolMode,
  ReceiveAborted,
  ReceiveProgress,
  SendProgress,
  SendReceipt,
  SendStart,
} from "./transfer/types";
export type {
  AutoSaveConfig,
  AutoSaveMode,
  AutoSaveNote,
  AutoSavePatch,
  ConflictPolicy,
  OwlSendNative,
} from "./transfer/native";
export { safeRelativeParts, sanitizeFileName } from "@owlsend/shared";
export {
  canSaveFolder,
  canPickSaveFile,
  saveFolderToDisk,
  downloadFolderAsZip,
  downloadBlob,
  saveFileToDisk,
  incomingFileDownload,
} from "./transfer/save";
export { receiveSinkInfo } from "./transfer/sinks";
