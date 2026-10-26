import { performance } from "node:perf_hooks";
import { createHistoryCatalogEntry } from "../src/shared/history-repository";
import type {
  HistoryCatalogSnapshot,
  HistorySearchPayload,
} from "../src/shared/history-repository";
import type { ClipboardItem } from "../src/shared/types";
import { FuseFullTextSearchEngine } from "../src-bex/history-search-fuse";
import { HybridHistorySearchEngine } from "../src-bex/history-search-hybrid";
import { TrigramHistorySearchEngine } from "../src-bex/history-search-trigram";
import type {
  HistorySearchCorpusSource,
  HistorySearchEngine,
} from "../src-bex/history-search-engine";

export interface BenchmarkDatasets {
  short: ClipboardItem[];
  long: ClipboardItem[];
  worst: ClipboardItem[];
  mixed: ClipboardItem[];
}

export function createBenchmarkDatasets(
  options: { scale?: number } = {},
): BenchmarkDatasets {
  const scale = Math.max(0.001, options.scale ?? 1);
  return {
    short: makeTextItems("short", scaled(10_000, scale), 200),
    long: makeTextItems("long", scaled(2_000, scale), 10_000),
    worst: makeTextItems("worst", scaled(500, scale), 50_000),
    mixed: [
      ...makeTextItems("mixed-text", scaled(2_000, scale), 200),
      ...makeImageItems(scaled(200, scale)),
    ],
  };
}

export function percentile(values: number[], quantile: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.max(0, Math.ceil(quantile * sorted.length) - 1);
  return sorted[index];
}

export async function runHistorySearchBenchmark(scale = 1) {
  const datasets = createBenchmarkDatasets({ scale });
  const thresholds = [0.3, 0.4, 0.5, 0.6, 0.7];
  const limits = [20, 30, 50, 100];
  const queries = [
    "benchmark needle",
    "benchmrk needle",
    "example.com/docs",
    "map(value)",
    "guaranteed-no-match-xyz",
  ];
  const results: Array<Record<string, unknown>> = [];

  for (const [datasetName, items] of Object.entries(datasets)) {
    const source = new MemoryCorpus(items);
    const candidates: Array<readonly [string, () => HistorySearchEngine]> = [
      ...thresholds.flatMap((threshold) => [
        [`fuse-${threshold}-two-fields`, () => new FuseFullTextSearchEngine({ threshold, twoFields: true })] as const,
        [`fuse-${threshold}-combined`, () => new FuseFullTextSearchEngine({ threshold, twoFields: false })] as const,
        [`hybrid-${threshold}`, () => new HybridHistorySearchEngine({ threshold })] as const,
      ]),
      ["trigram-v1", () => new TrigramHistorySearchEngine()],
    ];
    for (const [candidate, create] of candidates) {
      const engine = create();
      const heapBefore = process.memoryUsage().heapUsed;
      const buildStarted = performance.now();
      await engine.build(source);
      const buildMs = performance.now() - buildStarted;
      for (const limit of limits) {
        const timings: number[] = [];
        for (let repetition = 0; repetition < 6; repetition += 1) {
          for (const query of queries) {
            const started = performance.now();
            await engine.search({ query, offset: 0, limit });
            timings.push(performance.now() - started);
          }
        }
        results.push({
          dataset: datasetName,
          candidate,
          limit,
          buildMs,
          p50Ms: percentile(timings, 0.5),
          p95Ms: percentile(timings, 0.95),
          maxMs: Math.max(...timings),
          heapDeltaBytes: Math.max(0, process.memoryUsage().heapUsed - heapBefore),
          derivedBytes: source.derivedBytes,
        });
      }
      engine.dispose();
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    scale,
    selectionRule: "Fuse full text, then trigram, then hybrid",
    selectedEngine: "trigram-v1",
    selectedLimit: 30,
    results,
  };
}

class MemoryCorpus implements HistorySearchCorpusSource {
  private derived: unknown = null;
  derivedBytes = 0;
  private readonly snapshot: HistoryCatalogSnapshot;

  constructor(private readonly items: ClipboardItem[]) {
    this.snapshot = {
      schemaVersion: 2,
      revision: 1,
      mediaRevision: 0,
      entries: items.map((item) => createHistoryCatalogEntry(item)),
    };
  }

  async getCatalogSnapshot() {
    return this.snapshot;
  }

  async *streamTextPayloads(): AsyncIterable<HistorySearchPayload> {
    for (const item of this.items) {
      if (item.type !== "image") yield { id: item.id, text: item.content };
    }
  }

  async getDerivedIndex() {
    return this.derived;
  }

  async putDerivedIndex(_engineVersion: string, value: unknown) {
    this.derived = value;
    this.derivedBytes = Buffer.byteLength(JSON.stringify(value));
  }
}

function makeTextItems(prefix: string, count: number, length: number): ClipboardItem[] {
  return Array.from({ length: count }, (_, index) => {
    const marker = index % 3 === 0
      ? "benchmark needle"
      : index % 3 === 1
        ? "https://example.com/docs"
        : "const mapped = values.map(value => value.id)";
    const padding = deterministicText(index, Math.max(0, length - marker.length - 1));
    const insertion = index % 3 === 0 ? 0 : index % 3 === 1 ? Math.floor(padding.length / 2) : padding.length;
    return {
      id: `${prefix}-${index}`,
      timestamp: count - index,
      type: index % 7 === 0 ? "code" : "text",
      content: `${padding.slice(0, insertion)} ${marker}${padding.slice(insertion)}`,
      isPinned: index % 101 === 0,
      source: "extension",
      sourceContext: { domain: "example.com", pageTitle: `Fixture ${index}` },
    };
  });
}

function makeImageItems(count: number): ClipboardItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `image-${index}`,
    timestamp: index,
    type: "image",
    content: `data:image/png;base64,${"A".repeat(256 * 1024)}`,
    isPinned: false,
    source: "extension",
  }));
}

function deterministicText(seed: number, length: number): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz 0123456789";
  let state = (seed + 1) * 2_654_435_761;
  let output = "";
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    output += alphabet[state % alphabet.length];
  }
  return output;
}

function scaled(count: number, scale: number): number {
  return Math.max(1, Math.round(count * scale));
}

if (process.argv.includes("--run")) {
  const scaleArgument = process.argv.find((argument) => argument.startsWith("--scale="));
  const scale = scaleArgument ? Number(scaleArgument.slice("--scale=".length)) : 1;
  runHistorySearchBenchmark(Number.isFinite(scale) ? scale : 1)
    .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
      process.exitCode = 1;
    });
}
