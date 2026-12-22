import { fileURLToPath } from "node:url";
import path from "node:path";
import { runHistoricalOracle } from "./oracle";

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runHistoricalOracle(
    "scripts/rust-fixtures/read-rust-output-historical.ts",
    process.argv.slice(2),
  ).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
