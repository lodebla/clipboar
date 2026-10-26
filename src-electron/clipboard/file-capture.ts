import { stat, open } from 'node:fs/promises';
import { win32, posix } from 'node:path';
import type { FileEntry } from '../../src/shared/types';

const IMAGE_EXTENSIONS: Record<string, true | undefined> = { png: true, jpg: true, jpeg: true, gif: true, webp: true, bmp: true, ico: true };
const TEXT_EXTENSIONS: Record<string, true | undefined> = { txt: true, md: true, csv: true, json: true, xml: true, yaml: true, yml: true, toml: true, ini: true, log: true, html: true, css: true, scss: true, js: true, jsx: true, ts: true, tsx: true, vue: true, py: true, rs: true, go: true, java: true, c: true, h: true, cpp: true, cs: true, sh: true, ps1: true, sql: true };

/** DROPFILES is a 20-byte header followed by a double-NUL terminated path list. */
export function parseWindowsFileDrop(buffer: Buffer, fileNameW = false): string[] {
  let offset = 0;
  let wide = true;
  if (!fileNameW) {
    if (buffer.length < 20) return [];
    offset = buffer.readUInt32LE(0);
    wide = buffer.readUInt32LE(16) !== 0;
    if (offset < 20 || offset >= buffer.length) return [];
  }
  if (wide && (buffer.length - offset) % 2 !== 0) return [];
  const values = buffer.subarray(offset).toString(wide ? 'utf16le' : 'latin1').split('\0');
  const end = values.indexOf('');
  if (end < 0) return [];
  const paths = values.slice(0, end);
  if (paths.length < 1 || paths.length > 100 || paths.some(path => !win32.isAbsolute(path) || path.length > 4096 || /[\r\n]/.test(path))) return [];
  return paths;
}

export function extractTextFilePreview(text: string): string {
  return text.replace(/^\uFEFF/, '').split(/\r?\n/, 40).join('\n').slice(0, 4096);
}

export interface FileCapturePort {
  stat(path: string): Promise<{ size: number; mtimeMs: number; isFile(): boolean }>;
  readFile(path: string, maxBytes: number): Promise<Buffer>;
}

const FILE_CAPTURE_PORT: FileCapturePort = {
  stat,
  async readFile(path, maxBytes) {
    const file = await open(path, "r");
    try {
      const buffer = Buffer.alloc(maxBytes);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead);
    } finally { await file.close(); }
  },
};

export async function describeClipboardFiles(paths: readonly string[], port: FileCapturePort = FILE_CAPTURE_PORT): Promise<FileEntry[]> {
  const files: FileEntry[] = [];
  for (const path of paths.slice(0, 100)) {
    if (!path || path.length > 4096 || /[\0\r\n]/.test(path)) continue;
    try {
      const info = await port.stat(path);
      if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size < 0) continue;
      const parser = win32.isAbsolute(path) ? win32 : posix;
      const name = parser.basename(path);
      if (name.length > 255) continue;
      const extension = parser.extname(name).slice(1).toLowerCase().slice(0, 32);
      const entry: FileEntry = { path, name, size: info.size, extension, modifiedAt: Math.max(0, info.mtimeMs), preview: { kind: IMAGE_EXTENSIONS[extension] === true ? 'image' : 'none' } };
      if (TEXT_EXTENSIONS[extension] === true && info.size <= 1024 * 1024) {
        try {
          // 16 KiB covers the bounded 4096-code-unit UTF-8 preview without reading the full file.
          const bytes = await port.readFile(path, Math.min(info.size, 16 * 1024));
          if (bytes.length <= 1024 * 1024) entry.preview = { kind: 'text', text: extractTextFilePreview(bytes.toString('utf8')) };
        } catch { /* Preview failure must not discard an otherwise valid reference. */ }
      }
      files.push(entry);
    } catch { /* An inaccessible reference is not a capturable file. */ }
  }
  return files;
}
