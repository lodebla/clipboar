#!/usr/bin/env npx tsx
/**
 * debug-extension.ts
 *
 * All-in-one script for AI agents and developers to:
 * 1. Build the browser extension
 * 2. Run unit tests
 * 3. Run e2e tests (loads extension in real browser)
 * 4. Report results with console output
 *
 * Usage: npx tsx scripts/debug-extension.ts [--skip-build] [--skip-unit] [--skip-e2e] [--headed]
 */

import { execSync } from "child_process";
import fs from "fs";
import path from "path";

const args = process.argv.slice(2);
const skipBuild = args.includes("--skip-build");
const skipUnit = args.includes("--skip-unit");
const skipE2e = args.includes("--skip-e2e");
const headed = args.includes("--headed");

const ROOT = path.resolve(__dirname, "..");

function run(
  cmd: string,
  label: string,
  env: NodeJS.ProcessEnv = {},
  timeout = 120000,
): { success: boolean; output: string } {
  console.log(`\n${"=".repeat(60)}`);
  console.log(`  ${label}`);
  console.log(`${"=".repeat(60)}\n`);

  try {
    const output = execSync(cmd, {
      cwd: ROOT,
      encoding: "utf-8",
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      timeout,
    });
    console.log(output);
    return { success: true, output };
  } catch (err: any) {
    const output = (err.stdout || "") + "\n" + (err.stderr || "");
    console.error(output);
    return { success: false, output };
  }
}

async function main() {
  const results: { step: string; success: boolean; output: string }[] = [];

  // Step 1: Build
  if (!skipBuild) {
    const buildResult = run(
      "npx quasar build -m bex -T chrome",
      "BUILDING EXTENSION",
    );
    results.push({ step: "Build", ...buildResult });

    if (!buildResult.success) {
      console.error("\n*** BUILD FAILED — stopping here ***\n");
      printSummary(results);
      process.exit(1);
    }

    const distPath = path.join(ROOT, "dist", "bex-chrome");
    if (!fs.existsSync(distPath)) {
      console.error(`\n*** Build output not found at ${distPath} ***\n`);
      process.exit(1);
    }
    console.log(`Build output verified at: ${distPath}`);
  }

  // Step 2: Unit Tests
  if (!skipUnit) {
    const unitResult = run(
      "npx vitest run tests/unit tests/integration/native-host tests/integration/electron tests/windows tests/security --reporter=verbose --maxWorkers 2",
      "RUNNING UNIT TESTS",
      {},
      600000,
    );
    results.push({ step: "Unit Tests", ...unitResult });
  }

  // Step 3: E2E Tests
  if (!skipE2e) {
    const headedFlag = headed ? "--headed" : "";
    const e2eResult = run(
      `npx playwright test ${headedFlag} --reporter=list`,
      "RUNNING E2E TESTS (browser extension)",
      headed ? { PLAYWRIGHT_HEADLESS: "0" } : undefined,
      300000,
    );
    results.push({ step: "E2E Tests", ...e2eResult });
  }

  printSummary(results);
}

function printSummary(results: { step: string; success: boolean }[]) {
  console.log(`\n${"=".repeat(60)}`);
  console.log("  SUMMARY");
  console.log(`${"=".repeat(60)}\n`);

  results.forEach((r) => {
    const icon = r.success ? "PASS" : "FAIL";
    console.log(`  [${icon}] ${r.step}`);
  });

  const allPass = results.every((r) => r.success);
  console.log(`\n  Overall: ${allPass ? "ALL PASSED" : "SOME FAILED"}\n`);
  process.exit(allPass ? 0 : 1);
}

main().catch((err) => {
  console.error("Unexpected error:", err);
  process.exit(1);
});
