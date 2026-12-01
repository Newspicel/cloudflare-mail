// @vitest-environment jsdom
import { ATTACHMENT_LIMITS } from "@cfmail/shared/limits";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

const { uploads, toastError, stripGate } = vi.hoisted(() => {
  let open!: () => void;
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { uploads: [] as string[], toastError: vi.fn(), stripGate: { wait, open: () => open() } };
});

vi.mock("sonner", () => ({ toast: { error: toastError } }));
vi.mock("@/lib/api.ts", () => ({
  ApiError: class extends Error {},
  unwrap: (p: unknown) => p,
  rpc: {
    attachments: {
      upload: {
        $post: async (_: unknown, opts: { headers: Record<string, string> }) => {
          const name = decodeURIComponent(opts.headers["x-filename"] ?? "");
          uploads.push(name);
          return { r2Key: name, contentType: "image/png", sizeBytes: half };
        },
      },
    },
  },
}));
// The second image's metadata strip outlasts the first image's upload.
vi.mock("@/lib/strip-image-metadata.ts", () => ({
  canStripMetadata: () => true,
  stripImageMetadata: async (f: File) => {
    if (f.name === "b.png") await stripGate.wait;
    return f;
  },
}));

const { useAttachments } = await import("./use-attachments.ts");

const half = Math.floor(ATTACHMENT_LIMITS.maxTotalBytes / 2) + 1;
const image = (name: string) =>
  ({ name, type: "image/png", size: half, arrayBuffer: async () => new ArrayBuffer(0) }) as File;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const latest: { hook?: ReturnType<typeof useAttachments> } = {};
function Harness() {
  const h = useAttachments({ initial: [], embedInlineHtml: () => {}, liveCids: () => new Set() });
  useLayoutEffect(() => {
    latest.hook = h;
  });
  return null;
}
const hook = () => latest.hook as ReturnType<typeof useAttachments>;

describe("useAttachments", () => {
  it("keeps a finished upload counted until it is listed, so one batch can't overshoot the total", async () => {
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Harness />));
    await act(async () => hook().handleIncomingFiles([image("a.png"), image("b.png")]));
    await act(async () => {
      hook().setPlacement("attachment");
    });
    await act(async () => {
      const done = hook().commitPendingImages();
      await vi.waitFor(() => expect(uploads).toEqual(["a.png"]));
      stripGate.open();
      await done;
    });
    expect(uploads).toEqual(["a.png"]);
    expect(toastError).toHaveBeenCalledWith(expect.stringMatching(/^b\.png wasn't attached/));
    expect(hook().attachments.map((a) => a.r2Key)).toEqual(["a.png"]);
    act(() => root.unmount());
  });
});
