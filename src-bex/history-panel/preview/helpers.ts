export type TextTransform = 'upper' | 'lower' | 'title';
export function transformText(text: string, transform: TextTransform): string {
  if (transform === 'upper') return text.toLocaleUpperCase('it');
  const lower = text.toLocaleLowerCase('it');
  return transform === 'lower' ? lower : lower.replace(/\p{L}[\p{L}\p{M}\p{N}]*/gu, word => word.replace(/^\p{L}/u, first => first.toLocaleUpperCase('it')));
}
export const MAX_IMAGE_DIMENSION = 16_384;
export const MAX_IMAGE_PIXELS = 32_000_000;
export type ImageDimensions = { width: number; height: number };
export type ImageDimensionAxis = 'width' | 'height';
export function isValidImageDimensions(width: number, height: number): boolean {
  return Number.isInteger(width) && Number.isInteger(height) && width >= 1 && height >= 1 && width <= MAX_IMAGE_DIMENSION && height <= MAX_IMAGE_DIMENSION && width * height <= MAX_IMAGE_PIXELS;
}
export function aspectRatioDimensions(value: number, sourceWidth: number, sourceHeight: number, axis: ImageDimensionAxis): ImageDimensions {
  if (!Number.isInteger(sourceWidth) || !Number.isInteger(sourceHeight) || sourceWidth <= 0 || sourceHeight <= 0) throw Error('Dimensioni non valide');
  return axis === 'width'
    ? { width: value, height: Math.max(1, Math.round(value * sourceHeight / sourceWidth)) }
    : { width: Math.max(1, Math.round(value * sourceWidth / sourceHeight)), height: value };
}
export function resizeDimensions(width: number, height: number, scale: number): ImageDimensions {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || !Number.isFinite(scale) || scale <= 0) throw Error('Dimensioni non valide');
  const resized = { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
  if (!isValidImageDimensions(resized.width, resized.height)) throw Error('Dimensioni non valide');
  return resized;
}
const MIME: Record<string, string> = { PNG: 'image/png', JPEG: 'image/jpeg', WebP: 'image/webp' };
export function imageMime(format: string): string { return MIME[format] || 'image/png'; }
export function imageByteSize(dataUrl: string): number {
  const start = dataUrl.indexOf(',') + 1;
  if (!start) return 0;
  return Math.max(0, Math.floor((dataUrl.length - start) * 3 / 4) - (dataUrl.endsWith('==') ? 2 : dataUrl.endsWith('=') ? 1 : 0));
}
export type CodeToken = { text: string; kind: 'plain' | 'keyword' | 'string' | 'comment' | 'number' };
const KEYWORDS: Record<string, string> = {
  javascript: 'const let var function return if else for while class new import export from async await throw try catch true false null undefined',
  typescript: 'const let var function return if else for while class new import export from async await throw try catch true false null undefined interface type extends implements public private readonly string number boolean',
  python: 'def return if elif else for while class import from as with try except raise True False None and or not in lambda yield async await',
  bash: 'if then else fi for do done function case esac export echo',
  sql: 'select from where insert into values update delete join on as and or null create table order by group limit',
  java: 'class public private protected static void int new return if else import package throws try catch true false null',
  c: 'int char void const struct return if else for while include typedef sizeof',
  cpp: 'int char void const class struct return if else for while include namespace using new delete template',
  csharp: 'using namespace class public private static void string int new return if else var async await',
  rust: 'fn let mut pub impl struct enum use mod return if else match for while loop self true false',
  go: 'package import func var const type struct return if else for range defer go',
  php: 'function return if else class public private static new echo namespace use',
  'c/c++': 'int char void const class struct return if else for while include namespace using new delete template',
  json: 'true false null',
};
const KEYWORD_LOOKUP: Record<string, Record<string, true>> = Object.fromEntries(
  Object.entries(KEYWORDS).map(([language, words]) => [language, Object.fromEntries(words.toLowerCase().split(' ').map(word => [word, true]))]),
);
const CODE_TOKEN_PATTERN = /\/\/.*$|#.*$|--.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][\w$]*\b/g;
export function highlightCodeLine(line: string, language: string): CodeToken[] {
  if (!language || language === 'text') return [{ text: line, kind: 'plain' }];
  const keywords = KEYWORD_LOOKUP[language.toLowerCase()] || KEYWORD_LOOKUP.javascript!;
  const tokens: CodeToken[] = [];
  let cursor = 0;
  for (const match of line.matchAll(CODE_TOKEN_PATTERN)) {
    if (match.index > cursor) tokens.push({ text: line.slice(cursor, match.index), kind: 'plain' });
    const text = match[0];
    const kind = /^(\/\/|#|--)/.test(text) ? 'comment' : /^["'`]/.test(text) ? 'string' : /^\d/.test(text) ? 'number' : Object.prototype.hasOwnProperty.call(keywords, text.toLowerCase()) ? 'keyword' : 'plain';
    tokens.push({ text, kind }); cursor = match.index + text.length;
  }
  if (cursor < line.length) tokens.push({ text: line.slice(cursor), kind: 'plain' });
  return tokens.length ? tokens : [{ text: line, kind: 'plain' }];
}
