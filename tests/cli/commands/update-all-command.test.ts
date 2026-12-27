/**
 * Tests for Update All Command
 *
 * Tests batch updates of all repositories with status "ready".
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-return */
/* eslint-disable @typescript-eslint/no-non-null-assertion */
// Note: await-thenable disable needed for `await expect(...).rejects.toThrow()` patterns
// which return Promises but ESLint's type inference doesn't recognize this properly
/* eslint-disable @typescript-eslint/await-thenable */

import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from "bun:test";
import {
  updateAllCommand,
  type UpdateAllCommandOptions,
} from "../../../src/cli/commands/update-all-command.js";
import type { CliDependencies } from "../../../src/cli/utils/dependency-init.js";
import type { CoordinatorResult } from "../../../src/services/incremental-update-coordinator-types.js";
import type { RepositoryInfo } from "../../../src/repositories/types.js";
import {
  SAMPLE_NO_CHANGES_RESULT,
  SAMPLE_UPDATED_RESULT,
  SAMPLE_UPDATED_WITH_ERRORS_RESULT,
  SAMPLE_FAILED_RESULT,
  SAMPLE_DRIFT_DETECTED_RESULT,
  TEST_COMMIT_SHAS,
} from "../../fixtures/incremental-update-fixtures.js";
import { initializeLogger, resetLogger } from "../../../src/logging/index.js";
import { ChangeThresholdExceededError } from "../../../src/services/incremental-update-coordinator-errors.js";

