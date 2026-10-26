import { chmod, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { HistoryPayload, HistoryThumbnail } from "../../src/shared/history-repository";

export interface DragImage {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
}
export interface ImageDragService {
  initialize(): Promise<void>;
  startImageDrag(id: string): Promise<void>;
  stop(): Promise<void>;
}
export interface ImageDragOptions<Image extends DragImage> {
  /** Fixed app-owned directory below userData, never a renderer-provided path. */
  root: string;
  platform: NodeJS.Platform;
  repository: {
    getPayload(id: string): Promise<HistoryPayload | null>;
    getThumbnail(id: string): Promise<HistoryThumbnail | null>;
  };
  fromBuffer(bytes: Buffer): Image;
  fromDataUrl(dataUrl: string): Image;
  /** Windows/Linux Electron native call blocks until its native drag loop ends. */
  startDrag(item: { file: string; icon: Image }): void;
}
const EXTENSIONS: Record<string, string> = {
  png: "png", jpeg: "jpg", jpg: "jpg", webp: "webp", gif: "gif", bmp: "bmp",
  "x-icon": "ico", "vnd.microsoft.icon": "ico",
};

/**
 * Electron 39's Views implementation calls synchronous StartDragAndDrop:
 * https://github.com/electron/electron/blob/v39.8.10/shell/browser/ui/drag_util_views.cc
 * macOS beginDraggingSession is asynchronous and has no exposed completion
 * callback, so it is rejected before reading/decrypting the payload:
 * https://github.com/electron/electron/blob/v39.8.10/shell/browser/ui/drag_util_mac.mm
 * No timer, renderer dragend, blur, or mouse-button polling is a completion signal.
 * Encrypted clips intentionally become plaintext here for the native transfer.
 * Crash leftovers remain private until the next startup sweep; unlinking is not
 * secure erasure and the receiving app owns any copies it makes.
 */
export function createImageDragService<Image extends DragImage>(options: ImageDragOptions<Image>): ImageDragService {
  let stopped = false;
  let ready = false;
  let active: Promise<void> | null = null;
  async function assertPrivateRoot(): Promise<void> {
    const info = await lstat(options.root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (info && (!info.isDirectory() || info.isSymbolicLink()))
      throw new Error("IMAGE_DRAG_DIRECTORY_INVALID");
  }
  async function drag(id: string): Promise<void> {
    const [payload, thumbnail] = await Promise.all([
      options.repository.getPayload(id), options.repository.getThumbnail(id),
    ]);
    if (stopped) throw new Error("IMAGE_DRAG_STOPPED");
    const match = payload?.type === "image" && payload.id === id
      ? /^data:image\/([a-z.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(payload.content)
      : null;
    const extension = match && Object.hasOwn(EXTENSIONS, match[1]!) ? EXTENSIONS[match[1]!] : null;
    if (!match || !extension || !match[2] || match[2].length % 4 !== 0 || !thumbnail || thumbnail.id !== id)
      throw new Error("IMAGE_DRAG_INVALID");
    const bytes = Buffer.from(match[2], "base64");
    const original = options.fromBuffer(bytes);
    const size = original.getSize();
    const icon = options.fromDataUrl(thumbnail.dataUrl);
    if (original.isEmpty() || size.width <= 0 || size.height <= 0 || icon.isEmpty())
      throw new Error("IMAGE_DRAG_INVALID");
    await assertPrivateRoot();
    const directory = await mkdtemp(path.join(options.root, "drag-"));
    try {
      await chmod(directory, 0o700);
      const file = path.join(directory, `immagine.${extension}`);
      await writeFile(file, bytes, { flag: "wx", mode: 0o600 });
      if (stopped) throw new Error("IMAGE_DRAG_STOPPED");
      // This return is native completion on Views platforms, not merely IPC
      // acknowledgment. Quit can re-enter during its nested native event loop;
      // stop waits for active instead of deleting a file still being consumed.
      options.startDrag({ file, icon });
    } finally {
      bytes.fill(0);
      await rm(directory, { recursive: true, force: true });
    }
  }
  return {
    async initialize() {
      await assertPrivateRoot();
      await rm(options.root, { recursive: true, force: true });
      await mkdir(options.root, { recursive: true, mode: 0o700 });
      await chmod(options.root, 0o700);
      ready = true;
    },
    startImageDrag(id) {
      if (stopped || !ready) return Promise.reject(new Error("IMAGE_DRAG_STOPPED"));
      if (options.platform !== "win32" && options.platform !== "linux")
        return Promise.reject(new Error("IMAGE_DRAG_UNSUPPORTED"));
      if (active) return Promise.reject(new Error("IMAGE_DRAG_BUSY"));
      active = drag(id).finally(() => { active = null; });
      return active;
    },
    async stop() {
      stopped = true;
      if (active) await active.catch(() => undefined);
      await assertPrivateRoot();
      await rm(options.root, { recursive: true, force: true });
    },
  };
}
