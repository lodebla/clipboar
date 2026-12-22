import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { CARGO_TARGET_DIR, E2E_KEY_STORE_KEY, REPO_ROOT, SEED_BINARY } from "./paths";

export type ProfileSeedSpec = Record<string, unknown>;

export interface SeedReport {
  ok: true;
  revision: number;
  added: number;
  mode: "plain" | "encrypted";
  profileId: string;
  recoveryKey?: string;
}

export interface EncryptedProfileOptions {
  profileId?: string;
  passphrase?: string;
  recoveryKey?: string;
  batches?: unknown[][];
  settings?: Record<string, unknown>;
}

export async function seedProfile(userData: string, spec: ProfileSeedSpec = {}): Promise<SeedReport> {
  await mkdir(userData, { recursive: true });
  let output: string;
  try {
    output = execFileSync(SEED_BINARY, ["--user-data", userData, "--spec", "-"], {
      cwd: REPO_ROOT,
      env: { ...process.env, CARGO_TARGET_DIR },
      input: JSON.stringify(spec),
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 1_800_000,
      windowsHide: true,
    });
  } catch (error) {
    const result = error as NodeJS.ErrnoException & { stdout?: string };
    let code = "unknown";
    if (result.stdout) {
      try {
        const response = JSON.parse(result.stdout) as { error?: string };
        code = response.error ?? code;
      } catch {
        code = "invalid-seed-response";
      }
    }
    throw new Error(`Rust profile seeding failed (${code})`);
  }
  const report = JSON.parse(output) as SeedReport | { ok: false; error?: string };
  if (!report.ok) throw new Error(`Rust profile seeding failed (${report.error ?? "unknown"})`);
  return report;
}

export function encryptedProfileSpec(options: EncryptedProfileOptions = {}): ProfileSeedSpec {
  return {
    encryption: {
      profileId: options.profileId ?? "desktop-e2e-encrypted",
      passphrase: options.passphrase ?? "correct horse battery staple",
      keyHex: E2E_KEY_STORE_KEY,
      ...(options.recoveryKey ? { recoveryKey: options.recoveryKey } : {}),
    },
    ...(options.settings ? { settings: options.settings } : {}),
    ...(options.batches ? { batches: options.batches } : {}),
  };
}

export async function seedEncryptedProfile(
  userData: string,
  options: EncryptedProfileOptions = {},
): Promise<SeedReport> {
  return seedProfile(userData, encryptedProfileSpec(options));
}

export function addClips(items: unknown[]): ProfileSeedSpec {
  return { batches: [items.map((item) => ({ type: "add", item }))] };
}
