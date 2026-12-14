import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
    expect(imports.importUrl).toHaveBeenCalledWith("https://example.com/model.zip");
  });
});
