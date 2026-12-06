import { runHistoricalOracle } from "./oracle";

/** Runs the historical TypeScript implementation against a Rust-produced reply. */
export async function verifyRustHandoff(filename: string): Promise<void> {
  await runHistoricalOracle(
    "scripts/rust-fixtures/verify-handoff.ts",
    [filename],
  );
}
