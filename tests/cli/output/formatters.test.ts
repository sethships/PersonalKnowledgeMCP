/**
 * Tests for CLI output formatters
 */

import { describe, it, expect } from "bun:test";
import type { RepositoryInfo } from "../../../src/repositories/types.js";
import type { SearchResult } from "../../../src/services/types.js";
import {
  createHistoryTable,
  createRepositoryTable,
  createSearchResultsTable,
  formatHistoryJson,
  formatRepositoriesJson,
  formatSearchResultsJson,
} from "../../../src/cli/output/formatters.js";

describe("Formatters", () => {
  describe("createRepositoryTable", () => {
    it("should create a table for repositories", () => {
      const repos: RepositoryInfo[] = [
        {
          name: "test-repo",
          source: "git-remote",
          url: "https://github.com/user/test-repo.git",
          localPath: "/data/repos/test-repo",
          collectionName: "test-repo",
          fileCount: 10,
          chunkCount: 50,
          lastIndexedAt: "2024-12-12T00:00:00Z",
          indexDurationMs: 5000,
          status: "ready",
          branch: "main",
          includeExtensions: [".ts", ".js"],
          excludePatterns: ["node_modules/**"],
        },
      ];

      const table = createRepositoryTable(repos);

      expect(table).toContain("test-repo");
      expect(table).toContain("10"); // fileCount
      expect(table).toContain("50"); // chunkCount
      expect(table).toContain("ready");
    });

    it("should show helpful message for empty repository list", () => {
      const table = createRepositoryTable([]);

      expect(table).toContain("No repositories indexed yet");
      expect(table).toContain("Get started");
    });
  });

  describe("last indexed time (#605)", () => {
    const daysAgo = (days: number): string =>
      new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const repoWith = (lastIndexedAt: string, lastIncrementalUpdateAt?: string): RepositoryInfo => ({
      name: "test-repo",
      source: "git-remote",
      url: "https://github.com/user/test-repo.git",
      localPath: "/data/repos/test-repo",
      collectionName: "test-repo",
      fileCount: 10,
      chunkCount: 50,
      lastIndexedAt,
      lastIncrementalUpdateAt,
      indexDurationMs: 5000,
      status: "ready",
      branch: "main",
      includeExtensions: [".ts"],
      excludePatterns: [],
    });

    it("should show the full index time in the table when it is later than the update", () => {
      const table = createRepositoryTable([repoWith(daysAgo(2), daysAgo(5))]);

      expect(table).toContain("2d ago");
      expect(table).not.toContain("5d ago");
    });

    it("should show the incremental update time in the table when it is later", () => {
      const table = createRepositoryTable([repoWith(daysAgo(5), daysAgo(2))]);

      expect(table).toContain("2d ago");
    });

    it("should show the later time when a repository has no update history", () => {
      const repo = repoWith("2025-01-01T00:00:00.000Z", "2025-02-01T00:00:00.000Z");

      expect(createHistoryTable("test-repo", [], repo)).toContain(
        "Last indexed: 2025-02-01 00:00:00"
      );
    });

    it("should expose both raw timestamps in history JSON", () => {
      const repo = repoWith("2025-01-01T00:00:00.000Z", "2025-02-01T00:00:00.000Z");
      const parsed = JSON.parse(formatHistoryJson("test-repo", [], repo)) as {
        repositoryInfo: Partial<RepositoryInfo>;
      };

      expect(parsed.repositoryInfo.lastIndexedAt).toBe("2025-01-01T00:00:00.000Z");
      expect(parsed.repositoryInfo.lastIncrementalUpdateAt).toBe("2025-02-01T00:00:00.000Z");
    });
  });

  describe("createSearchResultsTable", () => {
    it("should create a table for search results", () => {
      const results: SearchResult[] = [
        {
          file_path: "src/test.ts",
          repository: "test-repo",
          content_snippet: "This is a test snippet",
          similarity_score: 0.95,
          chunk_index: 0,
          metadata: {
            file_extension: ".ts",
            file_size_bytes: 1024,
            indexed_at: "2024-12-12T00:00:00Z",
          },
        },
      ];

      const table = createSearchResultsTable(results, 100);

      expect(table).toContain("test-repo");
      expect(table).toContain("src/test.ts");
      expect(table).toContain("test snippet");
      expect(table).toContain("95%"); // Score as percentage
    });

    it("should show helpful message for no results", () => {
      const table = createSearchResultsTable([], 100);

      expect(table).toContain("No results found");
      expect(table).toContain("Tips");
    });
  });

  describe("formatRepositoriesJson", () => {
    it("should format repositories as JSON", () => {
      const repos: RepositoryInfo[] = [
        {
          name: "test-repo",
          source: "git-remote",
          url: "https://github.com/user/test-repo.git",
          localPath: "/data/repos/test-repo",
          collectionName: "test-repo",
          fileCount: 10,
          chunkCount: 50,
          lastIndexedAt: "2024-12-12T00:00:00Z",
          indexDurationMs: 5000,
          status: "ready",
          branch: "main",
          includeExtensions: [".ts"],
          excludePatterns: [],
        },
      ];

      const json = formatRepositoriesJson(repos);
      const parsed = JSON.parse(json) as {
        totalRepositories: number;
        repositories: Array<{ name: string; fileCount: number }>;
      };

      expect(parsed.totalRepositories).toBe(1);
      expect(parsed.repositories).toHaveLength(1);
      expect(parsed.repositories[0]?.name).toBe("test-repo");
      expect(parsed.repositories[0]?.fileCount).toBe(10);
    });
  });

  describe("formatSearchResultsJson", () => {
    it("should format search results as JSON", () => {
      const results: SearchResult[] = [
        {
          file_path: "src/test.ts",
          repository: "test-repo",
          content_snippet: "snippet",
          similarity_score: 0.95,
          chunk_index: 0,
          metadata: {
            file_extension: ".ts",
            file_size_bytes: 1024,
            indexed_at: "2024-12-12T00:00:00Z",
          },
        },
      ];

      const json = formatSearchResultsJson("test query", results, 100, 20, 80, ["test-repo"]);
      const parsed = JSON.parse(json) as {
        query: string;
        totalMatches: number;
        queryTimeMs: number;
        embeddingTimeMs: number;
        searchTimeMs: number;
        repositoriesSearched: string[];
        results: Array<{ rank: number }>;
      };

      expect(parsed.query).toBe("test query");
      expect(parsed.totalMatches).toBe(1);
      expect(parsed.queryTimeMs).toBe(100);
      expect(parsed.embeddingTimeMs).toBe(20);
      expect(parsed.searchTimeMs).toBe(80);
      expect(parsed.repositoriesSearched).toEqual(["test-repo"]);
      expect(parsed.results).toHaveLength(1);
      expect(parsed.results[0]?.rank).toBe(1);
    });
  });
});
