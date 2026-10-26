/** Shared by ignored-app capture matching and source-app history selectors. */
export function normalizeExecutableIdentity(executable: string): string {
  return executable.trim().replace(/\\/g, "/").toLowerCase();
}

/** File formats are stored as extensions and queried without a leading dot. */
export function normalizeFileFormat(format: string): string {
  return format.trim().replace(/^\./, "").toLowerCase();
}