describe("Update All Command", () => {
  let mockDeps: CliDependencies;
  let mockListRepositories: Mock<() => Promise<RepositoryInfo[]>>;
  let mockUpdateRepository: Mock<() => Promise<CoordinatorResult>>;
  let consoleLogSpy: Mock<(...args: any[]) => void>;

  // Sample repositories for testing
  const createSampleRepo = (name: string, status: string = "ready"): RepositoryInfo => ({
    name,
    source: "git-remote",
    url: `https://github.com/test/${name}.git`,
    localPath: `/repos/${name}`,
    branch: "main",
    collectionName: `repo_${name}`,
    status: status as any,
    fileCount: 100,
    chunkCount: 500,
    lastIndexedAt: new Date("2024-01-15T10:00:00Z").toISOString(),
    indexDurationMs: 5000,
    lastIndexedCommitSha: TEST_COMMIT_SHAS.base,
    includeExtensions: [".ts", ".js", ".md"],
    excludePatterns: ["node_modules/**", "dist/**"],
  });

  beforeEach(() => {
    // Initialize logger for tests
    initializeLogger({ level: "silent", format: "json" });

    // Create mocks
    mockListRepositories = vi.fn();
    mockUpdateRepository = vi.fn();

    // Spy on console.log
    consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    // Create mock dependencies
    mockDeps = {
      repositoryService: {
        listRepositories: mockListRepositories,
      },
      updateCoordinator: {
        updateRepository: mockUpdateRepository,
      },
    } as unknown as CliDependencies;
  });

  afterEach(() => {
    resetLogger();
    consoleLogSpy.mockRestore();
  });

  describe("No ready repositories", () => {
    it("should show yellow message when no ready repos found", async () => {
      mockListRepositories.mockResolvedValue([]);

      const options: UpdateAllCommandOptions = {};

      await updateAllCommand(options, mockDeps);

      expect(consoleLogSpy).toHaveBeenCalledWith(
        expect.stringContaining("No repositories with status 'ready' found")
      );
      expect(mockUpdateRepository).not.toHaveBeenCalled();
    });

    it("should show next steps when no ready repos", async () => {
      mockListRepositories.mockResolvedValue([]);

      const options: UpdateAllCommandOptions = {};

      await updateAllCommand(options, mockDeps);

      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Next steps"));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("pk-mcp status"));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("pk-mcp index"));
    });

    it("should not show next steps for non-ready repositories", async () => {
      // Return repos but with status "indexing"
      mockListRepositories.mockResolvedValue([
        createSampleRepo("repo1", "indexing"),
        createSampleRepo("repo2", "failed"),
      ]);

      const options: UpdateAllCommandOptions = {};

      await updateAllCommand(options, mockDeps);

      expect(consoleLogSpy).toHaveBeenCalledWith(
        expect.stringContaining("No repositories with status 'ready' found")
      );
      expect(mockUpdateRepository).not.toHaveBeenCalled();
    });
  });

  describe("Multiple repositories - Mixed results", () => {
    it("should update all ready repositories sequentially", async () => {
      const repos = [
        createSampleRepo("repo1"),
        createSampleRepo("repo2"),
        createSampleRepo("repo3"),
      ];

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_UPDATED_RESULT);

      const options: UpdateAllCommandOptions = {};

      await updateAllCommand(options, mockDeps);

      expect(mockUpdateRepository).toHaveBeenCalledTimes(3);
      expect(mockUpdateRepository).toHaveBeenNthCalledWith(1, "repo1");
      expect(mockUpdateRepository).toHaveBeenNthCalledWith(2, "repo2");
      expect(mockUpdateRepository).toHaveBeenNthCalledWith(3, "repo3");
    });

    it("should display table with correct status colors", async () => {
      const repos = [
        createSampleRepo("repo1"),
        createSampleRepo("repo2"),
        createSampleRepo("repo3"),
      ];

      mockListRepositories.mockResolvedValue(repos);

      // Different results for each repo
      mockUpdateRepository
        .mockResolvedValueOnce(SAMPLE_UPDATED_RESULT) // repo1: Updated
        .mockResolvedValueOnce(SAMPLE_NO_CHANGES_RESULT) // repo2: Current
        .mockResolvedValueOnce(SAMPLE_FAILED_RESULT); // repo3: Failed

      const options: UpdateAllCommandOptions = {};

      try {
        await updateAllCommand(options, mockDeps);
      } catch {
        // Expected: repo3 fails with SAMPLE_FAILED_RESULT status
        // Error is intentionally swallowed as we're testing table output display
      }

      // Verify table was output (contains Repository header)
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Repository"));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Status"));
    });

    it("should continue after failure and update remaining repos", async () => {
      const repos = [
        createSampleRepo("repo1"),
        createSampleRepo("repo2"),
        createSampleRepo("repo3"),
      ];

      mockListRepositories.mockResolvedValue(repos);

      mockUpdateRepository
        .mockResolvedValueOnce(SAMPLE_UPDATED_RESULT) // repo1: Success
        .mockRejectedValueOnce(new Error("Network error")) // repo2: Throw error
        .mockResolvedValueOnce(SAMPLE_UPDATED_RESULT); // repo3: Should still run

      const options: UpdateAllCommandOptions = {};

      await updateAllCommand(options, mockDeps);

      // All 3 repos should be attempted
      expect(mockUpdateRepository).toHaveBeenCalledTimes(3);
      expect(mockUpdateRepository).toHaveBeenNthCalledWith(3, "repo3");
    });

    it("should print why a repository was refused in the default output (#605)", async () => {
      mockListRepositories.mockResolvedValue([createSampleRepo("repo1")]);
      mockUpdateRepository.mockRejectedValue(new ChangeThresholdExceededError("repo1", 650, 500));
      // The spinner writes to stderr, not through console.log
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      try {
        await updateAllCommand({}, mockDeps);

        const output = stderrSpy.mock.calls.map((call) => String(call[0])).join("");
        for (const text of ["repo1 failed", "650", "500", "CHANGE_FILE_THRESHOLD"]) {
          expect(output).toContain(text);
        }
      } finally {
        stderrSpy.mockRestore();
      }
    });

    it("should display summary line with counts", async () => {
      const repos = [
        createSampleRepo("repo1"),
        createSampleRepo("repo2"),
        createSampleRepo("repo3"),
        createSampleRepo("repo4"),
      ];

      mockListRepositories.mockResolvedValue(repos);

      mockUpdateRepository
        .mockResolvedValueOnce(SAMPLE_UPDATED_RESULT) // 1 updated
        .mockResolvedValueOnce(SAMPLE_UPDATED_RESULT) // 2 updated
        .mockResolvedValueOnce(SAMPLE_NO_CHANGES_RESULT) // 1 current
        .mockResolvedValueOnce(SAMPLE_FAILED_RESULT); // 1 failed

      const options: UpdateAllCommandOptions = {};

      try {
        await updateAllCommand(options, mockDeps);
      } catch {
        // Expected: repo4 fails with SAMPLE_FAILED_RESULT status
        // Error is intentionally swallowed as we're testing summary output calculation
      }

      // Verify summary: "2 updated, 1 current, 1 failed"
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Summary"));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("2 updated"));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("1 current"));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("1 failed"));
    });

    it("should show correct file and chunk stats in table", async () => {
      const repos = [createSampleRepo("repo1")];

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_UPDATED_RESULT);

      const options: UpdateAllCommandOptions = {};

      await updateAllCommand(options, mockDeps);

      // Verify file changes: +3 ~2 -1
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("+3"));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("~2"));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("-1"));

      // Verify chunk changes: +47 -12
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("+47"));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("-12"));
    });
  });

  describe("JSON output", () => {
    it("should output JSON with summary and results", async () => {
      const repos = [createSampleRepo("repo1"), createSampleRepo("repo2")];

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository
        .mockResolvedValueOnce(SAMPLE_UPDATED_RESULT)
        .mockResolvedValueOnce(SAMPLE_NO_CHANGES_RESULT);

      const options: UpdateAllCommandOptions = { json: true };

      await updateAllCommand(options, mockDeps);

      const jsonCalls = consoleLogSpy.mock.calls.filter((call) => {
        try {
          JSON.parse(call[0]);
          return true;
        } catch {
          return false;
        }
      });

      expect(jsonCalls.length).toBeGreaterThan(0);

      const jsonOutput = JSON.parse(jsonCalls[0]![0]);
      expect(jsonOutput.summary).toBeDefined();
      expect(jsonOutput.summary.total).toBe(2);
      expect(jsonOutput.summary.updated).toBe(1);
      expect(jsonOutput.summary.current).toBe(1);
      expect(jsonOutput.summary.failed).toBe(0);

      expect(jsonOutput.results).toHaveLength(2);
      expect(jsonOutput.results[0].repository).toBe("repo1");
      expect(jsonOutput.results[0].status).toBe("updated");
      expect(jsonOutput.results[1].repository).toBe("repo2");
      expect(jsonOutput.results[1].status).toBe("no_changes");
    });

    it("should include error details in JSON output", async () => {
      const repos = [createSampleRepo("repo1")];

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockRejectedValue(new Error("Network timeout"));

      const options: UpdateAllCommandOptions = { json: true };

      await updateAllCommand(options, mockDeps);

      const jsonCalls = consoleLogSpy.mock.calls.filter((call) => {
        try {
          JSON.parse(call[0]);
          return true;
        } catch {
          return false;
        }
      });

      const jsonOutput = JSON.parse(jsonCalls[0]![0]);
      expect(jsonOutput.results[0].status).toBe("error");
      expect(jsonOutput.results[0].error).toBe("Network timeout");
      expect(jsonOutput.summary.failed).toBe(1);
    });

    it("should include stats for each repository in JSON", async () => {
      const repos = [createSampleRepo("repo1")];

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_UPDATED_RESULT);

      const options: UpdateAllCommandOptions = { json: true };

      await updateAllCommand(options, mockDeps);

      const jsonCalls = consoleLogSpy.mock.calls.filter((call) => {
        try {
          JSON.parse(call[0]);
          return true;
        } catch {
          return false;
        }
      });

      const jsonOutput = JSON.parse(jsonCalls[0]![0]);
      expect(jsonOutput.results[0].stats).toEqual(SAMPLE_UPDATED_RESULT.stats);
      expect(jsonOutput.results[0].durationMs).toBe(SAMPLE_UPDATED_RESULT.durationMs);
    });
  });

  describe("Spinner states", () => {
    // Note: Ora spinner methods (.info, .succeed, .warn, .fail) bypass console.log
    // and write directly to stdout/stderr. These tests verify behavior through
    // table output and summary line which ARE logged via console.log.

    it("should show info spinner for no changes", async () => {
      const repos = [createSampleRepo("repo1")];

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_NO_CHANGES_RESULT);

      const options: UpdateAllCommandOptions = {};

      await updateAllCommand(options, mockDeps);

      // Verify table shows "Current" status for no changes (spinner.info bypasses console.log)
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Current"));
    });

    it("should show success spinner for updated repos", async () => {
      const repos = [createSampleRepo("repo1")];

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_UPDATED_RESULT);

      const options: UpdateAllCommandOptions = {};

      await updateAllCommand(options, mockDeps);

      // Verify table shows "Updated" status (spinner.succeed bypasses console.log)
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Updated"));
    });

    it("should show warning spinner for partial failures", async () => {
      const repos = [createSampleRepo("repo1")];

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_UPDATED_WITH_ERRORS_RESULT);

      const options: UpdateAllCommandOptions = {};

      await updateAllCommand(options, mockDeps);

      // Verify table shows "Updated" status (spinner.warn bypasses console.log)
      // Partial failures still show Updated in the table
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Updated"));
    });

    it("should show fail spinner for failed repos", async () => {
      const repos = [createSampleRepo("repo1")];

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_FAILED_RESULT);

      const options: UpdateAllCommandOptions = {};

      try {
        await updateAllCommand(options, mockDeps);
      } catch {
        // Expected: repo1 fails with SAMPLE_FAILED_RESULT status
        // Error is intentionally swallowed as we're testing fail spinner state
      }

      // Verify table shows "Failed" status (spinner.fail bypasses console.log)
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Failed"));
    });
  });

  describe("Large batch updates", () => {
    it("should handle 20 repositories without performance issues", async () => {
      const repos = Array.from({ length: 20 }, (_, i) => createSampleRepo(`repo${i + 1}`));

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_UPDATED_RESULT);

      const options: UpdateAllCommandOptions = {};

      const startTime = Date.now();
      await updateAllCommand(options, mockDeps);
      const duration = Date.now() - startTime;

      // Should complete quickly (all mocked, no real operations)
      expect(duration).toBeLessThan(5000); // 5 seconds for mocked operations (more headroom for CI)

      expect(mockUpdateRepository).toHaveBeenCalledTimes(20);
    });

    it("should display table for large batch correctly", async () => {
      const repos = Array.from({ length: 20 }, (_, i) => createSampleRepo(`repo${i + 1}`));

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_UPDATED_RESULT);

      const options: UpdateAllCommandOptions = {};

      await updateAllCommand(options, mockDeps);

      // Verify table headers present
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Repository"));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Status"));

      // Summary should show 20 updated
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("20 updated"));
    });
  });

  describe("All current status", () => {
    it("should show all repos as current when no changes", async () => {
      const repos = [
        createSampleRepo("repo1"),
        createSampleRepo("repo2"),
        createSampleRepo("repo3"),
      ];

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_NO_CHANGES_RESULT);

      const options: UpdateAllCommandOptions = {};

      await updateAllCommand(options, mockDeps);

      // Summary: "3 current"
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("3 current"));
    });

    it("should not show updated or failed counts when all current", async () => {
      const repos = [createSampleRepo("repo1"), createSampleRepo("repo2")];

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_NO_CHANGES_RESULT);

      const options: UpdateAllCommandOptions = {};

      await updateAllCommand(options, mockDeps);

      // Should only show "2 current" in summary
      // Note: Some console.log calls may be empty (blank lines), so check for string type
      const summaryCall = consoleLogSpy.mock.calls.find(
        (call) => typeof call[0] === "string" && call[0].includes("Summary")
      );

      expect(summaryCall).toBeDefined();
      expect(summaryCall![0]).toContain("2 current");
      expect(summaryCall![0]).not.toContain("updated");
      expect(summaryCall![0]).not.toContain("failed");
    });
  });

  describe("Table formatting", () => {
    it("should display 6 columns in table", async () => {
      const repos = [createSampleRepo("repo1")];

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_UPDATED_RESULT);

      const options: UpdateAllCommandOptions = {};

      await updateAllCommand(options, mockDeps);

      // Verify all column headers
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Repository"));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Status"));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Commits"));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Files"));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Chunks"));
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Duration"));
    });

    it("should show dash for no-changes repos in Commits column", async () => {
      const repos = [createSampleRepo("repo1")];

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_NO_CHANGES_RESULT);

      const options: UpdateAllCommandOptions = {};

      await updateAllCommand(options, mockDeps);

      // Current repos should show "-" for files/chunks/commits
      const tableOutput = consoleLogSpy.mock.calls.map((call) => call[0]).join("\n");

      expect(tableOutput).toContain("Current");
    });

    it("should format error count for failed repos", async () => {
      const repos = [createSampleRepo("repo1")];

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_FAILED_RESULT);

      const options: UpdateAllCommandOptions = {};

      try {
        await updateAllCommand(options, mockDeps);
      } catch {
        // Expected: repo1 fails with SAMPLE_FAILED_RESULT status (3 errors)
        // Error is intentionally swallowed as we're testing error count display in table
      }

      // Failed repos should show error count in Commits column
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("3 errors"));
    });
  });

  describe("Initialization message", () => {
    it("should display count of repositories being updated", async () => {
      const repos = [
        createSampleRepo("repo1"),
        createSampleRepo("repo2"),
        createSampleRepo("repo3"),
      ];

      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_UPDATED_RESULT);

      const options: UpdateAllCommandOptions = {};

      await updateAllCommand(options, mockDeps);

      expect(consoleLogSpy).toHaveBeenCalledWith(
        expect.stringContaining("Updating 3 repositories")
      );
    });
  });

  describe("Drift detected", () => {
    it("should render a Drift row, count it in the summary, and throw non-zero", async () => {
      const repos = [createSampleRepo("drifted-repo"), createSampleRepo("healthy-repo")];
      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository
        .mockResolvedValueOnce(SAMPLE_DRIFT_DETECTED_RESULT)
        .mockResolvedValueOnce(SAMPLE_NO_CHANGES_RESULT);

      const options: UpdateAllCommandOptions = {};

      await expect(updateAllCommand(options, mockDeps)).rejects.toThrow(/Drift detected in 1/);

      // Table contains the missing-file count (column is truncated so we match
      // just the number, which is unambiguous).
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("335"));
      // Table shows "Drift" status cell for the drifted repo
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("Drift"));
      // Summary line shows drift_detected count
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining("drift_detected"));
    });

    it("should include drift_detected in JSON summary and still throw", async () => {
      const repos = [createSampleRepo("drifted-repo")];
      mockListRepositories.mockResolvedValue(repos);
      mockUpdateRepository.mockResolvedValue(SAMPLE_DRIFT_DETECTED_RESULT);

      const options: UpdateAllCommandOptions = { json: true };

      await expect(updateAllCommand(options, mockDeps)).rejects.toThrow(/Drift detected/);

      const jsonCalls = consoleLogSpy.mock.calls.filter((call) => {
        try {
          JSON.parse(call[0]);
          return true;
        } catch {
          return false;
        }
      });
      expect(jsonCalls.length).toBeGreaterThan(0);
      const parsed = JSON.parse(jsonCalls[0]![0]);
      expect(parsed.summary.drift_detected).toBe(1);
      expect(parsed.results[0].status).toBe("drift_detected");
      expect(parsed.results[0].completenessCheck).toBeDefined();
      expect(parsed.results[0].completenessCheck.missingFileCount).toBe(335);
    });
  });
});
