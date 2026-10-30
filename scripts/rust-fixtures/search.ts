import { mkdtemp, rm, cp, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { FileDesktopHistoryRepository } from "../../src-electron/repository/desktop-history-repository";
import { createFileLayout } from "../../src-electron/repository/file-layout";
import { ProfileCryptoService } from "../../src-electron/crypto/profile-crypto";
import { normalizeHistoryQuery } from "../../src/shared/history-query";
import type { ClipboardItem } from "../../src/shared/types";
import type { HistoryQuery } from "../../src/shared/history-query";
import { FIXTURE_PROFILE_ID } from "./envelope";
import {
  withFixtureProcess,
  PROFILE_NOW,
  fixtureRepositoryOptions,
  putFixture,
  IMAGE_PAYLOAD,
} from "./profile";

/** Outputs only results produced by the real repository/query/trigram-v2 modules. */
export async function generateSearch(
  outputRoot: string,
  _options: { check?: boolean } = {},
): Promise<void> {
  const temp = await mkdtemp(path.join(os.tmpdir(), "rust-search-fixture-"));
  try {
    await withFixtureProcess(async () => {
      const root = path.join(temp, "profile");
      const repository = new FileDesktopHistoryRepository(
        fixtureRepositoryOptions(
          root,
          ProfileCryptoService.createPlain(FIXTURE_PROFILE_ID),
        ),
      );
      const base = {
        timestamp: PROFILE_NOW,
        isPinned: false,
        source: "desktop" as const,
      };
      const items: ClipboardItem[] = [
        {
          ...base,
          id: "exact-pinned",
          type: "text",
          content: "alphabet soup",
          isPinned: true,
        },
        {
          ...base,
          id: "exact-a",
          type: "text",
          content: "alphabet quick brown fox",
        },
        {
          ...base,
          id: "exact-b",
          type: "text",
          content: "alphabet quick brown fox",
        },
        {
          ...base,
          id: "fuzzy-a",
          type: "text",
          content: "alphxabet and alpabet",
        },
        { ...base, id: "short", type: "text", content: "cat dog" },
        {
          ...base,
          id: "nfkc",
          type: "text",
          content: "ＦＵＬＬＷＩＤＴＨ ﬁancée Kelvin ① ㍿",
        },
        {
          ...base,
          id: "unicode",
          type: "text",
          content: "İstanbul I ΣΟΣ Straße CAFÉ 😀\ud800\uFDD0",
        },
        {
          ...base,
          id: "context",
          type: "text",
          content: `${"prefix ".repeat(100)}context needle ${" suffix".repeat(100)}`,
        },
        {
          ...base,
          id: "image",
          type: "image",
          content: IMAGE_PAYLOAD,
          ocrText: "invoice alphabet 42",
        },
        {
          ...base,
          id: "code",
          type: "code",
          content: "pub fn alphabet() {}",
          language: "rust",
          sourceApp: { name: "Zulu", executable: "C:\\Apps\\Editor.EXE" },
        },
        {
          ...base,
          id: "code-two",
          type: "code",
          content: "const alphabet = 2;",
          language: "javascript",
          sourceApp: { name: "Éditeur", executable: "c:/apps/editor.exe" },
        },
        {
          ...base,
          id: "files",
          type: "file",
          content: "C:/Docs/report.txt",
          files: [
            {
              path: "C:/Docs/report.txt",
              name: "report.txt",
              size: 21,
              extension: ".TXT",
              preview: { kind: "text", text: "alphabet file preview" },
            },
          ],
          sourceApp: { name: "Alpha", executable: "C:/Windows/explorer.exe" },
        },
        {
          ...base,
          id: "custom",
          type: "text",
          content: "alphabet custom",
          customCategory: "Work",
        },
        {
          ...base,
          id: "exclusive",
          type: "text",
          content: "alphabet exclusive",
          customCategory: "Work",
          exclusiveCategory: "Only",
        },
        { ...base, id: "color", type: "text", content: "rgb(10 20 30 / 50%)" },
        {
          ...base,
          id: "old",
          type: "text",
          content: "alphabet old",
          timestamp: PROFILE_NOW - 40 * 86_400_000,
        },
        {
          ...base,
          id: "week",
          type: "text",
          content: "alphabet week",
          timestamp: PROFILE_NOW - 4 * 86_400_000,
          source: "extension",
        },
        { ...base, id: "deleted", type: "text", content: "alphabet removed" },
      ];
      await repository.transact(items.map((item) => ({ type: "add", item })));
      await repository.transact([{ type: "delete", ids: ["deleted"] }]);
      const queries: Array<Partial<HistoryQuery>> = [
        { query: "", limit: 3 },
        { query: "", offset: 3, limit: 3 },
        { query: "", offset: 9, limit: 3, expectedRevision: -1 },
        { query: "cat" },
        { query: "cxt" },
        { query: "alph" },
        { query: "alphabet", limit: 3 },
        { query: "alphabet", offset: 3, limit: 3 },
        { query: "alphxbet" },
        { query: "FULLWIDTH" },
        { query: "fiancée" },
        { query: "kelvin" },
        { query: "①" },
        { query: "株式会社" },
        { query: "İstanbul" },
        { query: "ΣΟΣ" },
        { query: "Straße" },
        { query: "😀\ud800" },
        { query: "context needle" },
        { query: "alphabet", category: "image" },
        { query: "alphabet", category: "Work" },
        { query: "alphabet", category: "Only" },
        { query: "", category: "color" },
        {
          query: "alphabet",
          filters: {
            date: "all",
            pin: "pinned",
            source: "all",
            language: "",
            app: "",
            format: "",
          },
        },
        {
          query: "alphabet",
          filters: {
            date: "all",
            pin: "all",
            source: "extension",
            language: "",
            app: "",
            format: "",
          },
        },
        {
          query: "alphabet",
          filters: {
            date: "all",
            pin: "all",
            source: "all",
            language: "rust",
            app: "",
            format: "",
          },
        },
        {
          query: "alphabet",
          filters: {
            date: "all",
            pin: "all",
            source: "all",
            language: "",
            app: " C:\\APPS\\EDITOR.exe ",
            format: "",
          },
        },
        {
          query: "alphabet",
          filters: {
            date: "all",
            pin: "all",
            source: "all",
            language: "",
            app: "",
            format: ".TXT",
          },
        },
        ...(["today", "7d", "30d"] as const).map((date) => ({
          query: "alphabet",
          filters: {
            date,
            pin: "all" as const,
            source: "all" as const,
            language: "",
            app: "",
            format: "",
          },
        })),
      ];
      const cases = [];
      for (const [token, request] of queries.entries()) {
        const query = normalizeHistoryQuery({
          clientId: "search-fixture",
          token,
          ...request,
        });
        cases.push({ query, page: await repository.query(query) });
      }
      const catalog = await repository.getCatalogSnapshot();
      const index = await repository.getDerivedIndex("trigram-v2");
      await putFixture(outputRoot, "searches/vectors.json", {
        locale: Intl.DateTimeFormat().resolvedOptions().locale,
        now: PROFILE_NOW,
        catalog,
        index,
        cases,
      });
      await repository.close();
      await cp(root, path.join(outputRoot, "searches/profile"), {
        recursive: true,
      });
      // Real repository repair is the oracle for stale/tampered derived-index files.
      const staleRoot = path.join(temp, "stale");
      await cp(root, staleRoot, { recursive: true });
      const stale = new FileDesktopHistoryRepository(
        fixtureRepositoryOptions(
          staleRoot,
          ProfileCryptoService.createPlain(FIXTURE_PROFILE_ID),
        ),
      );
      await stale.open();
      const snapshot = await stale.open();
      await stale.putDerivedIndex("trigram-v2", index);
      await stale.close();
      await writeFile(
        createFileLayout(staleRoot).derivedIndex(
          "trigram-v2",
          snapshot.generation,
        ),
        '{"stale":true}\n',
      );
      await cp(staleRoot, path.join(outputRoot, "searches/stale-profile"), {
        recursive: true,
      });
      const repaired = new FileDesktopHistoryRepository(
        fixtureRepositoryOptions(
          staleRoot,
          ProfileCryptoService.createPlain(FIXTURE_PROFILE_ID),
        ),
      );
      await repaired.open();
      await putFixture(outputRoot, "searches/stale-expected.json", {
        catalog: await repaired.getCatalogSnapshot(),
        index: await repaired.getDerivedIndex("trigram-v2"),
        page: await repaired.query(
          normalizeHistoryQuery({ query: "alphabet" }),
        ),
      });
      await repaired.close();
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
