#!/usr/bin/env node
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("node:child_process");

const bumpType = process.argv[2];
if (!["patch", "minor", "major"].includes(bumpType)) {
  console.error("Usage: node scripts/bump-version.js <patch|minor|major>");
  process.exit(1);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJson(filePath, obj) {
  const lines = fs.readFileSync(filePath, "utf8").split("\n");
  const indent = detectJsonIndent(lines);
  fs.writeFileSync(filePath, JSON.stringify(obj, null, indent) + "\n");
}

function detectJsonIndent(lines) {
  for (const line of lines) {
    if (!line.trim()) continue;
    const match = line.match(/^(\s+)/);
    if (match) return match[1];
  }
  return "  ";
}

function bumpSemver(version, type) {
  const parts = version.split(".").map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) {
    throw new Error(`Invalid semver: ${version}`);
  }
  switch (type) {
    case "patch":
      parts[2]++;
      break;
    case "minor":
      parts[1]++;
      parts[2] = 0;
      break;
    case "major":
      parts[0]++;
      parts[1] = 0;
      parts[2] = 0;
      break;
  }
  return parts.join(".");
}

const rootDir = path.resolve(__dirname, "..");
const pkgPath = path.join(rootDir, "package.json");

const pkg = readJson(pkgPath);
const oldVersion = pkg.version;
const newVersion = bumpSemver(oldVersion, bumpType);

console.log(`Bumping version: ${oldVersion} → ${newVersion}`);

pkg.version = newVersion;
writeJson(pkgPath, pkg);
console.log(`  ✓ package.json`);

execFileSync(process.execPath, [path.join(__dirname, "sync-version.js")], {
  cwd: rootDir,
  stdio: "inherit",
});

console.log(`\nDone. Remember to commit the changes.`);
