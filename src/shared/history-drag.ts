import type { ClipboardType } from './types';
/** Original payloads are never fetched on hover solely to make browser image dragging possible. */
export function historyDragData(type: ClipboardType, content: string): Record<string, string> {
  if (type === 'image') return content.length <= 128 * 1024 && /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(content) ? { 'text/uri-list': content } : {};
  if (type === 'file') return {};
  return type === 'link' ? { 'text/plain': content, 'text/uri-list': content } : { 'text/plain': content };
}
