const NUMBER = /^(?:\d+(?:\.\d+)?|\.\d+)(%)?$/;

/** Whole short clipboard values only. Output is rebuilt from validated tokens. */
export function detectColor(content: string): string | null {
  if (typeof content !== "string" || content.length > 64) return null;
  const trimmed = content.trim();
  if (!trimmed || !/^[#rRhH]/.test(trimmed)) return null;
  const value = trimmed.toLowerCase();
  if (/^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/.test(value)) return value;
  const match = /^(rgb|rgba|hsl|hsla)\(([^()]*)\)$/.exec(value);
  if (!match) return null;
  const body = match[2].trim();
  const comma = body.includes(",");
  if (comma && body.includes("/")) return null;
  const parts = comma ? body.split(",").map((part) => part.trim()) : body.split("/").map((part) => part.trim());
  if (!comma && parts.length > 2) return null;
  const channels = comma ? parts.slice(0, 3) : parts[0].split(/\s+/);
  const alpha = comma ? parts[3] : parts[1];
  if (channels.length !== 3 || (comma && (parts.length < 3 || parts.length > 4))) return null;
  const hsl = match[1].startsWith("hsl");
  const percentages = channels.map((channel) => channel.endsWith("%"));
  if (hsl ? percentages[0] || !percentages[1] || !percentages[2] : percentages.some(Boolean) && !percentages.every(Boolean)) return null;
  const normalized: string[] = [];
  for (let index = 0; index < channels.length; index++) {
    const token = channels[index];
    if (!NUMBER.test(token)) return null;
    const number = Number(token.replace(/%$/, ""));
    const maximum = hsl ? index === 0 ? 360 : 100 : percentages[index] ? 100 : 255;
    if (!Number.isFinite(number) || number > maximum) return null;
    normalized.push(`${Number(number.toFixed(4))}${percentages[index] ? "%" : ""}`);
  }
  let suffix = "";
  if (alpha !== undefined) {
    if (!NUMBER.test(alpha)) return null;
    const number = Number(alpha.replace(/%$/, "")) / (alpha.endsWith("%") ? 100 : 1);
    if (!Number.isFinite(number) || number > 1) return null;
    suffix = ` / ${Number(number.toFixed(4))}`;
  }
  return `${hsl ? "hsl" : "rgb"}(${normalized.join(" ")}${suffix})`;
}
