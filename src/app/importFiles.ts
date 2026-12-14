import { readModelArchive } from "../core/archive";
import {
  MAX_ARCHIVE_BYTES,
  ImportError,
  prepareModelImport,
  sanitizeModelFiles,
} from "../core/import";
import type { ImportPreview, ModelFile } from "../core/types";

const MAX_SELECTED_FILES = 4096;
const MAX_SELECTED_BYTES = 160 * 1024 * 1024;

async function readBrowserFile(file: File, path: string): Promise<ModelFile> {
  return {
    path,
    bytes: new Uint8Array(await file.arrayBuffer()),
    type: file.type,
  };
}

export async function importPickerFiles(files: File[]): Promise<ImportPreview> {
  if (!files.length) throw new ImportError("No files were selected.", []);
  if (files.length > MAX_SELECTED_FILES) {
    throw new ImportError("Too many files were selected.", []);
  }
  const total = files.reduce((sum, file) => sum + file.size, 0);
  if (total > MAX_SELECTED_BYTES) {
    throw new ImportError("The selected files are too large.", []);
  }

  const entries = files.map((file) => ({
    file,
    path: (file.webkitRelativePath || file.name).replaceAll("\\", "/"),
  }));
  if (
    !files.some((file) =>
      /(^|\/)config\.(json|bin)$/i.test(file.webkitRelativePath || file.name),
    )
  ) {
    throw new ImportError(
      "No config.json or config.bin was found. Choose the model folder or a model ZIP.",
      [],
    );
  }
  const sanitized = sanitizeModelFiles(
    entries.map(({ file, path }) => ({
      path,
      bytes: new Uint8Array(),
      type: file.type,
    })),
  );
  if (sanitized.issues.length) {
    throw new ImportError(sanitized.issues[0].message, sanitized.issues);
  }

  const modelFiles: ModelFile[] = [];
  for (const { file, path } of entries) {
    modelFiles.push(await readBrowserFile(file, path));
  }
  return prepareModelImport({ files: modelFiles, sourceName: entries[0]?.file.name });
}

export async function importZip(file: File): Promise<ImportPreview> {
  const source = await readModelArchive(file, file.name);
  return prepareModelImport(source);
}

export async function importUrl(value: string, signal?: AbortSignal): Promise<ImportPreview> {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ImportError("Enter a valid HTTP or HTTPS URL.", []);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ImportError("Only HTTP and HTTPS URLs are supported.", []);
  }

  let response: Response;
  try {
    response = await fetch(url, { signal, redirect: "follow", credentials: "omit" });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ImportError(
      "Could not download the model ZIP. Check the URL, network connection, and whether the server allows cross-origin downloads.",
      [],
    );
  }
  if (!response.ok) {
    throw new ImportError(`Could not download the model ZIP (HTTP ${response.status}).`, []);
  }
  const declaredSize = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredSize) && declaredSize > MAX_ARCHIVE_BYTES) {
    throw new ImportError(
      `The downloaded archive is ${declaredSize} bytes; the limit is ${MAX_ARCHIVE_BYTES} bytes.`,
      [],
    );
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > MAX_ARCHIVE_BYTES) {
    throw new ImportError(
      `The downloaded archive is ${buffer.byteLength} bytes; the limit is ${MAX_ARCHIVE_BYTES} bytes.`,
      [],
    );
  }
  const archive = {
    size: buffer.byteLength,
    arrayBuffer: async () => buffer,
  } as Blob;
  let sourceName = url.pathname.split("/").filter(Boolean).pop() || "model.zip";
  try {
    sourceName = decodeURIComponent(sourceName);
  } catch {
    // Keep the encoded path segment as the display name.
  }
  return prepareModelImport(await readModelArchive(archive, sourceName));
}

export async function importDroppedFiles(files: File[]): Promise<ImportPreview> {
  if (files.length === 1 && /\.zip$/i.test(files[0].name)) {
    return importZip(files[0]);
  }
  const withRelativePaths = files.map((file) => {
    if (!file.webkitRelativePath) {
      Object.defineProperty(file, "webkitRelativePath", {
        configurable: true,
        value: file.name,
      });
    }
    return file;
  });
  return importPickerFiles(withRelativePaths);
}

export function ignoreAbort(error: unknown): ImportPreview | null {
  if (error instanceof DOMException && error.name === "AbortError") return null;
  throw error;
}
