import { verifyRustHandoff } from "./handoff-oracle";

const filename = process.argv.slice(2).find((argument) => !argument.startsWith("--"));
if (!filename) throw new Error("Usage: verify-handoff.ts <rust-output-file>");
await verifyRustHandoff(filename);
