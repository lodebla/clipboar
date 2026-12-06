#!/usr/bin/env node
// Turns the desktop E2E results (Playwright JSON) and the paste matrix report into tables for the
// log and the job summary, so every spec, test and app shows up with its outcome and cause.
//
//   node tests/windows/desktop-e2e/report.mjs specs   # newest .artifacts/browser-qa/desktop-e2e/*/results.json
//   node tests/windows/desktop-e2e/report.mjs matrix <paste-matrix.json> <app,app,...>
//
// Exit 1 when a test failed (or no results exist) / when a matrix attempt failed.
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ANSI = /\u001b\[[0-9;]*m/g;
const cell = (text) => String(text ?? "").replace(ANSI, "").replace(/\r?\n+/g, " ⏎ ").replace(/\|/g, "\\|").slice(0, 400);
const summary = (lines) => {
  const text = `${lines.join("\n")}\n`;
  process.stdout.write(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text, "utf8");
};

function newestResults() {
  const root = join(process.cwd(), ".artifacts", "browser-qa", "desktop-e2e");
  if (!existsSync(root)) return null;
  const runs = readdirSync(root)
    .map((name) => join(root, name, "results.json"))
    .filter((file) => existsSync(file))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return runs[0] ?? null;
}

function collect(suite, path, out) {
  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests ?? []) {
      const results = test.results ?? [];
      const last = results.at(-1) ?? {};
      const error = (last.errors?.[0]?.message ?? last.error?.message ?? "").replace(ANSI, "");
      out.push({
        file: spec.file ?? suite.file,
        title: [...path, spec.title].filter(Boolean).join(" › "),
        outcome: test.status, // expected | unexpected | flaky | skipped
        attempts: results.map((result) => result.status).join(","),
        seconds: Math.round(results.reduce((total, result) => total + (result.duration ?? 0), 0) / 100) / 10,
        cause: error.split("\n").filter((line) => line.trim()).slice(0, 3).join(" "),
        annotations: (test.annotations ?? []).map((note) => `${note.type}${note.description ? `: ${note.description}` : ""}`).join("; "),
      });
    }
  }
  for (const child of suite.suites ?? []) collect(child, [...path, child.title && child.title !== child.file ? child.title : ""].filter(Boolean), out);
}

function specs() {
  const file = newestResults();
  if (!file) {
    summary(["### Desktop E2E specs on Windows", "", "**No results.json**: Playwright did not get as far as reporting (see specs.log)."]);
    process.exit(1);
  }
  const report = JSON.parse(readFileSync(file, "utf8"));
  const tests = [];
  for (const suite of report.suites ?? []) collect(suite, [], tests);
  const byFile = new Map();
  for (const test of tests) {
    const entry = byFile.get(test.file) ?? { expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
    entry[test.outcome] = (entry[test.outcome] ?? 0) + 1;
    byFile.set(test.file, entry);
  }
  const specFiles = readdirSync(join(process.cwd(), "tests", "e2e-desktop")).filter((name) => name.endsWith(".spec.ts")).sort();
  const lines = [
    "### Desktop E2E specs on Windows",
    "",
    `Results: \`${file}\`; ${tests.length} tests.`,
    "",
    "| Spec file | passed | failed | flaky | skipped |",
    "| --- | ---: | ---: | ---: | ---: |",
  ];
  for (const name of specFiles) {
    const entry = byFile.get(name);
    lines.push(entry
      ? `| ${name} | ${entry.expected} | ${entry.unexpected} | ${entry.flaky} | ${entry.skipped} |`
      : `| ${name} | – | – | – | – (**no tests reported**) |`);
  }
  lines.push("", "| Spec file | Test | Outcome | Attempts | s | Cause / annotations |", "| --- | --- | --- | --- | ---: | --- |");
  for (const test of tests) {
    lines.push(`| ${cell(test.file)} | ${cell(test.title)} | ${test.outcome === "expected" ? "pass" : test.outcome === "unexpected" ? "**fail**" : test.outcome} | ${test.attempts} | ${test.seconds} | ${cell([test.cause, test.annotations].filter(Boolean).join(" — "))} |`);
  }
  for (const error of report.errors ?? []) lines.push("", `Global error: ${cell(error.message)}`);
  const failed = tests.filter((test) => test.outcome === "unexpected").length;
  const skipped = tests.filter((test) => test.outcome === "skipped").length;
  lines.push("", `Totals: ${tests.length - failed - skipped} passed or flaky, ${failed} failed, ${skipped} skipped.`);
  summary(lines);
  process.exit(failed > 0 || tests.length === 0 || (report.errors ?? []).length > 0 ? 1 : 0);
}

function matrix(reportFile, apps) {
  if (!reportFile || !existsSync(reportFile)) {
    summary(["### Paste matrix on Windows", "", `**No report** at \`${reportFile}\`: the matrix did not finish (see its log).`]);
    process.exit(1);
  }
  const report = JSON.parse(readFileSync(reportFile, "utf8"));
  const cases = JSON.parse(readFileSync(join(process.cwd(), "tests", "windows", "paste-matrix-cases.json"), "utf8"));
  const selected = new Set(apps.split(",").filter(Boolean));
  const lines = [
    "### Paste matrix on Windows (`tests/windows/paste-matrix.ts`, adapter window-keystroke)",
    "",
    `Environment: ${report.environment}; started ${report.startedAt}.`,
    "",
    "| App | attempts | passes | rate | p95 ms |",
    "| --- | ---: | ---: | ---: | ---: |",
  ];
  for (const [app, stats] of Object.entries(report.perApp ?? {})) {
    if (!stats.attempts) continue;
    lines.push(`| ${app} | ${stats.attempts} | ${stats.passes} | ${(stats.rate * 100).toFixed(1)}% | ${stats.p95Ms} |`);
  }
  const missing = (cases.apps ?? []).filter((app) => !selected.has(app.id));
  if (missing.length) {
    lines.push("", "Not run (software absent from windows-latest): " + missing.map((app) => app.label).join(", ") + ".");
  }
  lines.push("", "| Case | attempts | passes | rate |", "| --- | ---: | ---: | ---: |");
  for (const [caseId, stats] of Object.entries(report.perCase ?? {})) {
    if (stats.attempts) lines.push(`| ${caseId} | ${stats.attempts} | ${stats.passes} | ${(stats.rate * 100).toFixed(1)}% |`);
  }
  const groups = new Map();
  for (const failure of report.failures ?? []) {
    const key = `${failure.appId} / ${failure.caseId}`;
    const entry = groups.get(key) ?? { count: 0, reasons: new Set() };
    entry.count += 1;
    entry.reasons.add(failure.reason);
    groups.set(key, entry);
  }
  if (groups.size) {
    lines.push("", "| Failed app / case | failures | reasons |", "| --- | ---: | --- |");
    for (const [key, entry] of groups) lines.push(`| ${key} | ${entry.count} | ${cell([...entry.reasons].slice(0, 3).join(" ; "))} |`);
  }
  lines.push("", `Overall: ${report.overall?.passes}/${report.overall?.attempts}; gate (full 30-repetition, all-app plan): ${JSON.stringify(report.gate ?? null)}.`);
  summary(lines);
  process.exit((report.failures ?? []).length > 0 || !report.overall?.attempts ? 1 : 0);
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "specs") specs();
else if (mode === "matrix") matrix(rest[0], rest[1] ?? "");
else {
  console.error("usage: report.mjs specs | matrix <report.json> <apps>");
  process.exit(2);
}
