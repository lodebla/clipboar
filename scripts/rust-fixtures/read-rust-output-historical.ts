import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  FileDesktopHistoryRepository,
  loadCryptoProfileMetadataFromManifest,
} from "../../src-electron/repository/desktop-history-repository";
import { recoverEncryptionMigration } from "../../src-electron/repository/encryption-migration";
import { ProfileCryptoService } from "../../src-electron/crypto/profile-crypto";
import {
  parseSyncClipItem,
  parseClipReplaceBody,
} from "../../src/shared/sync-merge";
import { normalizeHistoryQuery } from "../../src/shared/history-query";
import type { HistoryQuery } from "../../src/shared/history-query";
import {
  fixtureKeyStore,
  deterministicProfileEntropy,
  FIXTURE_PASSPHRASE,
  FIXTURE_RECOVERY_KEY,
} from "./envelope";
import {
  fixtureRepositoryOptions,
  historyExportParser,
  PROFILE_NOW,
  PROFILE_QUERIES,
} from "./profile";

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return false;
    throw error;
  }
}
function equal(actual: unknown, expected: unknown, description: string): void {
  assert.deepEqual(
    JSON.parse(JSON.stringify(actual)),
    JSON.parse(JSON.stringify(expected)),
    description,
  );
}
/** Real TS decrypt/load/query/recovery is the reverse-interop oracle; no expected algorithm is ported here. */
export async function readRustOutput(
  inputRoot: string,
  mutate = false,
): Promise<void> {
  const input = path.resolve(inputRoot);
  const root = (await exists(path.join(input, "manifest.json")))
    ? input
    : path.join(input, "profile");
  await recoverEncryptionMigration(root);
  const manifest: unknown = JSON.parse(
    await readFile(path.join(root, "manifest.json"), "utf8"),
  );
  const metadata = loadCryptoProfileMetadataFromManifest(manifest);
  assert.ok(metadata, "Real TS manifest parser accepts Rust output");
  const crypto =
    metadata.mode === "plain"
      ? ProfileCryptoService.createPlain(metadata.profileId)
      : new ProfileCryptoService({
          metadata,
          keyStore: fixtureKeyStore(),
          randomBytes: deterministicProfileEntropy(190),
        });
  if (metadata.mode === "encrypted") {
    assert.equal(
      (
        await crypto.unlockWithPassphrase(
          "deliberately wrong synthetic passphrase",
        )
      ).success,
      false,
    );
    assert.equal(
      (await crypto.unlockWithRecoveryKey(FIXTURE_RECOVERY_KEY)).success,
      true,
      "Real TS recovery unwraps Rust wrapping slot",
    );
    crypto.lock();
    assert.equal(
      (await crypto.unlockWithPassphrase(FIXTURE_PASSPHRASE)).success,
      true,
      "Real TS passphrase unwraps Rust wrapping slot",
    );
  }
  const oldNow = Date.now;
  Date.now = () => PROFILE_NOW;
  const repository = new FileDesktopHistoryRepository({
    ...fixtureRepositoryOptions(root, crypto),
    createId: randomUUID,
  });
  const temporary = await mkdtemp(path.join(os.tmpdir(), "rust-reverse-read-"));
  try {
    const snapshot = await repository.open();
    const catalog = await repository.getCatalogSnapshot();
    const operations = await repository.exportOperations({});
    assert.equal(
      snapshot.generation,
      (await readFile(path.join(root, "CURRENT"), "utf8")).trim(),
    );
    for (const entry of catalog.entries) {
      const payload = await repository.getPayload(entry.id);
      assert.ok(payload, "Real TS finds every Rust object");
      assert.equal(payload.type, entry.type);
      if (entry.id === "rust-readback")
        assert.equal(
          payload.content,
          "Synthetic Rust needle \uFDD0d800 😀 café\nsecond line\u0001",
          "Native Rust Unicode must not be mistaken for a surrogate escape",
        );
      if (entry.thumbnailState === "ready")
        assert.ok(await repository.getThumbnail(entry.id));
      if (entry.type === "link") await repository.getLinkPreview(entry.id);
    }
    for (const operation of operations) {
      const body: unknown =
        operation.encryptedBody.mode === "none"
          ? operation.encryptedBody.body
          : await crypto.decryptSyncBody(operation);
      if (operation.kind === "clip-upsert")
        assert.ok(
          body &&
            typeof body === "object" &&
            "item" in body &&
            parseSyncClipItem(body.item),
          "Real TS validates Rust sync clip",
        );
      if (operation.kind === "clip-replace")
        assert.ok(
          parseClipReplaceBody(body, operation.targetId),
          "Real TS validates Rust replacement lineage",
        );
    }
    const expectedFile = path.join(input, "rust-expected.json");
    let expected: Record<string, unknown> | undefined;
    if (await exists(expectedFile)) {
      expected = JSON.parse(await readFile(expectedFile, "utf8")) as Record<
        string,
        unknown
      >;
      equal(catalog, expected.catalog, "TS reads the Rust catalog unchanged");
      equal(
        await repository.getSharedSettings(),
        expected.settings,
        "TS reads Rust settings",
      );
      equal(
        await repository.getQuickSlots(),
        expected.slots,
        "TS reads Rust Quick Slots",
      );
      equal(
        operations,
        expected.operations,
        "TS exports Rust operations in HLC order",
      );
      assert.ok(typeof expected.exported === "string");
      const parsed = historyExportParser()(expected.exported);
      assert.ok(parsed);
      assert.equal(
        parsed.filter(Boolean).length,
        catalog.entries.length,
        "Real TS history-import parser reads every exported Rust clip",
      );
    }
    const cases = expected?.pages;
    if (Array.isArray(cases)) {
      for (const candidate of cases) {
        assert.ok(
          candidate &&
            typeof candidate === "object" &&
            "query" in candidate &&
            "page" in candidate,
        );
        const query = candidate.query as HistoryQuery;
        equal(
          await repository.query(query),
          candidate.page,
          "Real TS query agrees with Rust page",
        );
      }
    } else {
      for (const query of PROFILE_QUERIES) await repository.query(query);
    }
    // Dedup and export boundaries must also survive the reverse read.
    const replayRoot = path.join(temporary, "replay");
    await cp(root, replayRoot, { recursive: true });
    const replay = new FileDesktopHistoryRepository({
      ...fixtureRepositoryOptions(replayRoot, crypto),
      createId: randomUUID,
    });
    await replay.open();
    const before = await replay.open();
    const duplicate = await replay.applyOperations([...operations].reverse());
    assert.equal(duplicate.revision, before.revision);
    equal(
      await replay.getCatalogSnapshot(),
      catalog,
      "TS deduplicates Rust operation IDs",
    );
    await replay.close();
    for (const name of await readdir(path.join(root, "recovery"))) {
      if (!name.endsWith(".json") || name.endsWith("-manifest.json")) continue;
      const record: unknown = JSON.parse(
        await readFile(path.join(root, "recovery", name), "utf8"),
      );
      if (record && typeof record === "object" && "reason" in record)
        assert.ok(
          "context" in record,
          "Rust recovery evidence remains readable",
        );
    }
    if (mutate) {
      await repository.transact([
        {
          type: "add",
          item: {
            id: "ts-readback",
            timestamp: PROFILE_NOW + 10,
            type: "text",
            content: "Synthetic TS reverse-write",
            isPinned: false,
            source: "desktop",
          },
        },
      ]);
      assert.ok(await repository.getPayload("ts-readback"));
    }
    console.log(
      JSON.stringify({
        success: true,
        mode: metadata.mode,
        generation: (await repository.open()).generation,
        entries: catalog.entries.length,
        operations: operations.length,
        query: (
          await repository.query(normalizeHistoryQuery({ query: "needle" }))
        ).items.length,
        mutated: mutate,
      }),
    );
  } finally {
    await repository.close();
    Date.now = oldNow;
    await rm(temporary, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const root = process.argv
    .slice(2)
    .find((argument) => !argument.startsWith("--"));
  if (!root)
    throw new Error(
      "Usage: npm exec tsx -- scripts/rust-fixtures/read-rust-output.ts -- <output-root> [--mutate]",
    );
  readRustOutput(root, process.argv.includes("--mutate")).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
