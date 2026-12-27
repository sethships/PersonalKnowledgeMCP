/**
 * Tests for IncrementalUpdateCoordinator service
 *
 * @module tests/services/incremental-update-coordinator
 */

/* eslint-disable @typescript-eslint/unbound-method */

import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test";
import { mkdtemp, mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import simpleGit from "simple-git";
import { IncrementalUpdateCoordinator } from "../../src/services/incremental-update-coordinator.js";
import { initializeLogger, resetLogger } from "../../src/logging/index.js";
import type {
  GitHubClient,
  CommitInfo,
  CommitComparison,
  FileChange,
} from "../../src/services/github-client-types.js";
import type { RepositoryMetadataService, RepositoryInfo } from "../../src/repositories/types.js";
import type { IncrementalUpdatePipeline } from "../../src/services/incremental-update-pipeline.js";
import type { UpdateResult, UpdateOptions } from "../../src/services/incremental-update-types.js";
import { GitHubNotFoundError } from "../../src/services/github-client-errors.js";
import {
  RepositoryNotFoundError,
  ForcePushDetectedError,
  ChangeThresholdExceededError,
  MissingCommitShaError,
  GitPullError,
  ConcurrentUpdateError,
} from "../../src/services/incremental-update-coordinator-errors.js";

describe("IncrementalUpdateCoordinator", () => {
  let coordinator: IncrementalUpdateCoordinator;
  let mockGitHubClient: GitHubClient;
  let mockRepositoryService: RepositoryMetadataService;
  let mockUpdatePipeline: IncrementalUpdatePipeline;

  // Test fixture: Repository metadata
  const testRepo: RepositoryInfo = {
    name: "test-repo",
    source: "git-remote",
    url: "https://github.com/owner/test-repo.git",
    localPath: "/repos/test-repo",
    collectionName: "repo_test_repo",
    fileCount: 100,
    chunkCount: 500,
    lastIndexedAt: "2024-12-01T00:00:00.000Z",
    indexDurationMs: 5000,
    status: "ready",
    branch: "main",
    includeExtensions: [".ts", ".js", ".md"],
    excludePatterns: ["node_modules/**", "dist/**"],
    lastIndexedCommitSha: "abc123def456abc123def456abc123def456abc1",
    lastIncrementalUpdateAt: "2024-12-01T00:00:00.000Z",
    incrementalUpdateCount: 0,
  };

  // Test fixture: HEAD commit
  const headCommit: CommitInfo = {
    sha: "def456abc123def456abc123def456abc123def4",
    message: "feat: add new feature",
    author: "Test Author",
    date: "2024-12-02T00:00:00.000Z",
  };

  // Test fixture: Commit comparison
  const comparison: CommitComparison = {
    baseSha: "abc123def456abc123def456abc123def456abc1",
    headSha: "def456abc123def456abc123def456abc123def4",
    totalCommits: 5,
    files: [
      { path: "src/new.ts", status: "added" },
      { path: "src/updated.ts", status: "modified" },
      { path: "src/old.ts", status: "deleted" },
    ],
  };

  // Backing store for the metadata-service mocks.
  //
  // The coordinator re-reads the repository record before its final write to
  // confirm it still owns the update lease. A mock whose `getRepository`
  // ignores prior writes therefore looks exactly like a lease that was
  // reclaimed by another run, so these mocks need read-your-writes semantics.
  let repoState: RepositoryInfo | null = null;

  /**
   * Point the metadata-service mocks at `fixture` with read-your-writes
   * semantics. Name-agnostic, matching the per-test `getRepository` overrides
   * it replaces.
   */
  function seedRepository(fixture: RepositoryInfo): void {
    repoState = fixture;
    mockRepositoryService.getRepository = mock(async () => repoState);
    mockRepositoryService.updateRepository = mock(async (info: RepositoryInfo) => {
      repoState = info;
    });
  }

  beforeEach(() => {
    // Initialize logger for tests
    initializeLogger({ level: "silent", format: "json" });

    // Create mock GitHub client
    mockGitHubClient = {
      getHeadCommit: mock(async (_owner, _repo, _branch) => headCommit),
      compareCommits: mock(async (_owner, _repo, _base, _head) => comparison),
      healthCheck: mock(async () => true),
    };

    // Create mock repository service. `getRepository` / `updateRepository` are
    // backed by `repoState` so reads observe earlier writes (see seedRepository).
    repoState = testRepo;
    mockRepositoryService = {
      listRepositories: mock(async () => [testRepo]),
      getRepository: mock(async (name) => (name === "test-repo" ? repoState : null)),
      updateRepository: mock(async (repo) => {
        repoState = repo;
      }),
      removeRepository: mock(async (_name) => {}),
    };

    // Create mock update pipeline
    const mockPipelineResult: UpdateResult = {
      stats: {
        filesAdded: 1,
        filesModified: 1,
        filesDeleted: 1,
        chunksUpserted: 15,
        chunksDeleted: 5,
        durationMs: 1500,
      },
      errors: [],
      filterStats: {
        totalChanges: 3,
        eligibleChanges: 3,
        filteredChanges: 3,
        skippedChanges: 0,
      },
    };
    mockUpdatePipeline = {
      processChanges: mock(async (_changes, _options) => mockPipelineResult),
    } as unknown as IncrementalUpdatePipeline;

    // Create coordinator with mocked git pull
    coordinator = new IncrementalUpdateCoordinator(
      mockGitHubClient,
      mockRepositoryService,
      mockUpdatePipeline,
      {
        // Mock git pull for testing (avoid real git operations)
        customGitPull: mock(async (_localPath: string, _branch: string) => {
          // No-op for tests
        }),
      }
    );
  });

  afterEach(() => {
    resetLogger();
  });

  describe("updateRepository", () => {
    it("should throw RepositoryNotFoundError when repository doesn't exist", async () => {
      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(coordinator.updateRepository("non-existent")).rejects.toThrow(
        RepositoryNotFoundError
      );
    });

    it("should throw MissingCommitShaError when repository has no lastIndexedCommitSha", async () => {
      const repoWithoutSha: RepositoryInfo = {
        ...testRepo,
        lastIndexedCommitSha: undefined,
      };
      mockRepositoryService.getRepository = mock(async () => repoWithoutSha);

      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(coordinator.updateRepository("test-repo")).rejects.toThrow(
        MissingCommitShaError
      );
    });

    it("should throw ConcurrentUpdateError when update is already in progress", async () => {
      // The lock is a lease: only a lock that is still inside the lease counts
      // as a live update, so this fixture must use a recent timestamp.
      const freshStartedAt = new Date(Date.now() - 30_000).toISOString();
      const repoInProgress: RepositoryInfo = {
        ...testRepo,
        updateInProgress: true,
        updateStartedAt: freshStartedAt,
      };
      mockRepositoryService.getRepository = mock(async () => repoInProgress);

      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(coordinator.updateRepository("test-repo")).rejects.toThrow(
        ConcurrentUpdateError
      );

      // Verify the error message contains useful information
      try {
        await coordinator.updateRepository("test-repo");
      } catch (error) {
        expect(error).toBeInstanceOf(ConcurrentUpdateError);
        const concurrentError = error as ConcurrentUpdateError;
        expect(concurrentError.repositoryName).toBe("test-repo");
        expect(concurrentError.updateStartedAt).toBe(freshStartedAt);
        expect(concurrentError.message).toContain("already in progress");
        expect(concurrentError.message).toContain("test-repo");
      }
    });

    it("should reclaim a stale in-progress lock and run the update instead of throwing", async () => {
      // A flag left behind by a hard kill or an indefinitely hung run outlives
      // its owner (both coordinators clear it in a `finally`). Without lease
      // takeover it wedges the repository permanently: every later update
      // throws and the MCP surface has no tool to clear it.
      const staleStartedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
      const repoWithStaleLock: RepositoryInfo = {
        ...testRepo,
        updateInProgress: true,
        updateStartedAt: staleStartedAt,
      };
      mockRepositoryService.getRepository = mock(async () => repoWithStaleLock);

      const result = await coordinator.updateRepository("test-repo");

      expect(result.status).toBe("updated");
      expect(mockUpdatePipeline.processChanges).toHaveBeenCalled();
    });

    it("does not overwrite metadata written by a run that reclaimed the lease", async () => {
      // Run A loads its snapshot, then run B takes over the lease mid-flight
      // (possible now the lock is a lease: A's in-process guards release after
      // 11 minutes while A itself keeps running). A's final metadata is spread
      // from a snapshot taken at A's start, so committing it would discard B's
      // SHA and history wholesale. A must abandon the write instead.
      let current: RepositoryInfo = { ...testRepo };
      mockRepositoryService.getRepository = mock(async () => current);
      mockRepositoryService.updateRepository = mock(async (repo: RepositoryInfo) => {
        current = repo;
      });
      mockUpdatePipeline.processChanges = mock(async () => {
        // Simulate run B reclaiming the lease while run A is inside the pipeline.
        current = {
          ...current,
          updateStartedAt: "2099-01-01T00:00:00.000Z",
          lastIndexedCommitSha: "b-sha",
        };
        return {
          stats: {
            filesAdded: 1,
            filesModified: 1,
            filesDeleted: 1,
            chunksUpserted: 15,
            chunksDeleted: 5,
            durationMs: 1500,
          },
          errors: [],
          filterStats: {
            totalChanges: 3,
            eligibleChanges: 3,
            filteredChanges: 3,
            skippedChanges: 0,
          },
        } satisfies UpdateResult;
      });

      await coordinator.updateRepository("test-repo");

      expect(current.lastIndexedCommitSha).toBe("b-sha");
      expect(current.updateStartedAt).toBe("2099-01-01T00:00:00.000Z");
      // B's lock must still be held: A may not release a lock it no longer owns.
      expect(current.updateInProgress).toBe(true);
    });

    it("should process update with exactly 500 files (at threshold boundary)", async () => {
      // Exactly 500 files should NOT throw ChangeThresholdExceededError
      const boundaryComparison: CommitComparison = {
        ...comparison,
        files: Array.from({ length: 500 }, (_, i) => ({
          path: `file${i}.ts`,
          status: "added" as const,
        })),
      };
      mockGitHubClient.compareCommits = mock(async () => boundaryComparison);

      // Should succeed (not throw)
      const result = await coordinator.updateRepository("test-repo");

      expect(result.status).toBe("updated");
      // Pipeline should be called with 500 files
      expect(mockUpdatePipeline.processChanges).toHaveBeenCalled();
    });

    it("should return no_changes when HEAD commit matches last indexed commit", async () => {
      const sameCommit: CommitInfo = {
        ...headCommit,
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        sha: testRepo.lastIndexedCommitSha!,
      };
      mockGitHubClient.getHeadCommit = mock(async () => sameCommit);

      const result = await coordinator.updateRepository("test-repo");

      expect(result.status).toBe("no_changes");
      expect(result.commitSha).toBe(testRepo.lastIndexedCommitSha);
      expect(result.stats.filesAdded).toBe(0);
      expect(result.stats.filesModified).toBe(0);
      expect(result.stats.filesDeleted).toBe(0);
      expect(result.errors).toHaveLength(0);

      // Verify pipeline was NOT called
      expect(mockUpdatePipeline.processChanges).not.toHaveBeenCalled();

      // Verify updateInProgress was set and then cleared (even for no_changes)
      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      expect(updateCalls.length).toBe(2); // Set flag, then clear flag
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      expect(updateCalls[0]?.[0]?.updateInProgress).toBe(true); // First call sets flag
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      expect(updateCalls[1]?.[0]?.updateInProgress).toBe(false); // Second call clears flag
    });

    it("should throw ForcePushDetectedError when base commit not found", async () => {
      mockGitHubClient.compareCommits = mock(async () => {
        throw new GitHubNotFoundError("Commit not found", "https://api.github.com/...");
      });

      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(coordinator.updateRepository("test-repo")).rejects.toThrow(
        ForcePushDetectedError
      );

      // Verify updateInProgress was set and then cleared in finally block
      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      expect(updateCalls.length).toBeGreaterThanOrEqual(1);
      // First call sets updateInProgress=true
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      expect(updateCalls[0]?.[0]?.updateInProgress).toBe(true);
    });

    it("should throw ChangeThresholdExceededError when changes exceed 500 files", async () => {
      const largeComparison: CommitComparison = {
        ...comparison,
        files: Array.from({ length: 501 }, (_, i) => ({
          path: `file${i}.ts`,
          status: "added" as const,
        })),
      };
      mockGitHubClient.compareCommits = mock(async () => largeComparison);

      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(coordinator.updateRepository("test-repo")).rejects.toThrow(
        ChangeThresholdExceededError
      );

      // Verify updateInProgress was set and then cleared in finally block
      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      expect(updateCalls.length).toBeGreaterThanOrEqual(1);
      // First call sets updateInProgress=true
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      expect(updateCalls[0]?.[0]?.updateInProgress).toBe(true);
    });

    it("should successfully process normal incremental update", async () => {
      const result = await coordinator.updateRepository("test-repo");

      // Verify result
      expect(result.status).toBe("updated");
      expect(result.commitSha).toBe(headCommit.sha);
      expect(result.commitMessage).toBe(headCommit.message);
      expect(result.stats.filesAdded).toBe(1);
      expect(result.stats.filesModified).toBe(1);
      expect(result.stats.filesDeleted).toBe(1);
      expect(result.stats.chunksUpserted).toBe(15);
      expect(result.stats.chunksDeleted).toBe(5);
      expect(result.errors).toHaveLength(0);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);

      // Verify GitHub client was called
      expect(mockGitHubClient.getHeadCommit).toHaveBeenCalledWith(
        "owner",
        "test-repo",
        "main",
        expect.any(String) // correlationId
      );
      expect(mockGitHubClient.compareCommits).toHaveBeenCalledWith(
        "owner",
        "test-repo",
        testRepo.lastIndexedCommitSha,
        headCommit.sha,
        expect.any(String) // correlationId
      );

      // Verify pipeline was called with correct options
      expect(mockUpdatePipeline.processChanges).toHaveBeenCalledWith(comparison.files, {
        repository: testRepo.name,
        localPath: testRepo.localPath,
        collectionName: testRepo.collectionName,
        includeExtensions: testRepo.includeExtensions,
        excludePatterns: testRepo.excludePatterns,
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        correlationId: expect.any(String), // correlationId
        // Repo-level embedding metadata fallback (#591); testRepo predates
        // per-repository provider support so all fields are undefined
        repoEmbedding: {
          provider: undefined,
          model: undefined,
          dimensions: undefined,
        },
      });

      // Verify metadata was updated
      expect(mockRepositoryService.updateRepository).toHaveBeenCalled();
      // Get the LAST call (first call sets updateInProgress, last call has final metadata)
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
      const updateCalls = (mockRepositoryService.updateRepository as any).mock.calls;
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0];
      expect(updatedRepo).toBeDefined();
      if (updatedRepo) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        expect(updatedRepo.lastIndexedCommitSha).toBe(headCommit.sha);
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        expect(updatedRepo.incrementalUpdateCount).toBe(1);
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        expect(updatedRepo.fileCount).toBe(100); // 100 + 1 added - 1 deleted
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        expect(updatedRepo.chunkCount).toBe(510); // 500 + 15 upserted - 5 deleted
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        expect(updatedRepo.status).toBe("ready");
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        expect(updatedRepo.updateInProgress).toBe(false); // Should be cleared
      }
    });

    it("should handle pipeline errors gracefully (all files failed)", async () => {
      const pipelineResultWithErrors: UpdateResult = {
        stats: {
          filesAdded: 1,
          filesModified: 0,
          filesDeleted: 0,
          chunksUpserted: 10,
          chunksDeleted: 0,
          durationMs: 1000,
        },
        errors: [
          { path: "src/broken.ts", error: "Failed to read file" },
          { path: "src/invalid.ts", error: "Invalid syntax" },
        ],
        filterStats: {
          totalChanges: 3,
          eligibleChanges: 3,
          filteredChanges: 3,
          skippedChanges: 0,
        },
      };
      mockUpdatePipeline.processChanges = mock(async () => pipelineResultWithErrors);

      const result = await coordinator.updateRepository("test-repo");

      // Verify result indicates failure
      expect(result.status).toBe("failed");
      expect(result.errors).toHaveLength(2);
      expect(result.errors[0]?.path).toBe("src/broken.ts");
      expect(result.errors[1]?.path).toBe("src/invalid.ts");

      // Verify metadata was still updated with new commit SHA
      expect(mockRepositoryService.updateRepository).toHaveBeenCalled();
      // Get the LAST call (first call sets updateInProgress, last call has final metadata)
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
      const updateCalls = (mockRepositoryService.updateRepository as any).mock.calls;
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0];
      expect(updatedRepo).toBeDefined();
      if (updatedRepo) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        expect(updatedRepo.lastIndexedCommitSha).toBe(headCommit.sha);
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        expect(updatedRepo.status).toBe("error");
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        expect(updatedRepo.errorMessage).toMatch(/2 error/i);
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        expect(updatedRepo.updateInProgress).toBe(false); // Should be cleared
      }
    });

    it("should parse HTTPS GitHub URLs correctly", async () => {
      await coordinator.updateRepository("test-repo");

      // Verify GitHub client was called with parsed owner/repo
      expect(mockGitHubClient.getHeadCommit).toHaveBeenCalledWith(
        "owner",
        "test-repo",
        "main",
        expect.any(String) // correlationId
      );
    });

    it("should parse SSH GitHub URLs correctly", async () => {
      const sshRepo: RepositoryInfo = {
        ...testRepo,
        url: "git@github.com:owner/test-repo.git",
      };
      mockRepositoryService.getRepository = mock(async () => sshRepo);

      await coordinator.updateRepository("test-repo");

      // Verify GitHub client was called with parsed owner/repo
      expect(mockGitHubClient.getHeadCommit).toHaveBeenCalledWith(
        "owner",
        "test-repo",
        "main",
        expect.any(String) // correlationId
      );
    });

    it("should respect custom change file threshold", async () => {
      const customCoordinator = new IncrementalUpdateCoordinator(
        mockGitHubClient,
        mockRepositoryService,
        mockUpdatePipeline,
        { changeFileThreshold: 100 }
      );

      const largeComparison: CommitComparison = {
        ...comparison,
        files: Array.from({ length: 101 }, (_, i) => ({
          path: `file${i}.ts`,
          status: "added" as const,
        })),
      };
      mockGitHubClient.compareCommits = mock(async () => largeComparison);

      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(customCoordinator.updateRepository("test-repo")).rejects.toThrow(
        ChangeThresholdExceededError
      );
    });

    describe("change file threshold counts only processable files (#605)", () => {
      const threshold = 3;

      /** Run an update over `files` with a limit of `threshold`. */
      async function runWithChanges(files: FileChange[]): Promise<unknown> {
        mockGitHubClient.compareCommits = mock(async () => ({ ...comparison, files }));
        const limited = new IncrementalUpdateCoordinator(
          mockGitHubClient,
          mockRepositoryService,
          mockUpdatePipeline,
          { changeFileThreshold: threshold, customGitPull: mock(async () => {}) }
        );
        return limited.updateRepository("test-repo").catch((error: unknown) => error);
      }

      it("should not count files the pipeline would skip", async () => {
        const files: FileChange[] = [
          // At the limit: three indexable changes
          { path: "src/a.ts", status: "added" },
          { path: "src/b.ts", status: "modified" },
          { path: "src/c.ts", status: "deleted" },
          // Not indexable: extension not included, excluded path, rename between skipped names
          { path: "assets/logo.png", status: "added" },
          { path: "bun.lock", status: "modified" },
          { path: "assets/old.png", status: "deleted" },
          { path: "dist/bundle.js", status: "added" },
          { path: "src/d.bak", status: "renamed", previousPath: "src/d.old" },
        ];

        expect(await runWithChanges(files)).toMatchObject({ status: "updated" });
        // The full diff still reaches the pipeline, which owns filtering and filter stats
        expect(mockUpdatePipeline.processChanges).toHaveBeenCalledWith(files, expect.anything());
      });

      it("should count deletions and renames of indexable files and explain the refusal", async () => {
        const error = await runWithChanges([
          { path: "src/a.ts", status: "added" },
          { path: "src/b.ts", status: "modified" },
          { path: "src/c.ts", status: "deleted" },
          { path: "src/d.ts", status: "renamed", previousPath: "src/old-d.ts" },
          // Leaves the indexed set, so it is a deletion for the index
          { path: "src/e.bak", status: "renamed", previousPath: "src/e.ts" },
          { path: "assets/logo.png", status: "added" },
        ]);

        expect(error).toBeInstanceOf(ChangeThresholdExceededError);
        const { changeCount, message } = error as ChangeThresholdExceededError;
        expect(changeCount).toBe(5);
        expect(message).toContain("(5)");
        expect(message).toContain("(3)");
        expect(message).toContain("CHANGE_FILE_THRESHOLD");
        expect(mockUpdatePipeline.processChanges).not.toHaveBeenCalled();
      });

      it("should fall back to default extensions when the repository has none recorded", async () => {
        seedRepository({ ...testRepo, includeExtensions: [] });

        const error = await runWithChanges([
          { path: "a.ts", status: "added" },
          { path: "b.py", status: "added" },
          { path: "c.md", status: "added" },
          { path: "d.go", status: "added" },
          { path: "logo.png", status: "added" },
        ]);

        expect(error).toBeInstanceOf(ChangeThresholdExceededError);
        expect((error as ChangeThresholdExceededError).changeCount).toBe(4);
      });
    });

    describe("change list read from the local clone (#605)", () => {
      let cloneDir: string;
      let baseSha: string;
      let headSha: string;
      let gitPull: ReturnType<typeof mock>;

      /** Everything that differs between the two commits in the local clone. */
      const allChanges: FileChange[] = [
        { path: "src/caf\u00e9.ts", status: "added" },
        { path: "src/gone.ts", status: "deleted" },
        { path: "src/keep.ts", status: "modified" },
        { path: "src/new-name.ts", status: "renamed", previousPath: "src/old-name.ts" },
      ];

      beforeEach(async () => {
        cloneDir = await mkdtemp(join(tmpdir(), "truncated-compare-"));
        await mkdir(join(cloneDir, "src"));
        const git = simpleGit(cloneDir);
        await git.init(["-b", "main"]);
        await git.addConfig("user.name", "Test");
        await git.addConfig("user.email", "test@example.invalid");
        const write = (name: string, content: string): Promise<void> =>
          writeFile(join(cloneDir, "src", name), content);

        await write("gone.ts", "export const gone = 1;\n");
        await write("keep.ts", "export const keep = 1;\n");
        await write("old-name.ts", "export const renamed = 'same content before and after';\n");
        await git.add(".");
        await git.commit("base");
        baseSha = (await git.revparse(["HEAD"])).trim();

        await unlink(join(cloneDir, "src", "gone.ts"));
        await write("keep.ts", "export const keep = 2;\n");
        await git.mv("src/old-name.ts", "src/new-name.ts");
        await write("caf\u00e9.ts", "export const cafe = 1;\n");
        await git.add(".");
        await git.commit("head");
        headSha = (await git.revparse(["HEAD"])).trim();

        gitPull = mock(async () => {});
        seedRepository({ ...testRepo, localPath: cloneDir, lastIndexedCommitSha: baseSha });
        mockGitHubClient.getHeadCommit = mock(async () => ({ ...headCommit, sha: headSha }));
        mockGitHubClient.compareCommits = mock(async () => ({
          ...comparison,
          files: [{ path: "src/keep.ts", status: "modified" as const }],
          filesTruncated: true,
        }));
      });

      afterEach(async () => {
        await rm(cloneDir, { recursive: true, force: true });
      });

      const createCoordinator = (changeFileThreshold: number): IncrementalUpdateCoordinator =>
        new IncrementalUpdateCoordinator(
          mockGitHubClient,
          mockRepositoryService,
          mockUpdatePipeline,
          { changeFileThreshold, customGitPull: gitPull as () => Promise<void> }
        );

      it("should process the complete local change list and pull only once", async () => {
        const result = await createCoordinator(4).updateRepository("test-repo");

        expect(result.status).toBe("updated");
        const calls = (mockUpdatePipeline.processChanges as ReturnType<typeof mock>).mock.calls;
        const processed = calls[0]?.[0] as FileChange[];
        expect(processed.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual(
          allChanges.toSorted((a, b) => a.path.localeCompare(b.path))
        );
        expect(gitPull).toHaveBeenCalledTimes(1);
        expect(repoState?.lastIndexedCommitSha).toBe(headSha);
      });

      it("should read every change of a local path repository, non-ASCII names included", async () => {
        seedRepository({
          ...testRepo,
          source: "local-git",
          url: cloneDir,
          localPath: cloneDir,
          lastIndexedCommitSha: baseSha,
        });
        // Rename detection could download file contents into the user's checkout (#607),
        // so a rename is listed as a deletion plus an addition
        const expected = allChanges.flatMap((change): FileChange[] =>
          change.status === "renamed" && change.previousPath
            ? [
                { path: change.previousPath, status: "deleted" },
                { path: change.path, status: "added" },
              ]
            : [change]
        );

        const result = await createCoordinator(5).updateRepository("test-repo");

        expect(result.status).toBe("updated");
        const calls = (mockUpdatePipeline.processChanges as ReturnType<typeof mock>).mock.calls;
        const processed = calls[0]?.[0] as FileChange[];
        expect(processed.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual(
          expected.toSorted((a, b) => a.path.localeCompare(b.path))
        );
        expect(gitPull).not.toHaveBeenCalled();
        expect(repoState?.lastIndexedCommitSha).toBe(headSha);
      });

      it("should apply the limit to the complete list", async () => {
        const error = await createCoordinator(3)
          .updateRepository("test-repo")
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ChangeThresholdExceededError);
        expect((error as ChangeThresholdExceededError).changeCount).toBe(4);
        expect(mockUpdatePipeline.processChanges).not.toHaveBeenCalled();
      });

      it.each([
        ["GitHub", testRepo.url],
        ["local path", undefined],
      ])("should refuse the update when no full diff is possible: %s", async (_case, url) => {
        // The last indexed commit is not in the clone
        const missingSha = "abc123def456abc123def456abc123def456abc1";
        seedRepository({
          ...testRepo,
          url: url ?? cloneDir,
          localPath: cloneDir,
          lastIndexedCommitSha: missingSha,
        });

        const error = await createCoordinator(500)
          .updateRepository("test-repo")
          .catch((e: unknown) => e);

        expect(error).toBeInstanceOf(GitPullError);
        expect((error as GitPullError).message).toContain("--force");
        expect(mockUpdatePipeline.processChanges).not.toHaveBeenCalled();
        expect(repoState?.lastIndexedCommitSha).toBe(missingSha);
      });
    });

    it("should handle renamed files in comparison", async () => {
      const comparisonWithRename: CommitComparison = {
        ...comparison,
        files: [{ path: "src/new-name.ts", status: "renamed", previousPath: "src/old-name.ts" }],
      };
      mockGitHubClient.compareCommits = mock(async () => comparisonWithRename);

      const result = await coordinator.updateRepository("test-repo");

      expect(result.status).toBe("updated");
      expect(mockUpdatePipeline.processChanges).toHaveBeenCalledWith(
        comparisonWithRename.files,
        expect.anything()
      );
    });

    it("should update incrementalUpdateCount correctly", async () => {
      // First update
      await coordinator.updateRepository("test-repo");
      // Get the LAST call from first update (first call sets updateInProgress, last call has final metadata)
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
      let updateCalls = (mockRepositoryService.updateRepository as any).mock.calls;
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
      let updatedRepo = updateCalls[updateCalls.length - 1]?.[0];
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      expect(updatedRepo?.incrementalUpdateCount).toBe(1);

      // Reset mock to track second update separately
      (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mockClear();

      // Simulate second update
      const repoAfterFirstUpdate: RepositoryInfo = {
        ...testRepo,
        incrementalUpdateCount: 1,
        lastIndexedCommitSha: headCommit.sha,
      };
      seedRepository(repoAfterFirstUpdate);

      const newHeadCommit: CommitInfo = {
        ...headCommit,
        sha: "new123abc456new123abc456new123abc456new1",
      };
      mockGitHubClient.getHeadCommit = mock(async () => newHeadCommit);

      const newComparison: CommitComparison = {
        ...comparison,
        headSha: newHeadCommit.sha,
      };
      mockGitHubClient.compareCommits = mock(async () => newComparison);

      await coordinator.updateRepository("test-repo");
      // Get the LAST call from second update
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
      updateCalls = (mockRepositoryService.updateRepository as any).mock.calls;
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
      updatedRepo = updateCalls[updateCalls.length - 1]?.[0];
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      expect(updatedRepo?.incrementalUpdateCount).toBe(2);
    });

    it("should handle undefined incrementalUpdateCount gracefully", async () => {
      const repoWithoutCount: RepositoryInfo = {
        ...testRepo,
        incrementalUpdateCount: undefined,
      };
      seedRepository(repoWithoutCount);

      await coordinator.updateRepository("test-repo");

      // Get the LAST call (first call sets updateInProgress, last call has final metadata)
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
      const updateCalls = (mockRepositoryService.updateRepository as any).mock.calls;
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0];
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      expect(updatedRepo?.incrementalUpdateCount).toBe(1);
    });
  });

  describe("empty includeExtensions handling", () => {
    it("should pass empty includeExtensions to pipeline (pipeline handles fallback)", async () => {
      // Simulate a repository with empty includeExtensions (the bug scenario)
      const repoWithEmptyExtensions: RepositoryInfo = {
        ...testRepo,
        includeExtensions: [],
      };
      mockRepositoryService.getRepository = mock(async () => repoWithEmptyExtensions);

      const result = await coordinator.updateRepository("test-repo");

      expect(result.status).toBe("updated");

      // Verify pipeline was called with the empty array (pipeline handles fallback internally)
      expect(mockUpdatePipeline.processChanges).toHaveBeenCalledWith(
        comparison.files,
        expect.objectContaining({
          includeExtensions: [],
        })
      );
    });
  });

  describe("error handling", () => {
    it("should re-throw GitHub API errors", async () => {
      const apiError = new Error("GitHub API error");
      mockGitHubClient.getHeadCommit = mock(async () => {
        throw apiError;
      });

      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(coordinator.updateRepository("test-repo")).rejects.toThrow(apiError);
    });

    it("should handle non-GitHub URL by falling back to local git (fails if local path invalid)", async () => {
      // Non-GitHub URLs (single segment, no owner/repo) now fall through to local git.
      // When the local path does not exist, simple-git throws accordingly.
      const invalidRepo: RepositoryInfo = {
        ...testRepo,
        url: "https://invalid-url.com/repo",
      };
      mockRepositoryService.getRepository = mock(async () => invalidRepo);

      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(coordinator.updateRepository("test-repo")).rejects.toThrow(
        /does not exist|Cannot use simple-git/
      );
    });

    it("should throw GitPullError when git pull fails", async () => {
      const failingCoordinator = new IncrementalUpdateCoordinator(
        mockGitHubClient,
        mockRepositoryService,
        mockUpdatePipeline,
        {
          customGitPull: mock(async () => {
            throw new Error("Merge conflict detected");
          }),
        }
      );

      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(failingCoordinator.updateRepository("test-repo")).rejects.toThrow(GitPullError);
    });
  });

  describe("parseGitUrl", () => {
    it("should parse HTTPS URL without .git suffix", async () => {
      const repoWithoutGit: RepositoryInfo = {
        ...testRepo,
        url: "https://github.com/owner/test-repo",
      };
      mockRepositoryService.getRepository = mock(async () => repoWithoutGit);

      await coordinator.updateRepository("test-repo");
      expect(mockGitHubClient.getHeadCommit).toHaveBeenCalledWith(
        "owner",
        "test-repo",
        "main",
        expect.any(String) // correlationId
      );
    });

    it("should parse SSH URL without .git suffix", async () => {
      const repoWithoutGit: RepositoryInfo = {
        ...testRepo,
        url: "git@github.com:owner/test-repo",
      };
      mockRepositoryService.getRepository = mock(async () => repoWithoutGit);

      await coordinator.updateRepository("test-repo");
      expect(mockGitHubClient.getHeadCommit).toHaveBeenCalledWith(
        "owner",
        "test-repo",
        "main",
        expect.any(String) // correlationId
      );
    });

    it("should handle repository names with hyphens and underscores", async () => {
      const repoWithSpecialChars: RepositoryInfo = {
        ...testRepo,
        url: "https://github.com/my-org/my-cool_repo-123.git",
      };
      mockRepositoryService.getRepository = mock(async () => repoWithSpecialChars);

      await coordinator.updateRepository("test-repo");
      expect(mockGitHubClient.getHeadCommit).toHaveBeenCalledWith(
        "my-org",
        "my-cool_repo-123",
        "main",
        expect.any(String) // correlationId
      );
    });
  });

  describe("Update History Recording", () => {
    it("should record history on successful update (status='success')", async () => {
      const result = await coordinator.updateRepository("test-repo");

      expect(result.status).toBe("updated");
      expect(mockRepositoryService.updateRepository).toHaveBeenCalled();

      // Get the LAST call (first call sets updateInProgress, last call has final metadata)
      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(updatedRepo).toBeDefined();
      expect(updatedRepo?.updateHistory).toBeDefined();
      expect(updatedRepo?.updateHistory).toHaveLength(1);

      const historyEntry = updatedRepo?.updateHistory?.[0];
      expect(historyEntry).toBeDefined();
      if (!historyEntry) throw new Error("History entry not found");

      expect(historyEntry.previousCommit).toBe("abc123def456abc123def456abc123def456abc1");
      expect(historyEntry.newCommit).toBe("def456abc123def456abc123def456abc123def4");
      expect(historyEntry.filesAdded).toBe(1);
      expect(historyEntry.filesModified).toBe(1);
      expect(historyEntry.filesDeleted).toBe(1);
      expect(historyEntry.chunksUpserted).toBe(15);
      expect(historyEntry.chunksDeleted).toBe(5);
      expect(historyEntry.durationMs).toBe(1500);
      expect(historyEntry.errorCount).toBe(0);
      expect(historyEntry.status).toBe("success");
      expect(historyEntry.timestamp).toBeDefined();
    });

    it("should record 'partial' status when some files fail", async () => {
      // Mock pipeline with some errors
      mockUpdatePipeline.processChanges = mock(async () => ({
        stats: {
          filesAdded: 2,
          filesModified: 1,
          filesDeleted: 1,
          chunksUpserted: 35,
          chunksDeleted: 10,
          durationMs: 1500,
        },
        errors: [
          {
            path: "file1.ts",
            error: "Parse error",
          },
        ],
        filterStats: {
          totalChanges: 5,
          eligibleChanges: 5,
          filteredChanges: 5,
          skippedChanges: 0,
        },
      }));

      await coordinator.updateRepository("test-repo");

      // Get the LAST call (first call sets updateInProgress, last call has final metadata)
      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      const historyEntry = updatedRepo?.updateHistory?.[0];
      expect(historyEntry).toBeDefined();
      if (!historyEntry) throw new Error("History entry not found");

      expect(historyEntry.errorCount).toBe(1);
      expect(historyEntry.status).toBe("partial");
    });

    it("should record 'incomplete' status (not 'failed') when changed files stored zero chunks with errors", async () => {
      // Semantic change (issue #589, review H1): this shape — content-producing
      // files changed (filesAdded+filesModified > 0), zero chunks upserted, and
      // errors present — is a `zeroUpsertFailure`. It used to classify as
      // "failed", which set the repo status to "error". An "error" repo is
      // excluded from update-all-command.ts and graph-populate-all-command.ts
      // (both filter on `status === "ready"`), so the repo would be silently
      // dropped from every future bulk update — and because the SHA is held, it
      // would never recover. Routing this shape to "incomplete" keeps the repo
      // "ready" (searchable) and retryable on the next update.
      mockUpdatePipeline.processChanges = mock(async () => ({
        stats: {
          filesAdded: 1,
          filesModified: 1,
          filesDeleted: 0,
          chunksUpserted: 0,
          chunksDeleted: 0,
          durationMs: 500,
        },
        errors: [
          { path: "file1.ts", error: "Error 1" },
          { path: "file2.ts", error: "Error 2" },
        ],
        filterStats: {
          totalChanges: 3,
          eligibleChanges: 3,
          filteredChanges: 3,
          skippedChanges: 0,
        },
      }));

      await coordinator.updateRepository("test-repo");

      // Get the LAST call (first call sets updateInProgress, last call has final metadata)
      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      const historyEntry = updatedRepo?.updateHistory?.[0];
      expect(historyEntry).toBeDefined();
      if (!historyEntry) throw new Error("History entry not found");

      expect(historyEntry.errorCount).toBe(2);
      // Was "failed" before H1; now "incomplete" so the repo stays usable.
      expect(historyEntry.status).toBe("incomplete");
      // Repo status must stay "ready" so bulk update commands don't drop it.
      expect(updatedRepo?.status).toBe("ready");
      // SHA must NOT advance — next update retries these files.
      expect(updatedRepo?.lastIndexedCommitSha).toBe(testRepo.lastIndexedCommitSha);
    });

    it("should record 'incomplete' for a single-file all-oversized update (issue #589)", async () => {
      // Real-world shape: one modified file whose chunks were all skipped as
      // oversized. Its old chunks were already deleted (chunksDeleted > 0) and
      // nothing new was stored (chunksUpserted === 0) with one per-chunk skip
      // error. This is a zeroUpsertFailure (filesModified > 0) and must be
      // "incomplete" (review H1) so the repo stays "ready" and retryable rather
      // than being permanently dropped from bulk updates.
      mockUpdatePipeline.processChanges = mock(async () => ({
        stats: {
          filesAdded: 0,
          filesModified: 1,
          filesDeleted: 0,
          chunksUpserted: 0,
          chunksDeleted: 4,
          chunksSkipped: 1,
          durationMs: 250,
        },
        errors: [
          {
            path: "docs/huge.md",
            error: "Chunk docs/huge.md:0 skipped: estimated 9000 tokens exceeds limit (8000)",
          },
        ],
        filterStats: {
          totalChanges: 1,
          eligibleChanges: 1,
          filteredChanges: 1,
          skippedChanges: 0,
        },
      }));

      const result = await coordinator.updateRepository("test-repo");

      expect(result.status).toBe("incomplete");

      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(updatedRepo).toBeDefined();
      if (!updatedRepo) throw new Error("Updated repo not found");

      // Repo stays searchable and eligible for the next bulk update.
      expect(updatedRepo.status).toBe("ready");
      // SHA held at the previous commit so the next update retries the file.
      expect(updatedRepo.lastIndexedCommitSha).toBe(testRepo.lastIndexedCommitSha);

      const historyEntry = updatedRepo.updateHistory?.[0];
      expect(historyEntry?.status).toBe("incomplete");
      expect(historyEntry?.newCommit).toBe(testRepo.lastIndexedCommitSha);
    });

    it("should append to existing history (newest first)", async () => {
      const existingHistory = [
        {
          timestamp: "2024-12-15T10:00:00.000Z",
          previousCommit: "old1",
          newCommit: "old2",
          filesAdded: 1,
          filesModified: 0,
          filesDeleted: 0,
          chunksUpserted: 5,
          chunksDeleted: 0,
          durationMs: 1000,
          errorCount: 0,
          status: "success" as const,
        },
      ];

      testRepo.updateHistory = existingHistory;

      await coordinator.updateRepository("test-repo");

      // Get the LAST call (first call sets updateInProgress, last call has final metadata)
      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(updatedRepo?.updateHistory).toHaveLength(2);

      // Newest should be first
      const history = updatedRepo?.updateHistory;
      expect(history).toBeDefined();
      if (!history) throw new Error("History not found");

      expect(history[0]?.newCommit).toBe("def456abc123def456abc123def456abc123def4");
      expect(history[1]?.newCommit).toBe("old2");
    });

    it("should rotate oldest entry when limit exceeded", async () => {
      // Create history at limit (3 entries) in reverse chronological order (newest first)
      const existingHistory = Array.from({ length: 3 }, (_, i) => ({
        timestamp: `2024-12-15T${String(10 + i).padStart(2, "0")}:00:00.000Z`,
        previousCommit: `commit${i}`,
        newCommit: `commit${i + 1}`,
        filesAdded: 1,
        filesModified: 0,
        filesDeleted: 0,
        chunksUpserted: 5,
        chunksDeleted: 0,
        durationMs: 1000,
        errorCount: 0,
        status: "success" as const,
      })).reverse(); // Reverse to get newest-first ordering

      testRepo.updateHistory = existingHistory;

      // Create coordinator with limit=3
      const limitedCoordinator = new IncrementalUpdateCoordinator(
        mockGitHubClient,
        mockRepositoryService,
        mockUpdatePipeline,
        { updateHistoryLimit: 3, customGitPull: mock(async () => {}) }
      );

      await limitedCoordinator.updateRepository("test-repo");

      // Get the LAST call (first call sets updateInProgress, last call has final metadata)
      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      const history = updatedRepo?.updateHistory;
      expect(history).toBeDefined();
      if (!history) throw new Error("History not found");

      expect(history).toHaveLength(3); // Still 3 entries

      // Newest should be our new update
      expect(history[0]?.newCommit).toBe("def456abc123def456abc123def456abc123def4");
      // Oldest (commit0 -> commit1) should be dropped
      expect(history.find((e) => e.newCommit === "commit1")).toBeUndefined();
    });

    it("should NOT record history for 'no_changes' status", async () => {
      // Create a fresh repo with history
      const repoWithHistory: RepositoryInfo = {
        ...testRepo,
        updateHistory: [
          {
            timestamp: "2024-12-15T09:00:00.000Z",
            previousCommit: "older",
            newCommit: "abc123def456abc123def456abc123def456abc1",
            filesAdded: 1,
            filesModified: 0,
            filesDeleted: 0,
            chunksUpserted: 5,
            chunksDeleted: 0,
            durationMs: 1000,
            errorCount: 0,
            status: "success" as const,
          },
        ],
      };

      // Stateful record: the coordinator re-reads it to confirm lease ownership.
      let currentRecord: RepositoryInfo = repoWithHistory;

      // Create new coordinator with mocks that return same commit
      const noChangeGitHubClient: GitHubClient = {
        getHeadCommit: mock(async () => ({
          sha: "abc123def456abc123def456abc123def456abc1", // Same as testRepo.lastIndexedCommitSha
          message: "Same commit",
          author: "Test Author",
          date: "2024-12-15T10:00:00Z",
        })),
        compareCommits: mock(async () => comparison),
        healthCheck: mock(async () => true),
      };

      const noChangeRepositoryService: RepositoryMetadataService = {
        listRepositories: mock(async () => [repoWithHistory]),
        getRepository: mock(async () => currentRecord),
        updateRepository: mock(async (repo: RepositoryInfo) => {
          currentRecord = repo;
        }),
        removeRepository: mock(async () => {}),
      };

      const noChangeCoordinator = new IncrementalUpdateCoordinator(
        noChangeGitHubClient,
        noChangeRepositoryService,
        mockUpdatePipeline,
        { customGitPull: mock(async () => {}) }
      );

      const result = await noChangeCoordinator.updateRepository("test-repo");

      expect(result.status).toBe("no_changes");

      // updateRepository IS called for no_changes (to set/clear the in-progress flag)
      // but history should NOT be modified
      const updateCalls = (noChangeRepositoryService.updateRepository as ReturnType<typeof mock>)
        .mock.calls;

      // Should be 2 calls: set flag, then clear flag (no history update)
      expect(updateCalls.length).toBe(2);

      // Verify second call (finally cleanup) doesn't add history
      // History should remain unchanged from the original
      const secondUpdate = updateCalls[1]?.[0] as RepositoryInfo | undefined;
      // The cleanup call only clears the flag, doesn't touch history
      expect(secondUpdate?.updateInProgress).toBe(false);
    });

    it("should respect custom updateHistoryLimit from config", async () => {
      const customLimit = 5;
      const customCoordinator = new IncrementalUpdateCoordinator(
        mockGitHubClient,
        mockRepositoryService,
        mockUpdatePipeline,
        { updateHistoryLimit: customLimit, customGitPull: mock(async () => {}) }
      );

      // Create history at limit
      const existingHistory = Array.from({ length: customLimit }, (_, i) => ({
        timestamp: `2024-12-15T${String(10 + i).padStart(2, "0")}:00:00.000Z`,
        previousCommit: `commit${i}`,
        newCommit: `commit${i + 1}`,
        filesAdded: 1,
        filesModified: 0,
        filesDeleted: 0,
        chunksUpserted: 5,
        chunksDeleted: 0,
        durationMs: 1000,
        errorCount: 0,
        status: "success" as const,
      }));

      testRepo.updateHistory = existingHistory;

      await customCoordinator.updateRepository("test-repo");

      // Get the LAST call (first call sets updateInProgress, last call has final metadata)
      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(updatedRepo?.updateHistory).toHaveLength(customLimit); // Limit enforced
    });
  });

  describe("Update In-Progress Flag Management", () => {
    it("should set updateInProgress=true at start of update", async () => {
      await coordinator.updateRepository("test-repo");

      // First updateRepository call should set updateInProgress=true
      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      expect(updateCalls.length).toBeGreaterThanOrEqual(1);

      const firstUpdate = updateCalls[0]?.[0] as RepositoryInfo | undefined;
      expect(firstUpdate).toBeDefined();
      expect(firstUpdate?.updateInProgress).toBe(true);
      expect(firstUpdate?.updateStartedAt).toBeDefined();
    });

    it("should clear updateInProgress=false after successful update", async () => {
      await coordinator.updateRepository("test-repo");

      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      expect(updateCalls.length).toBeGreaterThanOrEqual(2);

      // Last update should clear the flag
      const lastUpdate = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(lastUpdate).toBeDefined();
      expect(lastUpdate?.updateInProgress).toBe(false);
      expect(lastUpdate?.updateStartedAt).toBeUndefined();
    });

    it("should clear updateInProgress=false after partial failure", async () => {
      // Mock pipeline with some errors
      mockUpdatePipeline.processChanges = mock(async () => ({
        stats: {
          filesAdded: 1,
          filesModified: 0,
          filesDeleted: 0,
          chunksUpserted: 5,
          chunksDeleted: 0,
          durationMs: 1000,
        },
        errors: [{ path: "file.ts", error: "Parse error" }],
        filterStats: {
          totalChanges: 2,
          eligibleChanges: 2,
          filteredChanges: 2,
          skippedChanges: 0,
        },
      }));

      await coordinator.updateRepository("test-repo");

      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const lastUpdate = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(lastUpdate?.updateInProgress).toBe(false);
      expect(lastUpdate?.updateStartedAt).toBeUndefined();
    });

    it("should clear updateInProgress=false in finally block after error", async () => {
      // Mock git pull to throw an error
      const errorCoordinator = new IncrementalUpdateCoordinator(
        mockGitHubClient,
        mockRepositoryService,
        mockUpdatePipeline,
        {
          customGitPull: mock(async () => {
            throw new Error("Git pull failed");
          }),
        }
      );

      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(errorCoordinator.updateRepository("test-repo")).rejects.toThrow(GitPullError);

      // Verify updateInProgress was set then cleared
      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;

      // Should have 2 calls: set flag, then clear flag
      expect(updateCalls.length).toBe(2);

      // First call sets the flag
      const firstUpdate = updateCalls[0]?.[0] as RepositoryInfo | undefined;
      expect(firstUpdate?.updateInProgress).toBe(true);

      // Last call should clear the flag (in finally block)
      const lastUpdate = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(lastUpdate?.updateInProgress).toBe(false);
    });

    it("should set and clear updateInProgress for 'no_changes' result", async () => {
      // Stateful record: the coordinator re-reads it to confirm lease ownership.
      let currentRecord: RepositoryInfo = testRepo;
      const noChangeMockRepositoryService: RepositoryMetadataService = {
        listRepositories: mock(async () => [testRepo]),
        getRepository: mock(async () => currentRecord),
        updateRepository: mock(async (repo: RepositoryInfo) => {
          currentRecord = repo;
        }),
        removeRepository: mock(async () => {}),
      };

      // Mock to return same commit (no changes)
      const sameCommit: CommitInfo = {
        ...headCommit,
        sha: testRepo.lastIndexedCommitSha!,
      };
      const noChangeGitHubClient: GitHubClient = {
        getHeadCommit: mock(async () => sameCommit),
        compareCommits: mock(async () => comparison),
        healthCheck: mock(async () => true),
      };

      const noChangeCoordinator = new IncrementalUpdateCoordinator(
        noChangeGitHubClient,
        noChangeMockRepositoryService,
        mockUpdatePipeline,
        { customGitPull: mock(async () => {}) }
      );

      const result = await noChangeCoordinator.updateRepository("test-repo");

      expect(result.status).toBe("no_changes");

      // The in-progress flag IS set before the no_changes check, then cleared in finally
      // So there should be 2 calls: set flag, then clear flag
      const updateCalls = (
        noChangeMockRepositoryService.updateRepository as ReturnType<typeof mock>
      ).mock.calls;

      // Due to the current implementation flow, the flag IS set before no_changes check
      // and then cleared by the finally block
      // First call sets updateInProgress=true, second call clears it
      expect(updateCalls.length).toBe(2);

      // First call sets the flag
      const firstUpdate = updateCalls[0]?.[0] as RepositoryInfo | undefined;
      expect(firstUpdate?.updateInProgress).toBe(true);

      // Second call clears the flag (in finally)
      const secondUpdate = updateCalls[1]?.[0] as RepositoryInfo | undefined;
      expect(secondUpdate?.updateInProgress).toBe(false);
    });

    it("should clear updateInProgress=false when ForcePushDetectedError occurs", async () => {
      mockGitHubClient.compareCommits = mock(async () => {
        throw new GitHubNotFoundError("Commit not found", "https://api.github.com/...");
      });

      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(coordinator.updateRepository("test-repo")).rejects.toThrow(
        ForcePushDetectedError
      );

      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;

      // Should have 2 calls: set flag, then clear flag in finally
      expect(updateCalls.length).toBe(2);

      // First call sets the flag
      const firstUpdate = updateCalls[0]?.[0] as RepositoryInfo | undefined;
      expect(firstUpdate?.updateInProgress).toBe(true);

      // Last call should clear the flag
      const lastUpdate = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(lastUpdate?.updateInProgress).toBe(false);
    });

    it("should clear updateInProgress=false when ChangeThresholdExceededError occurs", async () => {
      const largeComparison: CommitComparison = {
        ...comparison,
        files: Array.from({ length: 501 }, (_, i) => ({
          path: `file${i}.ts`,
          status: "added" as const,
        })),
      };
      mockGitHubClient.compareCommits = mock(async () => largeComparison);

      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(coordinator.updateRepository("test-repo")).rejects.toThrow(
        ChangeThresholdExceededError
      );

      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;

      // Should have 2 calls: set flag, then clear flag in finally
      expect(updateCalls.length).toBe(2);

      // First call sets the flag
      const firstUpdate = updateCalls[0]?.[0] as RepositoryInfo | undefined;
      expect(firstUpdate?.updateInProgress).toBe(true);

      // Last call should clear the flag
      const lastUpdate = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(lastUpdate?.updateInProgress).toBe(false);
    });

    it("should have updateStartedAt as valid ISO 8601 timestamp", async () => {
      await coordinator.updateRepository("test-repo");

      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const firstUpdate = updateCalls[0]?.[0] as RepositoryInfo | undefined;

      expect(firstUpdate?.updateStartedAt).toBeDefined();
      // Validate ISO 8601 format
      const updateStartedAt = firstUpdate!.updateStartedAt as string;
      const date = new Date(updateStartedAt);
      expect(date.toISOString()).toBe(updateStartedAt);
    });
  });

  describe("lastIncrementalUpdateAt (#605)", () => {
    // Added, modified, upserted, error count, eligible count
    it.each([
      ["eligible files were all filtered out", "incomplete", 0, 0, 0, 0, 3],
      ["no chunks were stored", "incomplete", 1, 1, 0, 1, 2],
      ["no file was processed", "failed", 0, 0, 0, 1, 2],
      ["every processed file had an error", "failed", 0, 1, 1, 2, 1],
      ["the update succeeded", "updated", 1, 0, 1, 0, 1],
      ["some files had errors", "updated", 1, 1, 1, 1, 2],
      ["nothing in the diff is indexable", "updated", 0, 0, 0, 0, 0],
    ] as const)(
      "should advance only when the index did: %s",
      async (_case, status, filesAdded, filesModified, chunksUpserted, errors, eligibleChanges) => {
        mockUpdatePipeline.processChanges = mock(async () => ({
          stats: {
            filesAdded,
            filesModified,
            filesDeleted: 0,
            chunksUpserted,
            chunksDeleted: 0,
            durationMs: 1,
          },
          errors: Array.from({ length: errors }, (_, i) => ({ path: `f${i}.ts`, error: "boom" })),
          filterStats: {
            totalChanges: 3,
            eligibleChanges,
            filteredChanges: filesAdded + filesModified,
            skippedChanges: 0,
          },
        }));

        const result = await coordinator.updateRepository("test-repo");

        expect(result.status).toBe(status);
        const advanced = repoState?.lastIncrementalUpdateAt !== testRepo.lastIncrementalUpdateAt;
        expect(advanced).toBe(status === "updated");
      }
    );
  });

  describe("SHA advancement guard", () => {
    it("should count files once when a held-back update is retried (#605)", async () => {
      const run = (chunksUpserted: number, errors: UpdateResult["errors"]): UpdateResult => ({
        stats: {
          filesAdded: 5,
          filesModified: 0,
          filesDeleted: 2,
          chunksUpserted,
          chunksDeleted: 0,
          durationMs: 1,
        },
        errors,
        filterStats: {
          totalChanges: 7,
          eligibleChanges: 7,
          filteredChanges: 7,
          skippedChanges: 0,
        },
      });

      mockUpdatePipeline.processChanges = mock(async () =>
        run(0, [{ path: "(embedding batch 1/1)", error: "connection reset" }])
      );
      expect((await coordinator.updateRepository("test-repo")).status).toBe("incomplete");
      expect(repoState?.fileCount).toBe(testRepo.fileCount);

      mockUpdatePipeline.processChanges = mock(async () => run(5, []));
      expect((await coordinator.updateRepository("test-repo")).status).toBe("updated");
      expect(repoState?.fileCount).toBe(testRepo.fileCount + 5 - 2);
    });

    it("should NOT advance SHA when eligible files were filtered out", async () => {
      // Pipeline returns 0 processed, 0 errors, but filterStats shows eligible > 0
      mockUpdatePipeline.processChanges = mock(async () => ({
        stats: {
          filesAdded: 0,
          filesModified: 0,
          filesDeleted: 0,
          chunksUpserted: 0,
          chunksDeleted: 0,
          durationMs: 100,
        },
        errors: [],
        filterStats: {
          totalChanges: 10,
          eligibleChanges: 8,
          filteredChanges: 0,
          skippedChanges: 10,
        },
      }));

      const result = await coordinator.updateRepository("test-repo");

      // SHA should NOT be advanced
      expect(result.status).toBe("incomplete");

      // Verify metadata was NOT updated with new commit SHA
      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(updatedRepo).toBeDefined();
      if (updatedRepo) {
        // SHA should remain at the old value
        expect(updatedRepo.lastIndexedCommitSha).toBe(testRepo.lastIndexedCommitSha);
        // Status should be "ready" (index is fine, just stale)
        expect(updatedRepo.status).toBe("ready");
      }
    });

    it("should advance SHA when no eligible files exist in diff", async () => {
      // Diff has only non-indexable files (e.g., .svg, .bmp), eligible = 0, processed = 0
      // SHA should advance normally since there's nothing to index
      mockUpdatePipeline.processChanges = mock(async () => ({
        stats: {
          filesAdded: 0,
          filesModified: 0,
          filesDeleted: 0,
          chunksUpserted: 0,
          chunksDeleted: 0,
          durationMs: 50,
        },
        errors: [],
        filterStats: {
          totalChanges: 5,
          eligibleChanges: 0,
          filteredChanges: 0,
          skippedChanges: 5,
        },
      }));

      const result = await coordinator.updateRepository("test-repo");

      // SHA should be advanced (no eligible files = nothing was lost)
      expect(result.status).toBe("updated");

      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(updatedRepo).toBeDefined();
      if (updatedRepo) {
        expect(updatedRepo.lastIndexedCommitSha).toBe(headCommit.sha);
      }
    });

    it("should advance SHA on partial success (some files processed with errors)", async () => {
      // Some files processed successfully with some errors = partial success
      mockUpdatePipeline.processChanges = mock(async () => ({
        stats: {
          filesAdded: 3,
          filesModified: 1,
          filesDeleted: 0,
          chunksUpserted: 20,
          chunksDeleted: 0,
          durationMs: 500,
        },
        errors: [{ path: "file1.ts", error: "Parse error" }],
        filterStats: {
          totalChanges: 6,
          eligibleChanges: 5,
          filteredChanges: 5,
          skippedChanges: 1,
        },
      }));

      const result = await coordinator.updateRepository("test-repo");

      // SHA should advance (partial success is still progress)
      expect(result.status).toBe("updated");

      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(updatedRepo).toBeDefined();
      if (updatedRepo) {
        expect(updatedRepo.lastIndexedCommitSha).toBe(headCommit.sha);
        // Partial success = "ready" (still usable for search)
        expect(updatedRepo.status).toBe("ready");
      }
    });

    it("should set repo status 'ready' on partial success (not 'error')", async () => {
      // This test verifies the status fix: partial success should NOT mark repo as "error"
      mockUpdatePipeline.processChanges = mock(async () => ({
        stats: {
          filesAdded: 5,
          filesModified: 2,
          filesDeleted: 1,
          chunksUpserted: 40,
          chunksDeleted: 5,
          durationMs: 1000,
        },
        errors: [
          { path: "file1.ts", error: "Parse error" },
          { path: "file2.ts", error: "Read error" },
        ],
        filterStats: {
          totalChanges: 10,
          eligibleChanges: 10,
          filteredChanges: 10,
          skippedChanges: 0,
        },
      }));

      const result = await coordinator.updateRepository("test-repo");

      // Result should be "updated" (not "failed") since some files succeeded
      expect(result.status).toBe("updated");

      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(updatedRepo).toBeDefined();
      if (updatedRepo) {
        // Repo status should be "ready" (not "error") for partial success
        expect(updatedRepo.status).toBe("ready");
      }
    });

    it("should record 'incomplete' history status when guard triggers", async () => {
      mockUpdatePipeline.processChanges = mock(async () => ({
        stats: {
          filesAdded: 0,
          filesModified: 0,
          filesDeleted: 0,
          chunksUpserted: 0,
          chunksDeleted: 0,
          durationMs: 80,
        },
        errors: [],
        filterStats: {
          totalChanges: 15,
          eligibleChanges: 12,
          filteredChanges: 0,
          skippedChanges: 15,
        },
      }));

      await coordinator.updateRepository("test-repo");

      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      const historyEntry = updatedRepo?.updateHistory?.[0];
      expect(historyEntry).toBeDefined();
      if (historyEntry) {
        expect(historyEntry.status).toBe("incomplete");
        // newCommit should be same as previousCommit (SHA not advanced)
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        expect(historyEntry.newCommit).toBe(testRepo.lastIndexedCommitSha!);
        expect(historyEntry.eligibleFileCount).toBe(12);
        expect(historyEntry.skippedFileCount).toBe(15);
      }
    });

    it("should NOT advance SHA when changed files stored zero chunks with errors (issue #589)", async () => {
      // Shape of the 2026-06-05 Muzehub-code incident: 139 files changed, the
      // embed/store step failed wholesale, chunk deletes had already run.
      mockUpdatePipeline.processChanges = mock(async () => ({
        stats: {
          filesAdded: 9,
          filesModified: 130,
          filesDeleted: 0,
          chunksUpserted: 0,
          chunksDeleted: 945,
          durationMs: 113808,
        },
        errors: [
          {
            path: "(embedding batch 1/18)",
            error: "Client error: 400 Invalid 'input[8]': maximum input length is 8192 tokens.",
          },
        ],
        filterStats: {
          totalChanges: 139,
          eligibleChanges: 139,
          filteredChanges: 139,
          skippedChanges: 0,
        },
      }));

      const result = await coordinator.updateRepository("test-repo");

      expect(result.status).toBe("incomplete");

      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(updatedRepo).toBeDefined();
      if (updatedRepo) {
        // SHA must remain at the old value so the next update retries the diff
        expect(updatedRepo.lastIndexedCommitSha).toBe(testRepo.lastIndexedCommitSha);
        // Repo stays searchable - existing chunks are intact
        expect(updatedRepo.status).toBe("ready");
        expect(updatedRepo.errorMessage).toContain("no chunks were stored");

        // History records "incomplete" (review H1): a zeroUpsertFailure now
        // classifies as "incomplete" rather than "partial"/"failed" so the repo
        // status stays "ready" and the commit pointer does not move.
        const historyEntry = updatedRepo.updateHistory?.[0];
        expect(historyEntry?.status).toBe("incomplete");
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        expect(historyEntry?.newCommit).toBe(testRepo.lastIndexedCommitSha);
      }
    });

    it("should advance SHA for delete-only updates with zero upserts", async () => {
      // Deletions legitimately store no chunks; errors elsewhere must not
      // trigger the zero-upsert guard when no added/modified files exist.
      mockUpdatePipeline.processChanges = mock(async () => ({
        stats: {
          filesAdded: 0,
          filesModified: 0,
          filesDeleted: 3,
          chunksUpserted: 0,
          chunksDeleted: 12,
          durationMs: 90,
        },
        errors: [{ path: "old/gone.ts", error: "Graph cleanup warning" }],
        filterStats: {
          totalChanges: 3,
          eligibleChanges: 3,
          filteredChanges: 3,
          skippedChanges: 0,
        },
      }));

      const result = await coordinator.updateRepository("test-repo");

      expect(result.status).toBe("updated");

      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(updatedRepo?.lastIndexedCommitSha).toBe(headCommit.sha);
    });

    it("should advance SHA when some chunks were stored despite batch errors", async () => {
      // Per-batch isolation: one failed batch, others stored. Progress was
      // made, so the SHA advances and the run records partial status.
      mockUpdatePipeline.processChanges = mock(async () => ({
        stats: {
          filesAdded: 5,
          filesModified: 20,
          filesDeleted: 0,
          chunksUpserted: 150,
          chunksDeleted: 130,
          durationMs: 60000,
        },
        errors: [{ path: "(embedding batch 2/3)", error: "rate limit" }],
        filterStats: {
          totalChanges: 25,
          eligibleChanges: 25,
          filteredChanges: 25,
          skippedChanges: 0,
        },
      }));

      const result = await coordinator.updateRepository("test-repo");

      expect(result.status).toBe("updated");

      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      expect(updatedRepo?.lastIndexedCommitSha).toBe(headCommit.sha);
      expect(updatedRepo?.status).toBe("ready");
    });

    it("should include skippedFileCount and eligibleFileCount in history entry", async () => {
      // Normal successful update with some filtered files
      await coordinator.updateRepository("test-repo");

      const updateCalls = (mockRepositoryService.updateRepository as ReturnType<typeof mock>).mock
        .calls;
      const updatedRepo = updateCalls[updateCalls.length - 1]?.[0] as RepositoryInfo | undefined;
      const historyEntry = updatedRepo?.updateHistory?.[0];
      expect(historyEntry).toBeDefined();
      if (historyEntry) {
        expect(historyEntry.skippedFileCount).toBe(0);
        expect(historyEntry.eligibleFileCount).toBe(3);
      }
    });
  });

  describe("non-GitHub and local path updates (buildLocalGitComparison)", () => {
    const HEAD_SHA = "def456abc123def456abc123def456abc123def4";

    /** Build a minimal SimpleGit mock for a given set of return values. */
    function makeGitMock(overrides: {
      fetchResult?: unknown;
      fetchError?: Error;
      revparseResult?: string;
      logLatest?: { message: string; author_name: string; date: string } | null;
      diffResult?: string;
      diffError?: Error;
      logBetweenTotal?: number;
    }) {
      return {
        fetch: mock(async (_args: string[]) => {
          if (overrides.fetchError) throw overrides.fetchError;
          return overrides.fetchResult ?? {};
        }),
        revparse: mock(async (_args: string[]) => overrides.revparseResult ?? HEAD_SHA),
        log: mock(async (argsOrOpts: unknown) => {
          // Single-commit lookup: git.log([sha, "-1"])
          if (Array.isArray(argsOrOpts)) {
            return {
              latest: overrides.logLatest ?? {
                message: "chore: update",
                author_name: "Dev",
                date: "2025-01-01T00:00:00.000Z",
              },
              total: 1,
              all: [],
              hash: HEAD_SHA,
            };
          }
          // Range lookup: git.log({ from, to })
          return { total: overrides.logBetweenTotal ?? 2, latest: null, all: [], hash: "" };
        }),
        // The only raw command is the name-status diff
        raw: mock(async (_args: string[]) => {
          if (overrides.diffError) throw overrides.diffError;
          return overrides.diffResult ?? "";
        }),
        pull: mock(async () => ({ summary: { changes: 0, insertions: 0, deletions: 0 } })),
      };
    }

    it("(a) should complete a successful non-GitHub (GitLab) update", async () => {
      const gitLabRepo: RepositoryInfo = {
        ...testRepo,
        url: "https://gitlab.com/owner/repo.git",
        localPath: "/repos/gitlab-repo",
      };
      mockRepositoryService.getRepository = mock(async () => gitLabRepo);

      const mockGit = makeGitMock({
        diffResult: "M\tsrc/updated.ts\nA\tsrc/added.ts\nD\tsrc/removed.ts\n",
        logBetweenTotal: 3,
      });
      const gitFactory = mock((_path: string) => mockGit);

      const nonGitHubCoordinator = new IncrementalUpdateCoordinator(
        mockGitHubClient,
        mockRepositoryService,
        mockUpdatePipeline,
        {
          customGitPull: mock(async () => {}),
          simpleGitFactory: gitFactory as unknown as (
            path: string
          ) => import("simple-git").SimpleGit,
        }
      );

      const result = await nonGitHubCoordinator.updateRepository("test-repo");

      expect(result.status).toBe("updated");
      // fetch should be called (non-local-path repo)
      expect(mockGit.fetch.mock.calls.length).toBeGreaterThan(0);
      // revparse should use origin/main (not HEAD)
      const revparseArg = mockGit.revparse.mock.calls[0]?.[0];
      expect(revparseArg?.[0]).toContain("origin/");
    });

    it("(b) should skip git pull and use HEAD for local path repos", async () => {
      const localRepo: RepositoryInfo = {
        ...testRepo,
        url: "/local/path/to/repo",
        localPath: "/local/path/to/repo",
      };
      mockRepositoryService.getRepository = mock(async () => localRepo);

      const mockGit = makeGitMock({
        diffResult: "M\tsrc/file.ts\n",
      });
      const customPull = mock(async () => {});
      const gitFactory = mock((_path: string) => mockGit);

      const localCoordinator = new IncrementalUpdateCoordinator(
        mockGitHubClient,
        mockRepositoryService,
        mockUpdatePipeline,
        {
          customGitPull: customPull,
          simpleGitFactory: gitFactory as unknown as (
            path: string
          ) => import("simple-git").SimpleGit,
        }
      );

      const result = await localCoordinator.updateRepository("test-repo");

      expect(result.status).toBe("updated");
      // fetch should NOT be called for local-path repos
      expect(mockGit.fetch.mock.calls.length).toBe(0);
      // revparse should use HEAD (not origin/branch)
      const revparseArg = mockGit.revparse.mock.calls[0]?.[0];
      expect(revparseArg?.[0]).toBe("HEAD");
      // git pull (customGitPull) should NOT be called for local-path repos
      expect(customPull.mock.calls.length).toBe(0);
    });

    it("(c) should refuse the update when the base commit is unreachable (#605)", async () => {
      const gitLabRepo: RepositoryInfo = {
        ...testRepo,
        url: "https://gitlab.com/owner/repo.git",
        localPath: "/repos/gitlab-repo",
      };
      mockRepositoryService.getRepository = mock(async () => gitLabRepo);

      const mockGit = makeGitMock({
        diffError: new Error("fatal: unknown object abc123"),
      });
      const gitFactory = mock((_path: string) => mockGit);

      const coordinator2 = new IncrementalUpdateCoordinator(
        mockGitHubClient,
        mockRepositoryService,
        mockUpdatePipeline,
        {
          customGitPull: mock(async () => {}),
          simpleGitFactory: gitFactory as unknown as (
            path: string
          ) => import("simple-git").SimpleGit,
        }
      );

      const error = await coordinator2.updateRepository("test-repo").catch((e: unknown) => e);

      // A list of the current files would miss deletions, so there is no fallback
      expect(error).toBeInstanceOf(GitPullError);
      expect(mockUpdatePipeline.processChanges).not.toHaveBeenCalled();
    });

    it("(d) should parse renamed files from diff output", async () => {
      const gitLabRepo: RepositoryInfo = {
        ...testRepo,
        url: "https://gitlab.com/owner/repo.git",
        localPath: "/repos/gitlab-repo",
      };
      mockRepositoryService.getRepository = mock(async () => gitLabRepo);

      const mockGit = makeGitMock({
        diffResult: "R\tsrc/old-name.ts\tsrc/new-name.ts\n",
      });
      const gitFactory = mock((_path: string) => mockGit);

      const coordinator3 = new IncrementalUpdateCoordinator(
        mockGitHubClient,
        mockRepositoryService,
        mockUpdatePipeline,
        {
          customGitPull: mock(async () => {}),
          simpleGitFactory: gitFactory as unknown as (
            path: string
          ) => import("simple-git").SimpleGit,
        }
      );

      const result = await coordinator3.updateRepository("test-repo");

      expect(result.status).toBe("updated");
      const pipelineCalls = (mockUpdatePipeline.processChanges as ReturnType<typeof mock>).mock
        .calls;
      const changes = pipelineCalls[pipelineCalls.length - 1]?.[0] as
        | { path: string; status: string; previousPath?: string }[]
        | undefined;
      expect(changes?.length).toBe(1);
      expect(changes?.[0]?.status).toBe("renamed");
      expect(changes?.[0]?.path).toBe("src/new-name.ts");
      expect(changes?.[0]?.previousPath).toBe("src/old-name.ts");
    });
  });

  describe("updateLocalClone authenticated origin refresh (PAT rotation)", () => {
    // Minimal SimpleGit mock recording call order so we can assert that the
    // origin URL is refreshed with the resolved PAT *before* git pull runs.
    function makeMockGit() {
      const order: string[] = [];
      const git = {
        remote: mock(async (_args: string[]) => {
          order.push("remote");
          return "";
        }),
        pull: mock(async (_remote: string, _branch: string) => {
          order.push("pull");
          return { files: [], insertions: 0, deletions: 0, summary: {} };
        }),
      };
      return { git, order };
    }

    it("refreshes origin with the resolved PAT before pulling, overriding a stale embedded token", async () => {
      const { git, order } = makeMockGit();
      const coord = new IncrementalUpdateCoordinator(
        mockGitHubClient,
        mockRepositoryService,
        mockUpdatePipeline,
        {
          githubPat: "ghp_freshtoken",
          simpleGitFactory: () => git as unknown as import("simple-git").SimpleGit,
        }
      );

      // Call the private method directly to isolate the clone-refresh behavior.
      await (
        coord as unknown as {
          updateLocalClone: (localPath: string, branch: string, url: string) => Promise<void>;
        }
      ).updateLocalClone("/repos/test-repo", "main", "https://github.com/owner/test-repo.git");

      // set-url called with an authenticated URL carrying the fresh PAT
      expect(git.remote).toHaveBeenCalledTimes(1);
      const remoteArgs = (git.remote as ReturnType<typeof mock>).mock.calls[0]?.[0] as string[];
      expect(remoteArgs[0]).toBe("set-url");
      expect(remoteArgs[1]).toBe("origin");
      expect(remoteArgs[2]).toContain("ghp_freshtoken");
      expect(remoteArgs[2]).toContain("x-oauth-basic");

      // pull happened after the refresh
      expect(git.pull).toHaveBeenCalledWith("origin", "main");
      expect(order).toEqual(["remote", "pull"]);
    });

    it("does not rewrite origin when no PAT is configured (public/SSH repo)", async () => {
      const { git, order } = makeMockGit();
      const coord = new IncrementalUpdateCoordinator(
        mockGitHubClient,
        mockRepositoryService,
        mockUpdatePipeline,
        {
          // no githubPat / gitPat
          simpleGitFactory: () => git as unknown as import("simple-git").SimpleGit,
        }
      );

      await (
        coord as unknown as {
          updateLocalClone: (localPath: string, branch: string, url: string) => Promise<void>;
        }
      ).updateLocalClone("/repos/test-repo", "main", "https://github.com/owner/test-repo.git");

      expect(git.remote).not.toHaveBeenCalled();
      expect(git.pull).toHaveBeenCalledWith("origin", "main");
      expect(order).toEqual(["pull"]);
    });
  });

  describe("per-repository embedding provider (issue #591)", () => {
    it("passes the repository's embedding metadata to the pipeline as repoEmbedding", async () => {
      // Repository indexed with a non-default provider — the pipeline needs
      // this metadata as the fallback when the collection has no embedding
      // metadata of its own (legacy collections).
      mockRepositoryService.getRepository = mock(async () => ({
        ...testRepo,
        embeddingProvider: "transformersjs",
        embeddingModel: "Xenova/all-MiniLM-L6-v2",
        embeddingDimensions: 384,
      }));

      await coordinator.updateRepository("test-repo");

      const callOptions = (mockUpdatePipeline.processChanges as ReturnType<typeof mock>).mock
        .calls[0]?.[1] as UpdateOptions | undefined;
      expect(callOptions?.repoEmbedding).toEqual({
        provider: "transformersjs",
        model: "Xenova/all-MiniLM-L6-v2",
        dimensions: 384,
      });
    });

    it("passes undefined embedding fields for repositories without provider metadata", async () => {
      // testRepo predates per-repository provider support — fields absent
      await coordinator.updateRepository("test-repo");

      const callOptions = (mockUpdatePipeline.processChanges as ReturnType<typeof mock>).mock
        .calls[0]?.[1] as UpdateOptions | undefined;
      expect(callOptions?.repoEmbedding).toEqual({
        provider: undefined,
        model: undefined,
        dimensions: undefined,
      });
    });
  });
});
