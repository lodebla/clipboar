/** Original raster bytes created in the preview renderer. This cap applies only to derived-image captures. */
export const MAX_DERIVED_IMAGE_CHARS = 16 * 1024 * 1024;
export function isDerivedImageDataUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_DERIVED_IMAGE_CHARS) return false;
  const prefix = /^data:image\/(png|jpeg|webp);base64,/.exec(value);
  if (!prefix) return false;
  const body = value.slice(prefix[0].length);
  return body.length > 0 && body.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(body);
}
