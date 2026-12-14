import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImportError } from "../core/import";
import type { ImportPreview } from "../core/types";

const imports = vi.hoisted(() => ({
  importDroppedFiles: vi.fn(),
  importPickerFiles: vi.fn(),
  importUrl: vi.fn(),
  importZip: vi.fn(),
}));

vi.mock("./importFiles", () => imports);

import { ImportScreen } from "./ImportScreen";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("model URL import", () => {
  it("submits the entered URL through the model importer", async () => {
    const preview = { record: { id: "downloaded" } } as ImportPreview;
    imports.importUrl.mockResolvedValue(preview);
    const onImported = vi.fn();
    render(
      <ImportScreen
        models={[]}
        onImported={onImported}
        onSelect={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("Download a model ZIP from a URL"), {
      target: { value: "https://example.com/model.zip" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Download ZIP" }));

    await waitFor(() => expect(onImported).toHaveBeenCalledWith(preview));
    expect(imports.importUrl).toHaveBeenCalledWith(
      "https://example.com/model.zip",
      expect.any(AbortSignal),
      undefined,
      expect.any(Function),
    );
  });

  it("shows import and storage stages while an import is active", async () => {
    const preview = { record: { id: "staged" } } as ImportPreview;
    let reportStage: ((stage: string) => void) | undefined;
    let finishImport: ((value: ImportPreview) => void) | undefined;
    imports.importUrl.mockImplementation(
      (
        _url: string,
        _signal: AbortSignal,
        _timeout: number | undefined,
        onProgress: (stage: string) => void,
      ) => {
        reportStage = onProgress;
        return new Promise<ImportPreview>((resolve) => {
          finishImport = resolve;
        });
      },
    );
    let finishSave: (() => void) | undefined;
    const onImported = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishSave = resolve;
        }),
    );
    render(
      <ImportScreen
        models={[]}
        onImported={onImported}
        onSelect={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("Download a model ZIP from a URL"), {
      target: { value: "https://example.com/model.zip" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Download ZIP" }));
    await waitFor(() => expect(reportStage).toBeTypeOf("function"));

    act(() => reportStage?.("Downloading model ZIP… 42%"));
    expect(
      screen.getByRole("heading", { name: "Downloading model ZIP… 42%" }),
    ).toBeInTheDocument();

    await act(async () => {
      finishImport?.(preview);
    });
    expect(
      await screen.findByRole("heading", { name: "Saving model in browser storage…" }),
    ).toBeInTheDocument();
    expect(onImported).toHaveBeenCalledWith(preview);

    await act(async () => {
      finishSave?.();
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Download ZIP" })).toBeEnabled(),
    );
  });

  it("cancels a stalled import without reporting an error", async () => {
    imports.importUrl.mockImplementation(
      (_url: string, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () =>
            reject(new DOMException("Cancelled", "AbortError")),
          );
        }),
    );
    const onImported = vi.fn();
    render(
      <ImportScreen
        models={[]}
        onImported={onImported}
        onSelect={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("Download a model ZIP from a URL"), {
      target: { value: "https://example.com/slow.zip" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Download ZIP" }));
    expect(await screen.findByRole("button", { name: "Cancel" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Download ZIP" })).toBeEnabled(),
    );
    expect(onImported).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("offers the direct link when the browser blocks a URL download", async () => {
    imports.importUrl.mockRejectedValue(
      new ImportError(
        "Could not connect to example.com.",
        [],
        "https://example.com/models/calculator.zip",
      ),
    );
    render(
      <ImportScreen
        models={[]}
        onImported={vi.fn()}
        onSelect={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("Download a model ZIP from a URL"), {
      target: { value: "https://example.com/models/calculator.zip" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Download ZIP" }));

    const link = await screen.findByRole("link", { name: "Open direct ZIP link" });
    expect(link).toHaveAttribute("href", "https://example.com/models/calculator.zip");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });
});
