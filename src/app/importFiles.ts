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

function browserErrorDetail(error: unknown) {
  if (error instanceof Error) {
    return (error.name && error.name !== "Error"
      ? `${error.name}: ${error.message}`
      : error.message
    ).slice(0, 240);
  }
  return String(error).slice(0, 240);
}

async function readResponseBuffer(
  response: Response,
  declaredSize: number | undefined,
  signal: AbortSignal,
  onProgress?: ImportProgress,
  onBytes?: (received: number) => void,
): Promise<ArrayBuffer> {
  if (!response.body || typeof response.body.getReader !== "function") {
    const buffer = await abortable(response.arrayBuffer(), signal);
    onBytes?.(buffer.byteLength);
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
      onBytes?.(received);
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
  if (
    url.protocol === "http:" &&
    typeof window !== "undefined" &&
    window.location.protocol === "https:"
  ) {
    throw new ImportError(
      "This HTTPS page cannot fetch an insecure HTTP ZIP link. Use an HTTPS link, or open the ZIP link directly and import the downloaded file.",
      [],
      url.href,
    );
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

  let phase: "connect" | "download" = "connect";
  let currentStage = `Connecting to ${url.host}…`;
  let downloadedBytes = 0;
  const reportStage: ImportProgress = (nextStage) => {
    currentStage = nextStage;
    onProgress?.(nextStage);
  };

  let buffer: ArrayBuffer;
  try {
    reportStage(currentStage);
    const response = await fetch(url, {
      signal: controller.signal,
      mode: "cors",
      redirect: "follow",
      credentials: "omit",
    });
    if (!response.ok) {
      const statusText = response.statusText ? ` ${response.statusText}` : "";
      throw new ImportError(
        `Could not download the model ZIP (HTTP ${response.status}${statusText}).`,
        [],
      );
    }
    const contentLength = response.headers.get("content-length");
    const declaredSize = contentLength === null ? undefined : Number(contentLength);
    if (
      declaredSize !== undefined &&
      Number.isFinite(declaredSize) &&
      declaredSize > MAX_ARCHIVE_BYTES
    ) {
      throw new ImportError(
        `The downloaded archive is ${declaredSize} bytes; the limit is ${MAX_ARCHIVE_BYTES} bytes.`,
        [],
      );
    }
    phase = "download";
    reportStage(downloadStage(0, declaredSize));
    buffer = await readResponseBuffer(
      response,
      declaredSize,
      controller.signal,
      reportStage,
      (received) => {
        downloadedBytes = received;
      },
    );
  } catch (error) {
    if (error instanceof ImportError) throw error;
    if (timedOut) {
      throw new ImportError("The model download timed out. Check the URL and try again.", []);
    }
    if (signal?.aborted) throw abortError();
    const detail = browserErrorDetail(error);
    if (phase === "connect") {
      throw new ImportError(
        `Could not connect to ${url.host}. The browser blocked the cross-origin request (CORS, mixed content, ad-blocker, or network/TLS failure). Browser reported: ${detail}. If the host does not allow cross-origin access, open the direct link and import the downloaded ZIP.`,
        [],
        url.href,
      );
    }
    throw new ImportError(
      `The download from ${url.host} was interrupted${downloadedBytes > 0 ? ` after ${formatBytes(downloadedBytes)}` : ""}. Browser reported: ${detail}. Retry, or open the direct link and import the downloaded ZIP.`,
      [],
      url.href,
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
  const source = await readModelArchive(archive, sourceName, signal, reportStage);
  reportStage("Validating model configuration…");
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
