/**
 * Tests for IncrementalUpdatePipeline service
 *
 * @module tests/services/incremental-update-pipeline
 */

/* eslint-disable @typescript-eslint/unbound-method */

import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test";
import { EmbeddingQuotaExceededError } from "../../src/providers/errors.js";
import { join } from "node:path";
import { mkdir, writeFile, rm } from "node:fs/promises";
import pino from "pino";
import { IncrementalUpdatePipeline } from "../../src/services/incremental-update-pipeline.js";
import { FileChunker } from "../../src/ingestion/file-chunker.js";
import { initializeLogger, resetLogger } from "../../src/logging/index.js";
import type { EmbeddingProvider } from "../../src/providers/index.js";
import type { ChromaStorageClient } from "../../src/storage/index.js";
import type { FileChange, UpdateOptions } from "../../src/services/incremental-update-types.js";
import type { GraphIngestionService } from "../../src/graph/ingestion/GraphIngestionService.js";
import { UpdateDimensionMismatchError } from "../../src/services/incremental-update-coordinator-errors.js";

describe("IncrementalUpdatePipeline", () => {
  let pipeline: IncrementalUpdatePipeline;
  let mockEmbeddingProvider: EmbeddingProvider;
  let mockStorageClient: ChromaStorageClient;
  let fileChunker: FileChunker;
  let logger: pino.Logger;
  let testDir: string;

  beforeEach(async () => {
    // Initialize logger for tests
    initializeLogger({ level: "silent", format: "json" });

    // Create test directory
    testDir = join(import.meta.dir, "..", "..", "test-temp", `test-${Date.now()}`);
    await mkdir(testDir, { recursive: true });

    // Create real FileChunker
    fileChunker = new FileChunker();

    // Create mock embedding provider
    mockEmbeddingProvider = {
      providerId: "test-provider",
      modelId: "test-model",
      dimensions: 1536,
      generateEmbedding: mock(async (_text: string) => new Array(1536).fill(0.1) as number[]),
      generateEmbeddings: mock(async (texts: string[]) =>
        texts.map(() => new Array(1536).fill(0.1) as number[])
      ),
      healthCheck: mock(async () => true),
      getCapabilities: () => ({
        maxBatchSize: 100,
        maxTokensPerText: 8191,
        supportsGPU: false,
        requiresNetwork: false,
        estimatedLatencyMs: 10,
      }),
    };

    // Create mock storage client
    mockStorageClient = {
      deleteDocumentsByFilePrefix: mock(async (_collection, _repo, _path) => 5),
      upsertDocuments: mock(async (_collection, _documents) => {}),
    } as unknown as ChromaStorageClient;

    // Create logger (silent in tests)
    logger = pino({ level: "silent" });

    // Create pipeline
    pipeline = new IncrementalUpdatePipeline(
      fileChunker,
      mockEmbeddingProvider,
      mockStorageClient,
      logger
    );
  });

  afterEach(async () => {
    // Clean up test directory (guard against undefined if beforeEach failed)
    if (testDir) {
      await rm(testDir, { recursive: true, force: true });
    }

    // Reset logger for next test
    resetLogger();
  });

  describe("processChanges", () => {
    const baseOptions: UpdateOptions = {
      repository: "test-repo",
      localPath: "",
      collectionName: "test_collection",
      includeExtensions: [".ts", ".js", ".md"],
      excludePatterns: ["node_modules/**", "dist/**"],
    };

    it("should handle empty change list gracefully", async () => {
      const result = await pipeline.processChanges([], baseOptions);

      expect(result.stats.filesAdded).toBe(0);
      expect(result.stats.filesModified).toBe(0);
      expect(result.stats.filesDeleted).toBe(0);
      expect(result.stats.chunksUpserted).toBe(0);
      expect(result.stats.chunksDeleted).toBe(0);
      expect(result.errors).toHaveLength(0);
      expect(result.stats.durationMs).toBeGreaterThanOrEqual(0);

      // FilterStats should be all zeros for empty changes
      expect(result.filterStats).toBeDefined();
      expect(result.filterStats.totalChanges).toBe(0);
      expect(result.filterStats.eligibleChanges).toBe(0);
      expect(result.filterStats.filteredChanges).toBe(0);
      expect(result.filterStats.skippedChanges).toBe(0);
    });

    it("should process added files", async () => {
      // Create test file
      const testFile = "src/test.ts";
      const testFilePath = join(testDir, testFile);
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(
        testFilePath,
        "export function hello() {\n  console.log('Hello, world!');\n}\n"
      );

      const changes: FileChange[] = [{ path: testFile, status: "added" }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      expect(result.stats.filesAdded).toBe(1);
      expect(result.stats.filesModified).toBe(0);
      expect(result.stats.filesDeleted).toBe(0);
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);
      expect(result.errors).toHaveLength(0);

      // FilterStats: 1 total, 1 eligible (.ts), 1 filtered, 0 skipped
      expect(result.filterStats.totalChanges).toBe(1);
      expect(result.filterStats.eligibleChanges).toBe(1);
      expect(result.filterStats.filteredChanges).toBe(1);
      expect(result.filterStats.skippedChanges).toBe(0);

      // Verify embedding provider was called
      expect(mockEmbeddingProvider.generateEmbeddings).toHaveBeenCalled();

      // Verify storage client was called
      expect(mockStorageClient.upsertDocuments).toHaveBeenCalled();
    });

    it("should process modified files", async () => {
      // Create test file
      const testFile = "src/modified.ts";
      const testFilePath = join(testDir, testFile);
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(
        testFilePath,
        "export function updated() {\n  return 'updated content';\n}\n"
      );

      const changes: FileChange[] = [{ path: testFile, status: "modified" }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      expect(result.stats.filesModified).toBe(1);
      expect(result.stats.filesAdded).toBe(0);
      expect(result.stats.filesDeleted).toBe(0);
      expect(result.stats.chunksDeleted).toBe(5); // Mock returns 5
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);
      expect(result.errors).toHaveLength(0);

      // Verify old chunks were deleted
      expect(mockStorageClient.deleteDocumentsByFilePrefix).toHaveBeenCalledWith(
        "test_collection",
        "test-repo",
        testFile
      );

      // Verify new chunks were upserted
      expect(mockStorageClient.upsertDocuments).toHaveBeenCalled();
    });

    it("should process deleted files", async () => {
      const changes: FileChange[] = [{ path: "src/deleted.ts", status: "deleted" }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      expect(result.stats.filesDeleted).toBe(1);
      expect(result.stats.filesAdded).toBe(0);
      expect(result.stats.filesModified).toBe(0);
      expect(result.stats.chunksDeleted).toBe(5); // Mock returns 5
      expect(result.stats.chunksUpserted).toBe(0);
      expect(result.errors).toHaveLength(0);

      // Verify chunks were deleted
      expect(mockStorageClient.deleteDocumentsByFilePrefix).toHaveBeenCalledWith(
        "test_collection",
        "test-repo",
        "src/deleted.ts"
      );

      // Verify no upsert was called for deleted files
      expect(mockStorageClient.upsertDocuments).not.toHaveBeenCalled();
    });

    it("should process renamed files", async () => {
      // Create test file at new location
      const newPath = "src/renamed-new.ts";
      const oldPath = "src/renamed-old.ts";
      const testFilePath = join(testDir, newPath);
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(
        testFilePath,
        "export function renamed() {\n  return 'renamed content';\n}\n"
      );

      const changes: FileChange[] = [
        {
          path: newPath,
          status: "renamed",
          previousPath: oldPath,
        },
      ];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      expect(result.stats.filesModified).toBe(1); // Rename counts as modification
      expect(result.stats.filesAdded).toBe(0);
      expect(result.stats.filesDeleted).toBe(0);
      expect(result.stats.chunksDeleted).toBe(5); // Old path chunks deleted
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);
      expect(result.errors).toHaveLength(0);

      // Verify old path chunks were deleted
      expect(mockStorageClient.deleteDocumentsByFilePrefix).toHaveBeenCalledWith(
        "test_collection",
        "test-repo",
        oldPath
      );

      // Verify new chunks were upserted
      expect(mockStorageClient.upsertDocuments).toHaveBeenCalled();
    });

    it("should filter files by extension", async () => {
      // Create files with different extensions
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/included.ts"), "export const x = 1;");
      await writeFile(join(testDir, "src/excluded.py"), "print('hello')");

      const changes: FileChange[] = [
        { path: "src/included.ts", status: "added" },
        { path: "src/excluded.py", status: "added" },
      ];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      // Only .ts file should be processed (includeExtensions is [".ts", ".js", ".md"])
      expect(result.stats.filesAdded).toBe(1);
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);
      expect(result.errors).toHaveLength(0);

      // FilterStats: .py is in DEFAULT_EXTENSIONS so eligible=2, but filtered=1 due to includeExtensions
      expect(result.filterStats.totalChanges).toBe(2);
      expect(result.filterStats.eligibleChanges).toBe(2); // Both .ts and .py are in DEFAULT_EXTENSIONS
      expect(result.filterStats.filteredChanges).toBe(1); // Only .ts passes includeExtensions
      expect(result.filterStats.skippedChanges).toBe(1);
    });

    it("should filter files by exclusion patterns", async () => {
      // Create files in different directories
      await mkdir(join(testDir, "src"), { recursive: true });
      await mkdir(join(testDir, "node_modules"), { recursive: true });
      await writeFile(join(testDir, "src/included.ts"), "export const x = 1;");
      await writeFile(join(testDir, "node_modules/excluded.ts"), "export const y = 2;");

      const changes: FileChange[] = [
        { path: "src/included.ts", status: "added" },
        { path: "node_modules/excluded.ts", status: "added" },
      ];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      // Only src file should be processed
      expect(result.stats.filesAdded).toBe(1);
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);
      expect(result.errors).toHaveLength(0);
    });

    it("should handle all files filtered out", async () => {
      const changes: FileChange[] = [
        { path: "node_modules/package.py", status: "added" },
        { path: "dist/bundle.ts", status: "added" },
      ];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      expect(result.stats.filesAdded).toBe(0);
      expect(result.stats.chunksUpserted).toBe(0);
      expect(result.stats.chunksDeleted).toBe(0);
      expect(result.errors).toHaveLength(0);

      // FilterStats: node_modules/package.py excluded by pattern, dist/bundle.ts excluded by pattern
      // Both are in DEFAULT_EXTENSIONS but excluded by patterns
      expect(result.filterStats.totalChanges).toBe(2);
      expect(result.filterStats.eligibleChanges).toBe(0); // Both excluded by patterns
      expect(result.filterStats.filteredChanges).toBe(0);
      expect(result.filterStats.skippedChanges).toBe(2);
    });

    it("should batch embeddings correctly", async () => {
      // Create a file that will generate multiple chunks
      const largeContent = Array(200)
        .fill(0)
        .map((_, i) => `export function func${i}() { return ${i}; }`)
        .join("\n");

      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/large.ts"), largeContent);

      const changes: FileChange[] = [{ path: "src/large.ts", status: "added" }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      expect(result.stats.filesAdded).toBe(1);
      expect(result.stats.chunksUpserted).toBeGreaterThan(1);

      // Verify embeddings were generated in batches
      expect(mockEmbeddingProvider.generateEmbeddings).toHaveBeenCalled();
    });

    it("should continue after file read error", async () => {
      // Create only one of two files
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/exists.ts"), "export const x = 1;");

      const changes: FileChange[] = [
        { path: "src/exists.ts", status: "added" },
        { path: "src/missing.ts", status: "added" }, // This file doesn't exist
      ];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      // One file succeeded, one failed
      expect(result.stats.filesAdded).toBe(1);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.path).toBe("src/missing.ts");
      // Error message varies by platform: "ENOENT" (Windows) or "No such file or directory" (Linux)
      expect(result.errors[0]?.error).toMatch(/ENOENT|No such file or directory/);
    });

    it("should handle renamed file with missing previousPath", async () => {
      const changes: FileChange[] = [
        {
          path: "src/renamed.ts",
          status: "renamed",
          // Missing previousPath - should cause error
        },
      ];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.path).toBe("src/renamed.ts");
      expect(result.errors[0]?.error).toContain("previousPath");
    });

    it("should handle mixed change types in single batch", async () => {
      // Create test files
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/added.ts"), "export const a = 1;");
      await writeFile(join(testDir, "src/modified.ts"), "export const m = 2;");
      await writeFile(join(testDir, "src/renamed.ts"), "export const r = 3;");

      const changes: FileChange[] = [
        { path: "src/added.ts", status: "added" },
        { path: "src/modified.ts", status: "modified" },
        { path: "src/deleted.ts", status: "deleted" },
        { path: "src/renamed.ts", status: "renamed", previousPath: "src/old.ts" },
      ];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      expect(result.stats.filesAdded).toBe(1);
      expect(result.stats.filesModified).toBe(2); // modified + renamed
      expect(result.stats.filesDeleted).toBe(1);
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);
      expect(result.stats.chunksDeleted).toBeGreaterThan(0);

      // Verify correct number of delete calls (modified + deleted + renamed)
      expect(mockStorageClient.deleteDocumentsByFilePrefix).toHaveBeenCalledTimes(3);
    });

    it("should handle empty file (no chunks)", async () => {
      // Create empty file
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/empty.ts"), "");

      const changes: FileChange[] = [{ path: "src/empty.ts", status: "added" }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      expect(result.stats.filesAdded).toBe(1);
      expect(result.stats.chunksUpserted).toBe(0); // Empty file produces no chunks
      expect(result.errors).toHaveLength(0);
    });

    it("should validate UpdateResult structure", async () => {
      const result = await pipeline.processChanges([], baseOptions);

      // Verify result structure
      expect(result).toHaveProperty("stats");
      expect(result).toHaveProperty("errors");
      expect(result).toHaveProperty("filterStats");
      expect(result.stats).toHaveProperty("filesAdded");
      expect(result.stats).toHaveProperty("filesModified");
      expect(result.stats).toHaveProperty("filesDeleted");
      expect(result.stats).toHaveProperty("chunksUpserted");
      expect(result.stats).toHaveProperty("chunksDeleted");
      expect(result.stats).toHaveProperty("durationMs");
      expect(Array.isArray(result.errors)).toBe(true);
      expect(result.filterStats).toHaveProperty("totalChanges");
      expect(result.filterStats).toHaveProperty("eligibleChanges");
      expect(result.filterStats).toHaveProperty("filteredChanges");
      expect(result.filterStats).toHaveProperty("skippedChanges");
    });

    it("should fall back to DEFAULT_EXTENSIONS when includeExtensions is empty", async () => {
      // Create test files with default-supported extensions
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/app.ts"), "export const x = 1;");
      await writeFile(join(testDir, "src/util.py"), "x = 1");

      const changes: FileChange[] = [
        { path: "src/app.ts", status: "added" },
        { path: "src/util.py", status: "added" },
      ];

      // Empty includeExtensions simulates the bug: repositories store [] in metadata
      const options: UpdateOptions = {
        ...baseOptions,
        localPath: testDir,
        includeExtensions: [],
      };

      const result = await pipeline.processChanges(changes, options);

      // Both .ts and .py are in DEFAULT_EXTENSIONS, so both should be processed
      expect(result.stats.filesAdded).toBe(2);
      expect(result.errors).toHaveLength(0);
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);
    });

    it("should filter non-default extensions even when falling back to defaults", async () => {
      // Create test files - one with default extension, one without
      await mkdir(join(testDir, "src"), { recursive: true });
      await mkdir(join(testDir, "assets"), { recursive: true });
      await writeFile(join(testDir, "src/app.ts"), "export const x = 1;");
      await writeFile(join(testDir, "assets/image.svg"), "<svg></svg>");

      const changes: FileChange[] = [
        { path: "src/app.ts", status: "added" },
        { path: "assets/image.svg", status: "added" },
      ];

      const options: UpdateOptions = {
        ...baseOptions,
        localPath: testDir,
        includeExtensions: [], // Empty - triggers fallback
      };

      const result = await pipeline.processChanges(changes, options);

      // .ts is in defaults but .svg is not - only .ts should be processed
      expect(result.stats.filesAdded).toBe(1);
      expect(result.errors).toHaveLength(0);
    });

    it("should use explicit includeExtensions when provided (not empty)", async () => {
      // Create test files
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/app.ts"), "export const x = 1;");
      await writeFile(join(testDir, "src/util.py"), "x = 1");

      const changes: FileChange[] = [
        { path: "src/app.ts", status: "added" },
        { path: "src/util.py", status: "added" },
      ];

      // Explicit extensions: only .ts, NOT .py
      const options: UpdateOptions = {
        ...baseOptions,
        localPath: testDir,
        includeExtensions: [".ts"],
      };

      const result = await pipeline.processChanges(changes, options);

      // Only .ts should be processed
      expect(result.stats.filesAdded).toBe(1);
      expect(result.errors).toHaveLength(0);
    });

    it("should count eligible files using DEFAULT_EXTENSIONS (not repo extensions)", async () => {
      // Mix of DEFAULT_EXTENSIONS files and non-default extension files
      await mkdir(join(testDir, "src"), { recursive: true });
      await mkdir(join(testDir, "assets"), { recursive: true });
      await writeFile(join(testDir, "src/app.ts"), "export const x = 1;");
      await writeFile(join(testDir, "src/util.py"), "x = 1");
      await writeFile(join(testDir, "assets/logo.svg"), "<svg></svg>");

      const changes: FileChange[] = [
        { path: "src/app.ts", status: "added" },
        { path: "src/util.py", status: "added" },
        { path: "assets/logo.svg", status: "added" }, // .svg not in DEFAULT_EXTENSIONS
      ];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      // eligibleChanges uses DEFAULT_EXTENSIONS: .ts and .py are eligible, .svg is not
      expect(result.filterStats.totalChanges).toBe(3);
      expect(result.filterStats.eligibleChanges).toBe(2); // .ts and .py
      // filteredChanges uses includeExtensions [".ts", ".js", ".md"]: only .ts
      expect(result.filterStats.filteredChanges).toBe(1);
      expect(result.filterStats.skippedChanges).toBe(2);
    });

    it("should report eligibleChanges=0 for non-indexable files only", async () => {
      // All files have extensions NOT in DEFAULT_EXTENSIONS
      const changes: FileChange[] = [
        { path: "assets/logo.svg", status: "added" },
        { path: "assets/photo.bmp", status: "added" },
      ];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      expect(result.filterStats.totalChanges).toBe(2);
      expect(result.filterStats.eligibleChanges).toBe(0);
      expect(result.filterStats.filteredChanges).toBe(0);
      expect(result.filterStats.skippedChanges).toBe(2);
    });
  });

  describe("partial failure handling", () => {
    const baseOptions: UpdateOptions = {
      repository: "test-repo",
      localPath: "",
      collectionName: "test_collection",
      includeExtensions: [".ts", ".js", ".md"],
      excludePatterns: ["node_modules/**", "dist/**"],
    };

    it("should collect all errors from multiple file failures", async () => {
      // No files created - all will fail with ENOENT
      const changes: FileChange[] = [
        { path: "src/missing1.ts", status: "added" },
        { path: "src/missing2.ts", status: "added" },
        { path: "src/missing3.ts", status: "added" },
      ];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      // All three files should have errors
      expect(result.errors).toHaveLength(3);
      expect(result.errors.map((e) => e.path)).toContain("src/missing1.ts");
      expect(result.errors.map((e) => e.path)).toContain("src/missing2.ts");
      expect(result.errors.map((e) => e.path)).toContain("src/missing3.ts");

      // Stats should reflect no successful processing
      expect(result.stats.filesAdded).toBe(0);
      expect(result.stats.chunksUpserted).toBe(0);
    });

    it("should process successful files even when others fail", async () => {
      // Create only some of the files
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/success1.ts"), "export const a = 1;");
      await writeFile(join(testDir, "src/success2.ts"), "export const b = 2;");

      const changes: FileChange[] = [
        { path: "src/success1.ts", status: "added" },
        { path: "src/missing.ts", status: "added" }, // This will fail
        { path: "src/success2.ts", status: "added" },
      ];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      // Two files succeeded, one failed
      expect(result.stats.filesAdded).toBe(2);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.path).toBe("src/missing.ts");
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);
    });

    it("should include descriptive error messages in errors array", async () => {
      const changes: FileChange[] = [{ path: "src/nonexistent.ts", status: "added" }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toHaveProperty("path", "src/nonexistent.ts");
      expect(result.errors[0]).toHaveProperty("error");
      // Error message should be descriptive (ENOENT or similar)
      expect(result.errors[0]?.error).toMatch(/ENOENT|No such file/);
    });

    it("should handle mixed success and failure across change types", async () => {
      // Create some files, leave others missing
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/added-success.ts"), "export const x = 1;");
      await writeFile(join(testDir, "src/modified-success.ts"), "export const y = 2;");
      // src/added-fail.ts is intentionally not created
      // src/renamed-success.ts will have a valid previousPath
      await writeFile(join(testDir, "src/renamed-success.ts"), "export const z = 3;");

      const changes: FileChange[] = [
        { path: "src/added-success.ts", status: "added" },
        { path: "src/added-fail.ts", status: "added" }, // File doesn't exist
        { path: "src/modified-success.ts", status: "modified" },
        { path: "src/deleted.ts", status: "deleted" }, // Deletes always succeed
        { path: "src/renamed-success.ts", status: "renamed", previousPath: "src/old.ts" },
        { path: "src/renamed-fail.ts", status: "renamed" }, // Missing previousPath
      ];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      // Verify successes
      expect(result.stats.filesAdded).toBe(1); // added-success
      expect(result.stats.filesModified).toBe(2); // modified-success + renamed-success
      expect(result.stats.filesDeleted).toBe(1); // deleted
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);

      // Verify failures are collected with correct paths
      expect(result.errors).toHaveLength(2);
      const errorPaths = result.errors.map((e) => e.path);
      expect(errorPaths).toContain("src/added-fail.ts");
      expect(errorPaths).toContain("src/renamed-fail.ts");
    });

    it("should return stats with durationMs even when all files fail", async () => {
      const changes: FileChange[] = [
        { path: "src/fail1.ts", status: "added" },
        { path: "src/fail2.ts", status: "added" },
      ];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      // All files failed
      expect(result.errors).toHaveLength(2);
      expect(result.stats.filesAdded).toBe(0);

      // But duration should still be tracked
      expect(result.stats.durationMs).toBeGreaterThanOrEqual(0);
    });

    it("should handle embedding provider failure gracefully", async () => {
      // Create a file that will be processed
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/test.ts"), "export const x = 1;");

      // Make embedding provider throw an error
      mockEmbeddingProvider.generateEmbeddings = mock(async () => {
        throw new Error("OpenAI API rate limit exceeded");
      });

      const changes: FileChange[] = [{ path: "src/test.ts", status: "added" }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      // File was "added" in stats but embedding failed
      expect(result.stats.filesAdded).toBe(1);
      // Error should be captured (per-batch since issue #589)
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.path).toBe("(embedding batch 1/1)");
      expect(result.errors[0]?.error).toContain("rate limit");
      expect(result.stats.chunksUpserted).toBe(0);
    });

    it("should isolate embedding failures per batch (issue #589)", async () => {
      // Generate enough chunks for two embedding batches (>100 chunks total).
      // FileChunker caps a single file at MAX_CHUNKS_PER_FILE (100), so use two
      // files. Each line is ~85 chars (~22 estimated tokens); 500-token chunks
      // give ~70 chunks per 1700-line file → ~140 chunks across both files.
      await mkdir(join(testDir, "src"), { recursive: true });
      const makeLines = (tag: string): string =>
        Array.from(
          { length: 1700 },
          (_, i) => `export const ${tag}${i} = "padding-padding-padding-padding-padding-${i}";`
        ).join("\n");
      await writeFile(join(testDir, "src/big1.ts"), makeLines("alpha"));
      await writeFile(join(testDir, "src/big2.ts"), makeLines("beta"));

      // First embedding call fails (e.g., oversized input rejected by the API),
      // subsequent calls succeed.
      let call = 0;
      mockEmbeddingProvider.generateEmbeddings = mock(async (texts: string[]) => {
        call++;
        if (call === 1) {
          throw new Error("Invalid 'input[8]': maximum input length is 8192 tokens.");
        }
        return texts.map(() => new Array(1536).fill(0.1) as number[]);
      });

      const changes: FileChange[] = [
        { path: "src/big1.ts", status: "added" },
        { path: "src/big2.ts", status: "added" },
      ];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      // More than one batch must have been attempted
      expect(call).toBeGreaterThan(1);

      // Exactly one batch failed; its error is recorded with batch context
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.path).toMatch(/^\(embedding batch 1\/\d+\)$/);
      expect(result.errors[0]?.error).toContain("maximum input length");

      // Remaining batches were still embedded and stored
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);
      expect(mockStorageClient.upsertDocuments).toHaveBeenCalled();
    });

    it("should stop after the first non-retryable provider error (issue #595)", async () => {
      // Same two-batch setup as the #589 isolation test above.
      await mkdir(join(testDir, "src"), { recursive: true });
      const makeLines = (tag: string): string =>
        Array.from(
          { length: 1700 },
          (_, i) => `export const ${tag}${i} = "padding-padding-padding-padding-padding-${i}";`
        ).join("\n");
      await writeFile(join(testDir, "src/big1.ts"), makeLines("alpha"));
      await writeFile(join(testDir, "src/big2.ts"), makeLines("beta"));

      let call = 0;
      mockEmbeddingProvider.generateEmbeddings = mock(async () => {
        call++;
        throw new EmbeddingQuotaExceededError("OpenAI quota exceeded (insufficient_quota)");
      });

      const changes: FileChange[] = [
        { path: "src/big1.ts", status: "added" },
        { path: "src/big2.ts", status: "added" },
      ];
      // Only the first batch is attempted and the error propagates so the
      // coordinator cannot classify the run as partial and advance the SHA.
      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(
        pipeline.processChanges(changes, { ...baseOptions, localPath: testDir })
      ).rejects.toThrow(EmbeddingQuotaExceededError);
      expect(call).toBe(1);
    });

    it("should skip oversized chunks instead of failing the batch (issue #589)", async () => {
      // A single-line file produces a single chunk regardless of size (line-based
      // chunking cannot split it), far above the embedding input limit.
      await mkdir(join(testDir, "src"), { recursive: true });
      const giantLine = `export const blob = "${"a".repeat(30000)}";`;
      await writeFile(join(testDir, "src/minified.ts"), giantLine);
      await writeFile(join(testDir, "src/normal.ts"), "export const ok = 1;");

      const changes: FileChange[] = [
        { path: "src/minified.ts", status: "added" },
        { path: "src/normal.ts", status: "added" },
      ];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      // The oversized chunk is skipped with a per-chunk error
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.path).toBe("src/minified.ts");
      expect(result.errors[0]?.error).toContain("exceeds embedding input limit");

      // The skip is surfaced in the stats (issue #589, review L1)
      expect(result.stats.chunksSkipped).toBe(1);

      // The normal file's chunk was still embedded and stored
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);

      // The oversized content was never sent to the embedding provider
      const sentTexts = (
        mockEmbeddingProvider.generateEmbeddings as ReturnType<typeof mock>
      ).mock.calls.flatMap((c) => c[0] as string[]);
      for (const text of sentTexts) {
        expect(text.length).toBeLessThan(24000);
      }
    });

    it("derives the embedding ceiling from CHUNK_MAX_TOKENS so a raised chunk size is not skipped (issue #589)", async () => {
      // Regression for review M1: the per-chunk skip ceiling must scale with the
      // operator's CHUNK_MAX_TOKENS override. With the historical hard-coded
      // 6000 ceiling, raising CHUNK_MAX_TOKENS above 6000 would skip every chunk
      // — valid config becomes total data loss. A ~26,000-char single line is
      // ~6,500 estimated tokens (chars/4): above the old 6000 ceiling but below
      // the derived 8000 ceiling (min(8000, max(6000, 7000 * 2))).
      const savedChunkMaxTokens = process.env["CHUNK_MAX_TOKENS"];
      process.env["CHUNK_MAX_TOKENS"] = "7000";
      try {
        // The shared beforeEach instances were built WITHOUT the env var, so
        // construct fresh ones that pick up the override.
        const envFileChunker = new FileChunker();
        const envPipeline = new IncrementalUpdatePipeline(
          envFileChunker,
          mockEmbeddingProvider,
          mockStorageClient,
          logger
        );

        await mkdir(join(testDir, "src"), { recursive: true });
        // ~26,000 chars on one line → ~6,500 estimated tokens, one chunk
        // (line-based chunking cannot split a single line).
        const bigLine = `export const blob = "${"a".repeat(26000)}";`;
        await writeFile(join(testDir, "src/bigline.ts"), bigLine);

        const changes: FileChange[] = [{ path: "src/bigline.ts", status: "added" }];
        const options: UpdateOptions = { ...baseOptions, localPath: testDir };

        const result = await envPipeline.processChanges(changes, options);

        // Chunk was embedded and stored, not skipped.
        expect(result.errors).toHaveLength(0);
        expect(result.stats.chunksSkipped).toBe(0);
        expect(result.stats.chunksUpserted).toBeGreaterThan(0);
        expect(mockStorageClient.upsertDocuments).toHaveBeenCalled();
      } finally {
        if (savedChunkMaxTokens === undefined) {
          delete process.env["CHUNK_MAX_TOKENS"];
        } else {
          process.env["CHUNK_MAX_TOKENS"] = savedChunkMaxTokens;
        }
      }
    });
  });

  describe("per-repository provider resolution (issue #591)", () => {
    const baseOptions: UpdateOptions = {
      repository: "test-repo",
      localPath: "",
      collectionName: "test_collection",
      includeExtensions: [".ts", ".js", ".md"],
      excludePatterns: ["node_modules/**", "dist/**"],
    };

    /** Build a fake provider with identity fields and call tracking. */
    function fakeProvider(
      providerId: string,
      modelId: string,
      dimensions: number
    ): EmbeddingProvider {
      return {
        providerId,
        modelId,
        dimensions,
        generateEmbedding: mock(async () => new Array(dimensions).fill(0.1) as number[]),
        generateEmbeddings: mock(async (texts: string[]) =>
          texts.map(() => new Array(dimensions).fill(0.1) as number[])
        ),
        healthCheck: mock(async () => true),
        getCapabilities: () => ({
          maxBatchSize: 100,
          maxTokensPerText: 8191,
          supportsGPU: false,
          requiresNetwork: false,
          estimatedLatencyMs: 1,
        }),
      };
    }

    it("embeds with the provider from collection metadata, not the default", async () => {
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/a.ts"), "export const a = 1;");

      const repoProvider = fakeProvider("transformersjs", "Xenova/all-MiniLM-L6-v2", 384);
      const resolver = {
        resolve: mock(() => repoProvider),
      };
      mockStorageClient.getCollectionEmbeddingMetadata = mock(async () => ({
        provider: "transformersjs",
        model: "Xenova/all-MiniLM-L6-v2",
        dimensions: 384,
      }));

      const resolvingPipeline = new IncrementalUpdatePipeline(
        fileChunker,
        mockEmbeddingProvider,
        mockStorageClient,
        logger,
        undefined,
        undefined,
        undefined,
        resolver as unknown as ConstructorParameters<typeof IncrementalUpdatePipeline>[7]
      );

      const result = await resolvingPipeline.processChanges(
        [{ path: "src/a.ts", status: "added" }],
        { ...baseOptions, localPath: testDir }
      );

      expect(result.errors).toHaveLength(0);
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);
      // Resolver consulted with the collection's metadata
      expect(resolver.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "transformersjs", dimensions: 384 })
      );
      // The repository provider embedded the chunks; the default did not
      expect(repoProvider.generateEmbeddings).toHaveBeenCalled();
      expect(mockEmbeddingProvider.generateEmbeddings).not.toHaveBeenCalled();
    });

    it("falls back to options.repoEmbedding when the collection has no metadata", async () => {
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/b.ts"), "export const b = 2;");

      const repoProvider = fakeProvider("ollama", "nomic-embed-text", 768);
      const resolver = { resolve: mock(() => repoProvider) };
      mockStorageClient.getCollectionEmbeddingMetadata = mock(async () => null);

      const resolvingPipeline = new IncrementalUpdatePipeline(
        fileChunker,
        mockEmbeddingProvider,
        mockStorageClient,
        logger,
        undefined,
        undefined,
        undefined,
        resolver as unknown as ConstructorParameters<typeof IncrementalUpdatePipeline>[7]
      );

      const result = await resolvingPipeline.processChanges(
        [{ path: "src/b.ts", status: "added" }],
        {
          ...baseOptions,
          localPath: testDir,
          repoEmbedding: { provider: "ollama", model: "nomic-embed-text", dimensions: 768 },
        }
      );

      expect(result.errors).toHaveLength(0);
      expect(resolver.resolve).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "ollama" })
      );
      expect(repoProvider.generateEmbeddings).toHaveBeenCalled();
      expect(mockEmbeddingProvider.generateEmbeddings).not.toHaveBeenCalled();
    });

    it("uses the default provider when neither collection nor repo metadata name one", async () => {
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/c.ts"), "export const c = 3;");

      const resolver = { resolve: mock(() => fakeProvider("x", "y", 1)) };
      mockStorageClient.getCollectionEmbeddingMetadata = mock(async () => null);

      const resolvingPipeline = new IncrementalUpdatePipeline(
        fileChunker,
        mockEmbeddingProvider,
        mockStorageClient,
        logger,
        undefined,
        undefined,
        undefined,
        resolver as unknown as ConstructorParameters<typeof IncrementalUpdatePipeline>[7]
      );

      const result = await resolvingPipeline.processChanges(
        [{ path: "src/c.ts", status: "added" }],
        { ...baseOptions, localPath: testDir }
      );

      expect(result.errors).toHaveLength(0);
      expect(resolver.resolve).not.toHaveBeenCalled();
      expect(mockEmbeddingProvider.generateEmbeddings).toHaveBeenCalled();
    });

    it("fails fast on dimension mismatch BEFORE deleting any chunks", async () => {
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/d.ts"), "export const d = 4;");

      // Collection is 384-dim but no resolver is wired, so the 1536-dim
      // default would be used — the destructive pre-#591 scenario. The
      // pipeline must throw before processModifiedFile deletes old chunks.
      mockStorageClient.getCollectionEmbeddingMetadata = mock(async () => ({
        provider: "transformersjs",
        model: "Xenova/all-MiniLM-L6-v2",
        dimensions: 384,
      }));

      const noResolverPipeline = new IncrementalUpdatePipeline(
        fileChunker,
        mockEmbeddingProvider, // 1536-dim default
        mockStorageClient,
        logger
      );

      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(
        noResolverPipeline.processChanges([{ path: "src/d.ts", status: "modified" }], {
          ...baseOptions,
          localPath: testDir,
        })
      ).rejects.toThrow(UpdateDimensionMismatchError);

      // Nothing was deleted and nothing was embedded
      expect(mockStorageClient.deleteDocumentsByFilePrefix).not.toHaveBeenCalled();
      expect(mockEmbeddingProvider.generateEmbeddings).not.toHaveBeenCalled();
    });

    it("falls back to repoEmbedding dimensions for the guard when metadata read fails", async () => {
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/e.ts"), "export const e = 5;");

      // getCollectionEmbeddingMetadata throws (transient ChromaDB error) so
      // collectionMeta stays null. Without the repoEmbedding fallback the guard
      // would be skipped and per-file deletes would run with the mismatched
      // 1536-dim default (the #591 destructive sequence). The guard must instead
      // derive its expected dimensions from options.repoEmbedding (384) and fail
      // fast before any delete.
      mockStorageClient.getCollectionEmbeddingMetadata = mock(async () => {
        throw new Error("ChromaDB unavailable");
      });

      const noResolverPipeline = new IncrementalUpdatePipeline(
        fileChunker,
        mockEmbeddingProvider, // 1536-dim default
        mockStorageClient,
        logger
      );

      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(
        noResolverPipeline.processChanges([{ path: "src/e.ts", status: "modified" }], {
          ...baseOptions,
          localPath: testDir,
          repoEmbedding: {
            provider: "transformersjs",
            model: "Xenova/all-MiniLM-L6-v2",
            dimensions: 384,
          },
        })
      ).rejects.toThrow(UpdateDimensionMismatchError);

      // The guard tripped before processModifiedFile could delete old chunks
      expect(mockStorageClient.deleteDocumentsByFilePrefix).not.toHaveBeenCalled();
      expect(mockEmbeddingProvider.generateEmbeddings).not.toHaveBeenCalled();
    });

    it("does not consult collection metadata for delete-only updates", async () => {
      const metadataMock = mock(async () => null);
      mockStorageClient.getCollectionEmbeddingMetadata = metadataMock;

      const result = await pipeline.processChanges([{ path: "src/gone.ts", status: "deleted" }], {
        ...baseOptions,
        localPath: testDir,
      });

      expect(result.stats.filesDeleted).toBe(1);
      expect(metadataMock).not.toHaveBeenCalled();
    });
  });

  describe("graph integration", () => {
    let mockGraphService: {
      ingestFile: ReturnType<typeof mock>;
      deleteFileData: ReturnType<typeof mock>;
    };
    let pipelineWithGraph: IncrementalUpdatePipeline;

    const baseOptions: UpdateOptions = {
      repository: "test-repo",
      localPath: "",
      collectionName: "test_collection",
      includeExtensions: [".ts", ".js", ".md"],
      excludePatterns: ["node_modules/**", "dist/**"],
    };

    beforeEach(() => {
      // Create mock graph ingestion service
      mockGraphService = {
        ingestFile: mock(async () => ({
          filePath: "test.ts",
          success: true,
          nodesCreated: 5,
          relationshipsCreated: 8,
          errors: [],
        })),
        deleteFileData: mock(async () => ({
          nodesDeleted: 3,
          relationshipsDeleted: 4,
          success: true,
        })),
      };

      // Create pipeline with graph service
      pipelineWithGraph = new IncrementalUpdatePipeline(
        fileChunker,
        mockEmbeddingProvider,
        mockStorageClient,
        logger,
        mockGraphService as unknown as GraphIngestionService
      );
    });

    it("should call ingestFile for added TypeScript files", async () => {
      // Create test file
      const testFile = "src/test.ts";
      const testFilePath = join(testDir, testFile);
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(testFilePath, "export function hello() { return 'hello'; }");

      const changes: FileChange[] = [{ path: testFile, status: "added" }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipelineWithGraph.processChanges(changes, options);

      expect(result.stats.filesAdded).toBe(1);
      expect(mockGraphService.ingestFile).toHaveBeenCalledTimes(1);
      expect(result.stats.graph).toBeDefined();
      expect(result.stats.graph?.graphNodesCreated).toBe(5);
      expect(result.stats.graph?.graphRelationshipsCreated).toBe(8);
      expect(result.stats.graph?.graphFilesProcessed).toBe(1);
    });

    it("should call deleteFileData then ingestFile for modified files", async () => {
      // Create test file
      const testFile = "src/modified.ts";
      const testFilePath = join(testDir, testFile);
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(testFilePath, "export function updated() { return 'updated'; }");

      const changes: FileChange[] = [{ path: testFile, status: "modified" }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipelineWithGraph.processChanges(changes, options);

      expect(result.stats.filesModified).toBe(1);
      // Should delete then ingest
      expect(mockGraphService.deleteFileData).toHaveBeenCalledTimes(1);
      expect(mockGraphService.ingestFile).toHaveBeenCalledTimes(1);
      expect(result.stats.graph?.graphNodesDeleted).toBe(3);
      expect(result.stats.graph?.graphNodesCreated).toBe(5);
    });

    it("should call deleteFileData for deleted files", async () => {
      const changes: FileChange[] = [{ path: "src/deleted.ts", status: "deleted" }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipelineWithGraph.processChanges(changes, options);

      expect(result.stats.filesDeleted).toBe(1);
      expect(mockGraphService.deleteFileData).toHaveBeenCalledTimes(1);
      expect(mockGraphService.ingestFile).not.toHaveBeenCalled();
      expect(result.stats.graph?.graphNodesDeleted).toBe(3);
      expect(result.stats.graph?.graphRelationshipsDeleted).toBe(4);
    });

    it("should call deleteFileData for old path and ingestFile for new path on rename", async () => {
      // Create test file at new location
      const newPath = "src/renamed-new.ts";
      const oldPath = "src/renamed-old.ts";
      const testFilePath = join(testDir, newPath);
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(testFilePath, "export function renamed() { return 'renamed'; }");

      const changes: FileChange[] = [{ path: newPath, status: "renamed", previousPath: oldPath }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipelineWithGraph.processChanges(changes, options);

      expect(result.stats.filesModified).toBe(1);
      // Should delete old path then ingest new path
      expect(mockGraphService.deleteFileData).toHaveBeenCalledTimes(1);
      expect(mockGraphService.deleteFileData).toHaveBeenCalledWith("test-repo", oldPath);
      expect(mockGraphService.ingestFile).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["a skipped extension", "src/old.bak"],
      ["an excluded folder", "dist/old.ts"],
    ])("should delete the old path when a file is renamed to %s (#605)", async (_case, path) => {
      const changes: FileChange[] = [{ path, status: "renamed", previousPath: "src/old.ts" }];

      const result = await pipelineWithGraph.processChanges(changes, {
        ...baseOptions,
        localPath: testDir,
      });

      expect(result.errors).toHaveLength(0);
      expect(result.stats.filesDeleted).toBe(1);
      expect(result.filterStats.filteredChanges).toBe(1);
      expect(result.filterStats.skippedChanges).toBe(0);
      expect(mockStorageClient.deleteDocumentsByFilePrefix).toHaveBeenCalledWith(
        "test_collection",
        "test-repo",
        "src/old.ts"
      );
      expect(mockGraphService.deleteFileData).toHaveBeenCalledWith("test-repo", "src/old.ts");
      expect(mockGraphService.ingestFile).not.toHaveBeenCalled();
    });

    it("should ingest the new path when a file is renamed into the indexable set (#605)", async () => {
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(join(testDir, "src/new.ts"), "export const n = 1;");

      const result = await pipelineWithGraph.processChanges(
        [{ path: "src/new.ts", status: "renamed", previousPath: "src/new.bak" }],
        { ...baseOptions, localPath: testDir }
      );

      expect(result.stats.filesModified).toBe(1);
      expect(result.stats.chunksUpserted).toBe(1);
      expect(mockGraphService.ingestFile).toHaveBeenCalledTimes(1);
    });

    it("should skip non-TypeScript files for graph processing", async () => {
      // Create markdown file (not supported for entity extraction)
      const testFile = "docs/README.md";
      const testFilePath = join(testDir, testFile);
      await mkdir(join(testDir, "docs"), { recursive: true });
      await writeFile(testFilePath, "# README\n\nThis is documentation.");

      const changes: FileChange[] = [{ path: testFile, status: "added" }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipelineWithGraph.processChanges(changes, options);

      expect(result.stats.filesAdded).toBe(1);
      // Markdown files should be skipped for graph (not supported)
      expect(mockGraphService.ingestFile).not.toHaveBeenCalled();
      expect(result.stats.graph?.graphFilesSkipped).toBe(1);
      expect(result.stats.graph?.graphFilesProcessed).toBe(0);
    });

    it("should continue processing if graph update fails", async () => {
      // Create test file
      const testFile = "src/test.ts";
      const testFilePath = join(testDir, testFile);
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(testFilePath, "export function hello() { return 'hello'; }");

      // Make graph service throw an error
      mockGraphService.ingestFile = mock(async () => {
        throw new Error("Neo4j connection failed");
      });

      const changes: FileChange[] = [{ path: testFile, status: "added" }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipelineWithGraph.processChanges(changes, options);

      // ChromaDB processing should still succeed
      expect(result.stats.filesAdded).toBe(1);
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);

      // Graph error should be recorded but not block processing
      expect(result.stats.graph?.graphErrors).toHaveLength(1);
      expect(result.stats.graph?.graphErrors[0]?.path).toBe(testFile);
      expect(result.stats.graph?.graphErrors[0]?.error).toContain("Neo4j connection failed");
      expect(result.stats.graph?.graphErrors[0]?.operation).toBe("ingest");
    });

    it("should work normally without graph service (backward compatibility)", async () => {
      // Create test file
      const testFile = "src/test.ts";
      const testFilePath = join(testDir, testFile);
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(testFilePath, "export function hello() { return 'hello'; }");

      // Use original pipeline without graph service
      const changes: FileChange[] = [{ path: testFile, status: "added" }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipeline.processChanges(changes, options);

      expect(result.stats.filesAdded).toBe(1);
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);
      // No graph stats should be present
      expect(result.stats.graph).toBeUndefined();
    });

    it("should record graph errors without blocking ChromaDB updates", async () => {
      // Create test file
      const testFile = "src/test.ts";
      const testFilePath = join(testDir, testFile);
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(testFilePath, "export function hello() { return 'hello'; }");

      // Make ingestFile return failure (but not throw)
      mockGraphService.ingestFile = mock(async () => ({
        filePath: testFile,
        success: false,
        nodesCreated: 0,
        relationshipsCreated: 0,
        errors: [{ type: "file_error", message: "Parse error in file" }],
      }));

      const changes: FileChange[] = [{ path: testFile, status: "added" }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipelineWithGraph.processChanges(changes, options);

      // ChromaDB processing should still succeed
      expect(result.stats.filesAdded).toBe(1);
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);

      // Graph error should be recorded
      expect(result.stats.graph?.graphErrors).toHaveLength(1);
      expect(result.stats.graph?.graphErrors[0]?.operation).toBe("ingest");
    });

    it("should continue with ingest even if graph deletion fails for modified files", async () => {
      // Create test file
      const testFile = "src/modified.ts";
      const testFilePath = join(testDir, testFile);
      await mkdir(join(testDir, "src"), { recursive: true });
      await writeFile(testFilePath, "export function updated() { return 'updated'; }");

      // Make deleteFileData return failure (but not throw)
      mockGraphService.deleteFileData = mock(async () => ({
        nodesDeleted: 0,
        relationshipsDeleted: 0,
        success: false,
      }));

      const changes: FileChange[] = [{ path: testFile, status: "modified" }];
      const options: UpdateOptions = { ...baseOptions, localPath: testDir };

      const result = await pipelineWithGraph.processChanges(changes, options);

      // ChromaDB processing should still succeed
      expect(result.stats.filesModified).toBe(1);
      expect(result.stats.chunksUpserted).toBeGreaterThan(0);

      // Graph deletion error should be recorded
      expect(result.stats.graph?.graphErrors).toHaveLength(1);
      expect(result.stats.graph?.graphErrors[0]?.path).toBe(testFile);
      expect(result.stats.graph?.graphErrors[0]?.operation).toBe("delete");
      expect(result.stats.graph?.graphErrors[0]?.error).toContain("Graph deletion failed");

      // Ingest SHOULD still be called - better to have potentially duplicate
      // data than lose new data entirely. The delete and ingest are separate
      // operations in processModifiedFile, so delete failure doesn't prevent ingest.
      expect(mockGraphService.ingestFile).toHaveBeenCalledTimes(1);
    });
  });

  describe("document file routing", () => {
    const baseOptions: UpdateOptions = {
      repository: "test-repo",
      localPath: "",
      collectionName: "test_collection",
      includeExtensions: [".ts", ".pdf", ".docx", ".md"],
      excludePatterns: ["node_modules/**"],
    };

    it("should route PDF files through document pipeline when detector and chunker are provided", async () => {
      const pdfContent = "Sample PDF text content";
      const pdfFile = "docs/report.pdf";
      const absoluteDir = join(testDir, "docs");
      await mkdir(absoluteDir, { recursive: true });
      await writeFile(join(testDir, pdfFile), pdfContent);

      const mockExtractor = {
        extract: mock(async () => ({
          content: pdfContent,
          metadata: {
            title: "Test Report",
            author: "Test Author",
            pageCount: 1,
            pages: [{ pageNumber: 1, content: pdfContent }],
          },
        })),
      };

      const mockDetector = {
        isDocument: mock((path: string) => path.endsWith(".pdf")),
        detect: mock(() => "pdf" as const),
        getExtractor: mock(() => mockExtractor),
      };

      const mockChunker = {
        chunkDocument: mock((_extractionResult: unknown, relativePath: string, repo: string) => [
          {
            content: pdfContent,
            startLine: 1,
            endLine: 1,
            filePath: relativePath,
            id: `${repo}:${relativePath}:0`,
            repository: repo,
            chunkIndex: 0,
            totalChunks: 1,
            metadata: {
              extension: ".pdf",
              language: "unknown",
              fileSizeBytes: pdfContent.length,
              contentHash: "abc123",
              fileModifiedAt: new Date(),
              documentType: "pdf",
              pageNumber: 1,
              sectionHeading: undefined,
              documentTitle: "Test Report",
              documentAuthor: "Test Author",
            },
          },
        ]),
      };

      const docPipeline = new IncrementalUpdatePipeline(
        fileChunker,
        mockEmbeddingProvider,
        mockStorageClient,
        logger,
        undefined, // no graph service
        mockDetector as never,
        mockChunker as never
      );

      const changes: FileChange[] = [{ path: pdfFile, status: "added" }];
      const options = { ...baseOptions, localPath: testDir };
      const result = await docPipeline.processChanges(changes, options);

      expect(result.stats.filesAdded).toBe(1);
      expect(result.errors).toHaveLength(0);
      expect(mockDetector.isDocument).toHaveBeenCalledWith(pdfFile);
      expect(mockExtractor.extract).toHaveBeenCalledTimes(1);
      expect(mockChunker.chunkDocument).toHaveBeenCalledTimes(1);

      // Verify embeddings were generated and stored
      expect(mockEmbeddingProvider.generateEmbeddings).toHaveBeenCalledTimes(1);
      expect(mockStorageClient.upsertDocuments).toHaveBeenCalledTimes(1);

      // Verify document metadata is included in stored documents
      const upsertCall = (mockStorageClient.upsertDocuments as ReturnType<typeof mock>).mock
        .calls[0] as [string, Array<{ metadata: Record<string, unknown> }>];
      const storedDoc = upsertCall[1][0]!;
      expect(storedDoc.metadata["document_type"]).toBe("pdf");
      expect(storedDoc.metadata["document_title"]).toBe("Test Report");
      expect(storedDoc.metadata["document_author"]).toBe("Test Author");
      expect(storedDoc.metadata["page_number"]).toBe(1);
    });

    it("should route code files through FileChunker even when document pipeline is available", async () => {
      const tsContent = 'export const hello = "world";';
      const tsFile = "src/hello.ts";
      const srcDir = join(testDir, "src");
      await mkdir(srcDir, { recursive: true });
      await writeFile(join(testDir, tsFile), tsContent);

      const mockDetector = {
        isDocument: mock(() => false),
        detect: mock(() => "unknown" as const),
        getExtractor: mock(() => null),
      };

      const mockChunker = {
        chunkDocument: mock(() => []),
      };

      const docPipeline = new IncrementalUpdatePipeline(
        fileChunker,
        mockEmbeddingProvider,
        mockStorageClient,
        logger,
        undefined,
        mockDetector as never,
        mockChunker as never
      );

      const changes: FileChange[] = [{ path: tsFile, status: "added" }];
      const options = { ...baseOptions, localPath: testDir };
      const result = await docPipeline.processChanges(changes, options);

      expect(result.stats.filesAdded).toBe(1);
      expect(mockDetector.isDocument).toHaveBeenCalledWith(tsFile);
      // Document chunker should NOT be called for code files
      expect(mockChunker.chunkDocument).not.toHaveBeenCalled();
      // FileChunker path should have produced chunks (via embedAndStore)
      expect(mockEmbeddingProvider.generateEmbeddings).toHaveBeenCalledTimes(1);
    });

    it("should fall back to FileChunker when document dependencies are not provided", async () => {
      // Pipeline without document deps (backward compatibility)
      const plainPipeline = new IncrementalUpdatePipeline(
        fileChunker,
        mockEmbeddingProvider,
        mockStorageClient,
        logger
      );

      const mdContent = "# Hello\n\nSome markdown content";
      const mdFile = "docs/readme.md";
      const docsDir = join(testDir, "docs");
      await mkdir(docsDir, { recursive: true });
      await writeFile(join(testDir, mdFile), mdContent);

      const changes: FileChange[] = [{ path: mdFile, status: "added" }];
      const options = { ...baseOptions, localPath: testDir };
      const result = await plainPipeline.processChanges(changes, options);

      // Should still process the file via FileChunker (no error)
      expect(result.stats.filesAdded).toBe(1);
      expect(result.errors).toHaveLength(0);
      expect(mockEmbeddingProvider.generateEmbeddings).toHaveBeenCalledTimes(1);
    });

    it("should handle modified document files correctly", async () => {
      const docxContent = "Updated document content";
      const docxFile = "docs/report.docx";
      const docsDir = join(testDir, "docs");
      await mkdir(docsDir, { recursive: true });
      await writeFile(join(testDir, docxFile), docxContent);

      const mockExtractor = {
        extract: mock(async () => ({
          content: docxContent,
          metadata: {
            title: "Report",
            pageCount: 1,
            pages: [{ pageNumber: 1, content: docxContent }],
          },
        })),
      };

      const mockDetector = {
        isDocument: mock((path: string) => path.endsWith(".docx")),
        detect: mock(() => "docx" as const),
        getExtractor: mock(() => mockExtractor),
      };

      const mockDocChunker = {
        chunkDocument: mock((_result: unknown, relativePath: string, repo: string) => [
          {
            content: docxContent,
            startLine: 1,
            endLine: 1,
            filePath: relativePath,
            id: `${repo}:${relativePath}:0`,
            repository: repo,
            chunkIndex: 0,
            totalChunks: 1,
            metadata: {
              extension: ".docx",
              language: "unknown",
              fileSizeBytes: docxContent.length,
              contentHash: "def456",
              fileModifiedAt: new Date(),
              documentType: "docx",
            },
          },
        ]),
      };

      const docPipeline = new IncrementalUpdatePipeline(
        fileChunker,
        mockEmbeddingProvider,
        mockStorageClient,
        logger,
        undefined,
        mockDetector as never,
        mockDocChunker as never
      );

      const changes: FileChange[] = [{ path: docxFile, status: "modified" }];
      const options = { ...baseOptions, localPath: testDir };
      const result = await docPipeline.processChanges(changes, options);

      expect(result.stats.filesModified).toBe(1);
      // Old chunks should be deleted first
      expect(mockStorageClient.deleteDocumentsByFilePrefix).toHaveBeenCalledWith(
        "test_collection",
        "test-repo",
        docxFile
      );
      // Document pipeline should be used
      expect(mockExtractor.extract).toHaveBeenCalledTimes(1);
      expect(mockDocChunker.chunkDocument).toHaveBeenCalledTimes(1);
      // Stored with document_type metadata
      const upsertCall = (mockStorageClient.upsertDocuments as ReturnType<typeof mock>).mock
        .calls[0] as [string, Array<{ metadata: Record<string, unknown> }>];
      expect(upsertCall[1][0]!.metadata["document_type"]).toBe("docx");
    });

    it("should handle renamed document files correctly", async () => {
      const pdfContent = "Renamed document content";
      const newPath = "docs/renamed-report.pdf";
      const oldPath = "docs/old-report.pdf";
      const docsDir = join(testDir, "docs");
      await mkdir(docsDir, { recursive: true });
      await writeFile(join(testDir, newPath), pdfContent);

      const mockExtractor = {
        extract: mock(async () => ({
          content: pdfContent,
          metadata: {
            title: "Renamed Report",
            pageCount: 1,
            pages: [{ pageNumber: 1, content: pdfContent }],
          },
        })),
      };

      const mockDetector = {
        isDocument: mock((path: string) => path.endsWith(".pdf")),
        detect: mock(() => "pdf" as const),
        getExtractor: mock(() => mockExtractor),
      };

      const mockDocChunker = {
        chunkDocument: mock((_result: unknown, relativePath: string, repo: string) => [
          {
            content: pdfContent,
            startLine: 1,
            endLine: 1,
            filePath: relativePath,
            id: `${repo}:${relativePath}:0`,
            repository: repo,
            chunkIndex: 0,
            totalChunks: 1,
            metadata: {
              extension: ".pdf",
              language: "unknown",
              fileSizeBytes: pdfContent.length,
              contentHash: "ren789",
              fileModifiedAt: new Date(),
              documentType: "pdf",
            },
          },
        ]),
      };

      const docPipeline = new IncrementalUpdatePipeline(
        fileChunker,
        mockEmbeddingProvider,
        mockStorageClient,
        logger,
        undefined,
        mockDetector as never,
        mockDocChunker as never
      );

      const changes: FileChange[] = [{ path: newPath, status: "renamed", previousPath: oldPath }];
      const options = { ...baseOptions, localPath: testDir };
      const result = await docPipeline.processChanges(changes, options);

      expect(result.stats.filesModified).toBe(1); // Renames count as modifications
      // Old path chunks should be deleted
      expect(mockStorageClient.deleteDocumentsByFilePrefix).toHaveBeenCalledWith(
        "test_collection",
        "test-repo",
        oldPath
      );
      // Document pipeline should be used for new path
      expect(mockExtractor.extract).toHaveBeenCalledTimes(1);
      expect(mockDocChunker.chunkDocument).toHaveBeenCalledTimes(1);
      // Stored with document_type metadata
      const upsertCall = (mockStorageClient.upsertDocuments as ReturnType<typeof mock>).mock
        .calls[0] as [string, Array<{ metadata: Record<string, unknown> }>];
      expect(upsertCall[1][0]!.metadata["document_type"]).toBe("pdf");
    });

    it("should collect errors when document extraction fails", async () => {
      const badFile = "docs/corrupt.pdf";
      const docsDir = join(testDir, "docs");
      await mkdir(docsDir, { recursive: true });
      await writeFile(join(testDir, badFile), "not a real pdf");

      const mockExtractor = {
        extract: mock(async () => {
          throw new Error("Failed to parse PDF: corrupt file");
        }),
      };

      const mockDetector = {
        isDocument: mock((path: string) => path.endsWith(".pdf")),
        detect: mock(() => "pdf" as const),
        getExtractor: mock(() => mockExtractor),
      };

      const mockDocChunker = {
        chunkDocument: mock(() => []),
      };

      const docPipeline = new IncrementalUpdatePipeline(
        fileChunker,
        mockEmbeddingProvider,
        mockStorageClient,
        logger,
        undefined,
        mockDetector as never,
        mockDocChunker as never
      );

      const changes: FileChange[] = [{ path: badFile, status: "added" }];
      const options = { ...baseOptions, localPath: testDir };
      const result = await docPipeline.processChanges(changes, options);

      // File should not be counted as added
      expect(result.stats.filesAdded).toBe(0);
      // Error should be collected
      expect(result.errors.length).toBe(1);
      expect(result.errors[0]!.error).toContain("corrupt file");
      // Document chunker should NOT be called since extraction failed
      expect(mockDocChunker.chunkDocument).not.toHaveBeenCalled();
    });
  });
});
