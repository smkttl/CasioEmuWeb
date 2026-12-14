import { readModelArchive } from "../core/archive";
import { abortable, abortError, throwIfAborted } from "../core/abort";
import {
  MAX_ARCHIVE_BYTES,
  ImportError,
  prepareModelImport,
  sanitizeModelFiles,
} from "../core/import";
import type { ImportPreview, ModelFile } from "../core/types";

const MAX_SELECTED_FILES = 4096;
const MAX_SELECTED_BYTES = 160 * 1024 * 1024;

const URL_DOWNLOAD_TIMEOUT_MS = 120_000;

export type ImportProgress = (stage: string) => void;

function formatBytes(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function downloadStage(received: number, total?: number) {
  if (total && total > 0) {
    return `Downloading model ZIP… ${Math.min(100, Math.floor((received / total) * 100))}%`;
  }
  return received > 0
    ? `Downloading model ZIP… ${formatBytes(received)}`
    : "Downloading model ZIP…";
}

async function readResponseBuffer(
  response: Response,
  declaredSize: number | undefined,
  signal: AbortSignal,
  onProgress?: ImportProgress,
): Promise<ArrayBuffer> {
  if (!response.body) {
    const buffer = await abortable(response.arrayBuffer(), signal);
    onProgress?.(downloadStage(buffer.byteLength, declaredSize));
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  const total = declaredSize && declaredSize > 0 ? declaredSize : undefined;
  let received = 0;
  let lastStage = downloadStage(0, total);
  let lastReportAt = 0;
  let completed = false;

  try {
    while (true) {
      const { done, value } = await abortable(reader.read(), signal);
      if (done) {
        completed = true;
        break;
      }
      if (!value.byteLength) continue;
      chunks.push(value);
      received += value.byteLength;
      if (received > MAX_ARCHIVE_BYTES) {
        throw new ImportError(
          `The downloaded archive exceeds ${MAX_ARCHIVE_BYTES} bytes.`,
          [],
        );
      }

      const now = Date.now();
      const nextStage = downloadStage(received, total);
      if (nextStage !== lastStage && now - lastReportAt >= 100) {
        onProgress?.(nextStage);
        lastStage = nextStage;
        lastReportAt = now;
      }
    }
  } finally {
    if (completed) {
      reader.releaseLock();
    } else {
      void reader.cancel().catch(() => undefined);
    }
  }

  const buffer = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  onProgress?.(downloadStage(received, total));
  return buffer.buffer;
}

async function readBrowserFile(
  file: File,
  path: string,
  signal?: AbortSignal,
): Promise<ModelFile> {
  return {
    path,
    bytes: new Uint8Array(await abortable(file.arrayBuffer(), signal)),
    type: file.type,
  };
}

export async function importPickerFiles(
  files: File[],
  signal?: AbortSignal,
  onProgress?: ImportProgress,
): Promise<ImportPreview> {
  throwIfAborted(signal);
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
  for (const [index, { file, path }] of entries.entries()) {
    onProgress?.(`Reading ${path} (${index + 1}/${entries.length})…`);
    modelFiles.push(await readBrowserFile(file, path, signal));
  }
  onProgress?.("Validating model configuration…");
  return prepareModelImport({ files: modelFiles, sourceName: entries[0]?.file.name });
}

export async function importZip(
  file: File,
  signal?: AbortSignal,
  onProgress?: ImportProgress,
): Promise<ImportPreview> {
  const source = await readModelArchive(file, file.name, signal, onProgress);
  onProgress?.("Validating model configuration…");
  return prepareModelImport(source);
}

export async function importUrl(
  value: string,
  signal?: AbortSignal,
  timeoutMs = URL_DOWNLOAD_TIMEOUT_MS,
  onProgress?: ImportProgress,
): Promise<ImportPreview> {
  throwIfAborted(signal);
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ImportError("Enter a valid HTTP or HTTPS URL.", []);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ImportError("Only HTTP and HTTPS URLs are supported.", []);
  }

  const controller = new AbortController();
  let timedOut = false;
  const timeout = timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs)
    : undefined;
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) controller.abort();

  let buffer: ArrayBuffer;
  try {
    onProgress?.(`Connecting to ${url.host}…`);
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      credentials: "omit",
    });
    if (!response.ok) {
      throw new ImportError(`Could not download the model ZIP (HTTP ${response.status}).`, []);
    }
    const contentLength = response.headers.get("content-length");
    const declaredSize = contentLength === null ? undefined : Number(contentLength);
    if (declaredSize !== undefined && Number.isFinite(declaredSize) && declaredSize > MAX_ARCHIVE_BYTES) {
      throw new ImportError(
        `The downloaded archive is ${declaredSize} bytes; the limit is ${MAX_ARCHIVE_BYTES} bytes.`,
        [],
      );
    }
    onProgress?.(downloadStage(0, declaredSize));
    buffer = await readResponseBuffer(
      response,
      declaredSize,
      controller.signal,
      onProgress,
    );
  } catch (error) {
    if (error instanceof ImportError) throw error;
    if (timedOut) {
      throw new ImportError("The model download timed out. Check the URL and try again.", []);
    }
    if (signal?.aborted) throw abortError();
    throw new ImportError(
      "Could not download the model ZIP. Check the URL, network connection, and whether the server allows cross-origin downloads.",
      [],
    );
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    signal?.removeEventListener("abort", onAbort);
  }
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
  const source = await readModelArchive(archive, sourceName, signal, onProgress);
  onProgress?.("Validating model configuration…");
  const preview = await prepareModelImport(source);
  throwIfAborted(signal);
  return preview;
}

export async function importDroppedFiles(
  files: File[],
  signal?: AbortSignal,
  onProgress?: ImportProgress,
): Promise<ImportPreview> {
  if (files.length === 1 && /\.zip$/i.test(files[0].name)) {
    return importZip(files[0], signal, onProgress);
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
  return importPickerFiles(withRelativePaths, signal, onProgress);
}

export function ignoreAbort(error: unknown): ImportPreview | null {
  if (error instanceof DOMException && error.name === "AbortError") return null;
  throw error;
}
