/**
 * Source-app icons for desktop clips, keyed by executable path.
 *
 * Icons never ride on clip items: surfaces ask for them by executable, like
 * thumbnails by clip id. Only executables that history references are ever
 * resolved, so a renderer cannot use the getter to probe arbitrary paths.
 * Icons are bounded rasters held in memory only; the cache is cleared when
 * the profile locks.
 */
import { win32 } from "node:path";

/** Edge of the square raster an icon is reduced to, in pixels. */
export const APP_ICON_PIXELS = 32;

/** Most icons kept; the least recently used one is dropped beyond it. */
export const MAX_CACHED_APP_ICONS = 64;

/** The slice of Electron's `NativeImage` the service needs. */
export interface AppIconImage {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width: number; height: number; quality?: "good" }): AppIconImage;
  toPNG(): Uint8Array;
}

export interface AppIconServiceOptions {
  /** Executables currently referenced by history clips' source apps. */
  referencedExecutables(): Promise<ReadonlySet<string>>;
  /** Platform icon lookup (production: `app.getFileIcon`). */
  getFileIcon(executable: string): Promise<AppIconImage>;
  /** Largest data URL handed out; bigger rasters resolve to `null`. */
  maxDataUrlChars: number;
}
function windowsShellFallbacks(executable: string): string[] {
  const paths: string[] = [];
  if (executable.startsWith("\\\\?\\UNC\\")) {
    paths.push(`\\\\${executable.slice(8)}`);
  } else if (executable.startsWith("\\\\?\\")) {
    paths.push(executable.slice(4));
  }
  const normalized = win32.normalize(executable);
  if (normalized !== executable && !paths.includes(normalized)) paths.push(normalized);
  return paths;
}

/** Retry Windows extended/normalized process paths in the form Shell APIs accept. */
export async function getFileIconWithWindowsPathFallback(
  executable: string,
  getFileIcon: (path: string) => Promise<AppIconImage>,
): Promise<AppIconImage> {
  let emptyImage: AppIconImage | undefined;
  try {
    const image = await getFileIcon(executable);
    if (!image.isEmpty()) return image;
    emptyImage = image;
  } catch {
    // The stored process path can be valid while Shell's path parser rejects its form.
  }
  for (const candidate of windowsShellFallbacks(executable)) {
    try {
      const image = await getFileIcon(candidate);
      if (!image.isEmpty()) return image;
      emptyImage ??= image;
    } catch {
      // Try the next shell-compatible spelling.
    }
  }
  if (emptyImage) return emptyImage;
  throw new Error("APP_ICON_UNAVAILABLE");
}


export interface AppIconService {
  /** PNG data URL of the executable's icon, or `null` when unavailable or not referenced. */
  getIcon(executable: string): Promise<string | null>;
  /** Drops every cached icon (profile lock, runtime stop). */
  clear(): void;
}

export function createAppIconService(options: AppIconServiceOptions): AppIconService {
  const cache = new Map<string, Promise<string | null>>();

  const render = async (executable: string): Promise<string | null> => {
    try {
      let image = await options.getFileIcon(executable);
      if (image.isEmpty()) return null;
      const { width, height } = image.getSize();
      if (width > APP_ICON_PIXELS || height > APP_ICON_PIXELS) {
        image = image.resize({ width: APP_ICON_PIXELS, height: APP_ICON_PIXELS, quality: "good" });
      }
      const dataUrl = `data:image/png;base64,${Buffer.from(image.toPNG()).toString("base64")}`;
      return dataUrl.length <= options.maxDataUrlChars ? dataUrl : null;
    } catch {
      return null;
    }
  };

  return {
    async getIcon(executable) {
      const referenced = await options.referencedExecutables();
      if (!referenced.has(executable)) return null;
      const cached = cache.get(executable);
      if (cached) {
        // Re-insert: Map order doubles as recency order.
        cache.delete(executable);
        cache.set(executable, cached);
        return cached;
      }
      const pending = render(executable);
      cache.set(executable, pending);
      for (const oldest of cache.keys()) {
        if (cache.size <= MAX_CACHED_APP_ICONS) break;
        cache.delete(oldest);
      }
      return pending;
    },
    clear() {
      cache.clear();
    },
  };
}
