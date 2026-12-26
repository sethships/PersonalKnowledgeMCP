/**
 * Unit tests for LocalFolderUpdateCoordinator (T3.2 acceptance).
 *
 * @module tests/services/local-folder-update-coordinator
 */

/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */

import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test";
import { mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { LocalFolderUpdateCoordinator } from "../../src/services/local-folder-update-coordinator.js";
import { LocalFolderChangeDetector } from "../../src/services/local-folder-change-detector.js";
import { FileManifestStoreImpl } from "../../src/services/file-manifest-store.js";
import { IncrementalUpdatePipeline } from "../../src/services/incremental-update-pipeline.js";
import { FileChunker } from "../../src/ingestion/file-chunker.js";
import type { EmbeddingProvider } from "../../src/providers/index.js";
import type { ChromaStorageClient } from "../../src/storage/index.js";
import pino from "pino";
import type { RepositoryInfo, RepositoryMetadataService } from "../../src/repositories/types.js";
import type { UpdateResult } from "../../src/services/incremental-update-types.js";
import { initializeLogger, resetLogger } from "../../src/logging/index.js";

function makeRepo(name: string, localPath: string): RepositoryInfo {
  return {
    name,
    source: "local-folder",
    url: null,
    localPath,
    collectionName: `repo_${name}`,
    fileCount: 0,
    chunkCount: 0,
    lastIndexedAt: new Date().toISOString(),
    indexDurationMs: 0,
    status: "ready",
    branch: "(local-folder)",
    includeExtensions: [".ts"],
    excludePatterns: [],
  };
}

function emptyUpdateResult(): UpdateResult {
  return {
    stats: {
      filesAdded: 0,
      filesModified: 0,
      filesDeleted: 0,
      chunksUpserted: 0,
      chunksDeleted: 0,
      durationMs: 0,
    },
    errors: [],
    filterStats: {
      totalChanges: 0,
      eligibleChanges: 0,
      filteredChanges: 0,
      skippedChanges: 0,
    },
  };
}

interface MockMetadataService extends RepositoryMetadataService {
  current: RepositoryInfo | null;
  saved: RepositoryInfo[];
}

function makeMetadataService(initial: RepositoryInfo | null): MockMetadataService {
  const svc = {
    current: initial,
    saved: [] as RepositoryInfo[],
    listRepositories: mock(async () => (initial ? [initial] : [])),
    getRepository: mock(async (name: string) =>
      svc.current && svc.current.name === name ? svc.current : null
    ),
    updateRepository: mock(async (info: RepositoryInfo) => {
      svc.current = info;
      svc.saved.push(info);
    }),
    removeRepository: mock(async () => {
      svc.current = null;
    }),
  } as unknown as MockMetadataService;
  return svc;
}

/** Real pipeline over in-memory stubs, in which one embedding call fails. */
function makeFlakyPipeline(failingCall: number): IncrementalUpdatePipeline {
  let calls = 0;
  return new IncrementalUpdatePipeline(
    new FileChunker(),
    {
      providerId: "test",
      modelId: "test",
      dimensions: 1,
      generateEmbeddings: async (texts: string[]) => {
        if (++calls === failingCall) throw new Error("connection reset");
        return texts.map(() => [0.1]);
      },
    } as unknown as EmbeddingProvider,
    {
      deleteDocumentsByFilePrefix: async () => 1,
      upsertDocuments: async () => {},
    } as unknown as ChromaStorageClient,
    pino({ level: "silent" })
  );
}

describe("LocalFolderUpdateCoordinator", () => {
  let testDir: string;
  let dataDir: string;
  let store: FileManifestStoreImpl;

  beforeEach(async () => {
    initializeLogger({ level: "silent", format: "json" });
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    testDir = join(import.meta.dir, "..", "..", "test-temp", `lfuc-${stamp}`);
    dataDir = join(import.meta.dir, "..", "..", "test-temp", `lfuc-data-${stamp}`);
    await mkdir(testDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    FileManifestStoreImpl.resetInstance();
    store = FileManifestStoreImpl.getInstance(dataDir);
  });

  afterEach(async () => {
    FileManifestStoreImpl.resetInstance();
    await rm(testDir, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
    resetLogger();
  });

  it("returns drift_detected when localPath is missing", async () => {
    const repo = makeRepo("driftRepo", join(testDir, "missing"));
    const metadata = makeMetadataService(repo);
    const pipeline = {
      processChanges: mock(async () => emptyUpdateResult()),
    } as unknown as IncrementalUpdatePipeline;
    const detector = new LocalFolderChangeDetector(store);
    const coord = new LocalFolderUpdateCoordinator(metadata, pipeline, detector, store);

    const result = await coord.updateRepository("driftRepo");

    expect(result.status).toBe("drift_detected");
    expect(pipeline.processChanges).not.toHaveBeenCalled();
  });

  it("returns no_changes when there is nothing to update", async () => {
    await writeFile(join(testDir, "a.ts"), "x");
    const repo = makeRepo("noChange", testDir);
    // Pre-seed manifest matching the current state so detector returns [].
    const detector = new LocalFolderChangeDetector(store);
    const initial = await detector.detect(repo);
    await store.saveManifest(repo.name, {
      version: "1.0",
      repository: repo.name,
      generatedAt: new Date().toISOString(),
      files: initial.nextManifestFiles,
    });

    const metadata = makeMetadataService(repo);
    const pipeline = {
      processChanges: mock(async () => emptyUpdateResult()),
    } as unknown as IncrementalUpdatePipeline;
    const coord = new LocalFolderUpdateCoordinator(metadata, pipeline, detector, store);

    const result = await coord.updateRepository("noChange");
    expect(result.status).toBe("no_changes");
    expect(pipeline.processChanges).not.toHaveBeenCalled();
  });

  it("runs the pipeline and rewrites the manifest on a successful update", async () => {
    await writeFile(join(testDir, "a.ts"), "v1");
    const repo = makeRepo("happy", testDir);
    const detector = new LocalFolderChangeDetector(store);

    // Seed manifest reflecting v1.
    const seed = await detector.detect(repo);
    await store.saveManifest(repo.name, {
      version: "1.0",
      repository: repo.name,
      generatedAt: new Date(Date.now() - 60_000).toISOString(),
      files: seed.nextManifestFiles,
    });

    // Modify file → next detect() returns one modified change.
    await writeFile(join(testDir, "a.ts"), "v2-bigger");

    const metadata = makeMetadataService(repo);
    const pipeline = {
      processChanges: mock(async () => ({
        stats: {
          filesAdded: 0,
          filesModified: 1,
          filesDeleted: 0,
          chunksUpserted: 2,
          chunksDeleted: 1,
          durationMs: 12,
        },
        errors: [],
        filterStats: {
          totalChanges: 1,
          eligibleChanges: 1,
          filteredChanges: 1,
          skippedChanges: 0,
        },
      })),
    } as unknown as IncrementalUpdatePipeline;
    const coord = new LocalFolderUpdateCoordinator(metadata, pipeline, detector, store);

    const result = await coord.updateRepository("happy");

    expect(result.status).toBe("updated");
    expect(result.stats.filesModified).toBe(1);
    expect(pipeline.processChanges).toHaveBeenCalledTimes(1);

    // Manifest was rewritten — should now reflect the v2 content.
    const persisted = await store.loadManifest(repo.name);
    expect(persisted.files["a.ts"]?.sizeBytes).toBeGreaterThan(2);

    // History entry appended with local-<isoDate> markers.
    const final = metadata.saved[metadata.saved.length - 1];
    expect(final?.updateHistory?.length ?? 0).toBeGreaterThan(0);
    const hist = final?.updateHistory?.[0];
    expect(hist?.previousCommit.startsWith("local-")).toBe(true);
    expect(hist?.newCommit.startsWith("local-")).toBe(true);
    expect(final?.incrementalUpdateCount).toBe(1);
  });

  it("does NOT rewrite the manifest when the pipeline fully fails", async () => {
    await writeFile(join(testDir, "a.ts"), "v1");
    const repo = makeRepo("fail", testDir);
    const detector = new LocalFolderChangeDetector(store);

    const seed = await detector.detect(repo);
    const seedManifest = {
      version: "1.0" as const,
      repository: repo.name,
      generatedAt: new Date().toISOString(),
      files: seed.nextManifestFiles,
    };
    await store.saveManifest(repo.name, seedManifest);

    // Modify file so detector emits a change.
    await writeFile(join(testDir, "a.ts"), "v2-bigger");

    const metadata = makeMetadataService(repo);
    const pipeline = {
      processChanges: mock(async () => ({
        stats: {
          filesAdded: 0,
          filesModified: 0,
          filesDeleted: 0,
          chunksUpserted: 0,
          chunksDeleted: 0,
          durationMs: 5,
        },
        // Pipeline reports an error and zero successful processing → "failed".
        errors: [{ path: "a.ts", error: "boom" }],
        filterStats: {
          totalChanges: 1,
          eligibleChanges: 1,
          filteredChanges: 1,
          skippedChanges: 0,
        },
      })),
    } as unknown as IncrementalUpdatePipeline;
    const coord = new LocalFolderUpdateCoordinator(metadata, pipeline, detector, store);

    const result = await coord.updateRepository("fail");
    expect(result.status).toBe("failed");

    // Manifest should still be the seed — old fingerprint preserved so the
    // next attempt sees the same diff and can retry.
    const persisted = await store.loadManifest(repo.name);
    expect(persisted.generatedAt).toBe(seedManifest.generatedAt);
  });

  // Modified, deleted, upserted, error count
  it.each([
    ["the run failed", "failed", 0, 0, 0, 1, false],
    ["no chunks were stored", "updated", 2, 0, 0, 1, false],
    ["the update succeeded", "updated", 1, 0, 1, 0, true],
    ["only deletions succeeded", "updated", 0, 2, 0, 1, true],
  ] as const)(
    "advances lastIncrementalUpdateAt only when the index advanced: %s (#605)",
    async (_case, status, filesModified, filesDeleted, chunksUpserted, errors, advances) => {
      await writeFile(join(testDir, "a.ts"), "v1");
      const previous = "2025-01-01T00:00:00.000Z";
      const metadata = makeMetadataService({
        ...makeRepo("stamp", testDir),
        lastIncrementalUpdateAt: previous,
      });
      const pipeline = {
        processChanges: mock(async () => ({
          ...emptyUpdateResult(),
          stats: { ...emptyUpdateResult().stats, filesModified, filesDeleted, chunksUpserted },
          errors: Array.from({ length: errors }, () => ({ path: "a.ts", error: "boom" })),
        })),
      } as unknown as IncrementalUpdatePipeline;
      const coord = new LocalFolderUpdateCoordinator(
        metadata,
        pipeline,
        new LocalFolderChangeDetector(store),
        store
      );

      const result = await coord.updateRepository("stamp");

      expect(result.status).toBe(status);
      expect(metadata.current?.lastIncrementalUpdateAt !== previous).toBe(advances);
    }
  );

  it("preserves prior fingerprint for files the pipeline reported errors on (partial success)", async () => {
    // Three files modified on disk; pipeline succeeds on two (count=2) and errors
    // on one. With errors < processed, historyStatus is "partial" → manifest IS
    // rewritten. The errored file's prior fingerprint must be carried forward
    // so the next update sees its diff and retries it. Without the fix the
    // manifest would advance past the unprocessed file and silently lose the
    // index update.
    await writeFile(join(testDir, "ok1.ts"), "v1");
    await writeFile(join(testDir, "ok2.ts"), "v1");
    await writeFile(join(testDir, "bad.ts"), "v1");
    const repo = makeRepo("partial", testDir);
    const detector = new LocalFolderChangeDetector(store);

    const seed = await detector.detect(repo);
    await store.saveManifest(repo.name, {
      version: "1.0",
      repository: repo.name,
      generatedAt: new Date().toISOString(),
      files: seed.nextManifestFiles,
    });
    const seededBad = seed.nextManifestFiles["bad.ts"]!;
    const seededOk1 = seed.nextManifestFiles["ok1.ts"]!;

    await writeFile(join(testDir, "ok1.ts"), "v2-bigger");
    await writeFile(join(testDir, "ok2.ts"), "v2-bigger");
    await writeFile(join(testDir, "bad.ts"), "v2-also-bigger");

    const metadata = makeMetadataService(repo);
    const pipeline = {
      processChanges: mock(async () => ({
        stats: {
          filesAdded: 0,
          filesModified: 2, // ok1 + ok2 succeeded
          filesDeleted: 0,
          chunksUpserted: 2,
          chunksDeleted: 0,
          durationMs: 5,
        },
        errors: [{ path: "bad.ts", error: "transient embedding failure" }],
        filterStats: {
          totalChanges: 3,
          eligibleChanges: 3,
          filteredChanges: 3,
          skippedChanges: 0,
        },
      })),
    } as unknown as IncrementalUpdatePipeline;
    const coord = new LocalFolderUpdateCoordinator(metadata, pipeline, detector, store);

    const result = await coord.updateRepository("partial");
    expect(result.status).toBe("updated"); // partial-success surfaces as "updated"

    const persisted = await store.loadManifest(repo.name);
    // ok1.ts advanced — sha differs from seed.
    expect(persisted.files["ok1.ts"]?.sha256).not.toBe(seededOk1.sha256);
    // bad.ts kept its prior fingerprint so the next update will see the diff.
    expect(persisted.files["bad.ts"]?.sha256).toBe(seededBad.sha256);
    expect(persisted.files["bad.ts"]?.sizeBytes).toBe(seededBad.sizeBytes);
    expect(persisted.files["bad.ts"]?.mtimeMs).toBe(seededBad.mtimeMs);
  });

  // Lines per file, embedding call that fails, number of files that must be retried.
  // 1700 lines make about 70 chunks, so two such files span two batches of 100:
  // the second batch holds chunks of one file only. Which file that is depends
  // on the directory walk order of the platform, so only the count is asserted.
  it.each([
    ["the only batch", 1, 1, 2],
    ["a later batch", 1700, 2, 1],
  ] as const)(
    "retries the files of a failed embedding batch on the next run: %s (#605)",
    async (_case, lines, failingCall, expectedRetries) => {
      const write = (name: string, version: string): Promise<void> =>
        writeFile(
          join(testDir, name),
          Array.from(
            { length: lines },
            (_, i) =>
              `export const ${version}${i} = "padding-padding-padding-padding-padding-${i}";`
          ).join("\n")
        );
      await write("a.ts", "old");
      await write("b.ts", "old");
      const repo = makeRepo("batchFailure", testDir);
      const detector = new LocalFolderChangeDetector(store);
      const seed = await detector.detect(repo);
      await store.saveManifest(
        repo.name,
        detector.buildNextManifest(repo.name, seed.nextManifestFiles)
      );
      await write("a.ts", "changed");
      await write("b.ts", "changed");

      const coord = new LocalFolderUpdateCoordinator(
        makeMetadataService(repo),
        makeFlakyPipeline(failingCall),
        detector,
        store
      );
      const pendingFiles = async (): Promise<string[]> =>
        (await detector.detect(repo)).changes.map((change) => change.path).sort();

      const first = await coord.updateRepository(repo.name);
      expect(first.errors).toHaveLength(1);
      expect(await pendingFiles()).toHaveLength(expectedRetries);

      const second = await coord.updateRepository(repo.name);
      expect(second.errors).toHaveLength(0);
      expect(second.stats.filesModified).toBe(expectedRetries);
      expect(await pendingFiles()).toEqual([]);
    }
  );

  // New files, and the status of the run in which their only batch fails
  it.each([
    ["failed", ["new1.ts"]],
    ["updated", ["new1.ts", "new2.ts", "new3.ts"]],
  ] as const)(
    "counts each file once when a %s run is retried (#605)",
    async (firstStatus, newFiles) => {
      await writeFile(join(testDir, "keep.ts"), "export const keep = 1;");
      await writeFile(join(testDir, "gone.ts"), "export const gone = 1;");
      const repo = {
        ...makeRepo("fileCount", testDir),
        fileCount: 2,
        excludePatterns: ["skipped/**"],
      };
      const detector = new LocalFolderChangeDetector(store);
      const seed = await detector.detect(repo);
      await store.saveManifest(
        repo.name,
        detector.buildNextManifest(repo.name, seed.nextManifestFiles)
      );
      for (const name of newFiles) {
        await writeFile(join(testDir, name), "export const added = 1;");
      }
      // Never indexed, so it must not be counted
      await mkdir(join(testDir, "skipped"));
      await writeFile(join(testDir, "skipped", "x.ts"), "export const x = 1;");

      const metadata = makeMetadataService(repo);
      const coord = new LocalFolderUpdateCoordinator(
        metadata,
        makeFlakyPipeline(1),
        detector,
        store
      );

      const first = await coord.updateRepository(repo.name);
      expect(first.status).toBe(firstStatus);
      expect(metadata.current?.fileCount).toBe(2);

      await rm(join(testDir, "gone.ts"));
      const second = await coord.updateRepository(repo.name);
      expect(second.errors).toHaveLength(0);
      // keep.ts and the new files; gone.ts was deleted
      expect(metadata.current?.fileCount).toBe(1 + newFiles.length);
    }
  );

  it("refuses to run for a repository whose source is not local-folder", async () => {
    const repo = { ...makeRepo("wrongSource", testDir), source: "git-remote" as const };
    const metadata = makeMetadataService(repo);
    const pipeline = {
      processChanges: mock(async () => emptyUpdateResult()),
    } as unknown as IncrementalUpdatePipeline;
    const coord = new LocalFolderUpdateCoordinator(metadata, pipeline);

    const result = await coord.updateRepository("wrongSource");
    expect(result.status).toBe("failed");
    expect(result.errors[0]?.error).toContain("not 'local-folder'");
    expect(pipeline.processChanges).not.toHaveBeenCalled();
  });

  it("throws ConcurrentUpdateError when updateInProgress is already true", async () => {
    // Repo metadata is seeded with an active update flag; the coordinator's
    // pre-check at the top of updateRepository must reject before touching the
    // pipeline. PR #573 review TEST-2 (concurrent-update guard).
    const repo: RepositoryInfo = {
      ...makeRepo("locked", testDir),
      updateInProgress: true,
      updateStartedAt: new Date(Date.now() - 60_000).toISOString(),
    };
    const metadata = makeMetadataService(repo);
    const pipeline = {
      processChanges: mock(async () => emptyUpdateResult()),
    } as unknown as IncrementalUpdatePipeline;
    const detector = new LocalFolderChangeDetector(store);
    const coord = new LocalFolderUpdateCoordinator(metadata, pipeline, detector, store);

    let caught: unknown;
    try {
      await coord.updateRepository("locked");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect((caught as Error).message).toMatch(/already in progress/i);
    expect(pipeline.processChanges).not.toHaveBeenCalled();
  });

  it("reclaims a stale in-progress lock instead of refusing forever", async () => {
    // The flag is a lease, not a permanent lock. A hard kill (or a run that
    // hangs indefinitely on a storage call) leaves it set, and there is no MCP
    // tool to clear it, so without takeover the repository can never update
    // again. Past the lease the coordinator logs and continues.
    await writeFile(join(testDir, "a.ts"), "export const a = 1;\n");
    const repo: RepositoryInfo = {
      ...makeRepo("staleLock", testDir),
      updateInProgress: true,
      updateStartedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    };
    const metadata = makeMetadataService(repo);
    const pipeline = {
      processChanges: mock(async () => emptyUpdateResult()),
    } as unknown as IncrementalUpdatePipeline;
    const detector = new LocalFolderChangeDetector(store);
    const coord = new LocalFolderUpdateCoordinator(metadata, pipeline, detector, store);

    const result = await coord.updateRepository("staleLock");

    expect(result.status).not.toBe("failed");
    expect(pipeline.processChanges).toHaveBeenCalled();
  });

  it("does not overwrite metadata written by a run that reclaimed the lease", async () => {
    // Run A loads its snapshot, then run B takes over the lease mid-flight
    // (possible now the lock is a lease). A's final metadata is spread from a
    // snapshot taken at A's start, so committing it would discard everything B
    // recorded. A must abandon the write, and must not release B's lock.
    await writeFile(join(testDir, "a.ts"), "export const a = 1;\n");
    const repo = makeRepo("leaseTakeover", testDir);
    const metadata = makeMetadataService(repo);
    const pipeline = {
      processChanges: mock(async () => {
        // Simulate run B reclaiming the lease while run A is inside the pipeline.
        metadata.current = {
          ...(metadata.current as RepositoryInfo),
          updateStartedAt: "2099-01-01T00:00:00.000Z",
          chunkCount: 4242,
        };
        return emptyUpdateResult();
      }),
    } as unknown as IncrementalUpdatePipeline;
    const detector = new LocalFolderChangeDetector(store);
    const coord = new LocalFolderUpdateCoordinator(metadata, pipeline, detector, store);

    await coord.updateRepository("leaseTakeover");

    expect(metadata.current?.chunkCount).toBe(4242);
    expect(metadata.current?.updateStartedAt).toBe("2099-01-01T00:00:00.000Z");
    // B's lock must still be held: A may not release a lock it no longer owns.
    expect(metadata.current?.updateInProgress).toBe(true);
  });

  it("does not overwrite a reclaimed lease on the no-changes path", async () => {
    // Same gap as above, on the early return: that branch also commits a
    // snapshot taken at run A's start, and also clears the lock. Run B reclaims
    // while change detection runs, so A must leave both alone.
    const repo = makeRepo("leaseTakeoverNoChanges", testDir);
    const metadata = makeMetadataService(repo);
    const pipeline = {
      processChanges: mock(async () => emptyUpdateResult()),
    } as unknown as IncrementalUpdatePipeline;
    const detector = {
      detect: mock(async () => {
        metadata.current = {
          ...(metadata.current as RepositoryInfo),
          updateStartedAt: "2099-01-01T00:00:00.000Z",
          chunkCount: 4242,
        };
        return { changes: [], nextManifestFiles: [] };
      }),
    } as unknown as LocalFolderChangeDetector;
    const coord = new LocalFolderUpdateCoordinator(metadata, pipeline, detector, store);

    const result = await coord.updateRepository("leaseTakeoverNoChanges");

    expect(result.status).toBe("no_changes");
    expect(metadata.current?.chunkCount).toBe(4242);
    expect(metadata.current?.updateStartedAt).toBe("2099-01-01T00:00:00.000Z");
    expect(metadata.current?.updateInProgress).toBe(true);
  });
});
