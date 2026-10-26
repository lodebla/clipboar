import { describe, expect, it } from 'vitest';
import { parseWindowsFileDrop, extractTextFilePreview, describeClipboardFiles } from '../../../src-electron/clipboard/file-capture';

describe('desktop file capture', () => {
  it('parses Unicode single and multi-file DROPFILES without changing whitespace', () => {
    const paths = ['C:\\日本語\\ a.txt', 'C:\\foto.png'];
    const header = Buffer.alloc(20); header.writeUInt32LE(20, 0); header.writeUInt32LE(1, 16);
    expect(parseWindowsFileDrop(Buffer.concat([header, Buffer.from(paths.join('\0') + '\0\0', 'utf16le')]))).toEqual(paths);
    expect(parseWindowsFileDrop(Buffer.from('C:\\日本語\\a.txt\0', 'utf16le'), true)).toEqual(['C:\\日本語\\a.txt']);
  });
  it('rejects malformed drop offsets and unsafe path separators', () => {
    expect(parseWindowsFileDrop(Buffer.alloc(20))).toEqual([]);
    expect(parseWindowsFileDrop(Buffer.from('C:\\a\nb\0', 'utf16le'), true)).toEqual([]);
  });
  it('caps text previews at forty lines and 4096 characters', () => {
    expect(extractTextFilePreview(Array.from({ length: 45 }, (_, i) => String(i)).join('\n')).split('\n')).toHaveLength(40);
    expect(extractTextFilePreview('x'.repeat(5000))).toHaveLength(4096);
  });
  it('extracts only bounded text/code previews and identifies image previews', async () => {
    const read = async () => Buffer.from('hello\nworld');
    const files = await describeClipboardFiles(['C:\\a.ts', 'C:\\b.png', 'C:\\c.zip', 'C:\\large.txt'], {
      stat: async (path) => ({ size: path.includes('large') ? 1048577 : 12, mtimeMs: 10, isFile: () => true }), readFile: read,
    });
    expect(files.map(f => f.preview?.kind)).toEqual(['text', 'image', 'none', 'none']);
    expect(files[0]?.preview?.text).toBe('hello\nworld');
  });
  it('keeps file references when a text preview cannot be read', async () => {
    const files = await describeClipboardFiles(['C:\\a.txt'], {
      stat: async () => ({ size: 12, mtimeMs: 10, isFile: () => true }),
      readFile: async () => { throw new Error('unreadable'); },
    });
    expect(files).toHaveLength(1);
    expect(files[0]?.preview?.kind).toBe('none');
  });
});
