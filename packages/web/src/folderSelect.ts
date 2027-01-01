import type { FolderEntry } from "./fileTransfer";

export interface FolderSelection {
  folderName: string;
  entries: FolderEntry[];
  // Directory paths (including empty directories) when the source can report
  // them (drag-and-drop via webkitGetAsEntry). <input webkitdirectory> only
  // exposes files, so empty directories cannot be detected there.
  dirs: string[];
}

// From a <input webkitdirectory> selection: each File carries webkitRelativePath
// like "photos/2024/beach.jpg".
export function selectionFromInputFiles(files: FileList | File[]): FolderSelection {
  const arr = Array.from(files);
  const entries: FolderEntry[] = arr.map((f) => ({
    relativePath: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
    file: f,
  }));
  const folderName = entries[0]?.relativePath.split("/")[0] || "folder";
  return { folderName, entries, dirs: [] };
}

// From a drop: a plain `drop` event flattens folders, so we must walk the
// webkitGetAsEntry() tree recursively. Returns null if no directory was dropped
// (so the caller can treat it as a flat file drop).
export async function selectionFromDrop(dataTransfer: DataTransfer): Promise<FolderSelection | null> {
  const rootEntries = Array.from(dataTransfer.items)
    .map((item) => (item.webkitGetAsEntry ? item.webkitGetAsEntry() : null))
    .filter((e): e is FileSystemEntry => e !== null);

  if (!rootEntries.some((e) => e.isDirectory)) return null;

  const entries: FolderEntry[] = [];
  const dirs: string[] = [];
  let folderName = "folder";
  for (const entry of rootEntries) {
    if (entry.isDirectory) {
      folderName = entry.name;
      await walkDirectory(entry as FileSystemDirectoryEntry, entry.name, entries, dirs);
    } else if (entry.isFile) {
      const file = await fileFromEntry(entry as FileSystemFileEntry);
      entries.push({ relativePath: file.name, file });
    }
  }
  return { folderName, entries, dirs };
}

async function walkDirectory(
  dir: FileSystemDirectoryEntry,
  prefix: string,
  out: FolderEntry[],
  dirs: string[],
): Promise<void> {
  dirs.push(prefix);
  const children = await readAllEntries(dir.createReader());
  for (const child of children) {
    const childPath = `${prefix}/${child.name}`;
    if (child.isDirectory) {
      await walkDirectory(child as FileSystemDirectoryEntry, childPath, out, dirs);
    } else if (child.isFile) {
      const file = await fileFromEntry(child as FileSystemFileEntry);
      out.push({ relativePath: childPath, file });
    }
  }
}

// readEntries returns at most ~100 entries per call — keep calling until empty.
function readAllEntries(reader: FileSystemDirectoryReader): Promise<FileSystemEntry[]> {
  return new Promise((resolve, reject) => {
    const all: FileSystemEntry[] = [];
    const readBatch = () => {
      reader.readEntries((batch) => {
        if (batch.length === 0) resolve(all);
        else {
          all.push(...batch);
          readBatch();
        }
      }, reject);
    };
    readBatch();
  });
}

function fileFromEntry(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

if (typeof window !== "undefined" && import.meta.env.VITE_TEST_HOOKS === "1") {
  (window as unknown as { __folderSelect?: unknown }).__folderSelect = {
    selectionFromDrop,
    selectionFromInputFiles,
  };
}
