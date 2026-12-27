/**
 * Tests for list_indexed_repositories MCP Tool
 *
 * Comprehensive test coverage for the tool handler and response formatter.
 */

import { describe, it, expect, beforeEach, afterEach, mock } from "bun:test";
import type { RepositoryMetadataService, RepositoryInfo } from "../../../src/repositories/types.js";
import type { TextContent } from "@modelcontextprotocol/sdk/types.js";
import {
  createListRepositoriesHandler,
  listIndexedRepositoriesToolDefinition,
} from "../../../src/mcp/tools/list-indexed-repositories.js";
import { initializeLogger, resetLogger } from "../../../src/logging/index.js";

/**
 * Type guard to check if value is TextContent
 */
function isTextContent(value: unknown): value is TextContent {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    value.type === "text" &&
    "text" in value
  );
}

/**
 * Helper to safely extract text from MCP response content
 */
function getTextContent(content: unknown): string {
  if (Array.isArray(content) && content.length > 0 && isTextContent(content[0])) {
    return content[0].text;
  }
  throw new Error("Expected text content");
}

/**
 * Type for parsed list_indexed_repositories response
 */
interface ParsedListResponse {
  repositories: Array<{
    name: string;
    source: "git-remote" | "local-git" | "local-folder";
    url: string | null;
    collection_name: string;
    file_count: number;
    chunk_count: number;
    last_indexed: string;
    status: string;
    index_duration_ms: number;
    error_message?: string;
    local_path?: string;
    doc_graph_coverage?: ("markdown" | "pdf" | "docx")[];
  }>;
  summary: {
    total_repositories: number;
    total_files_indexed: number;
    total_chunks: number;
  };
}

/**
 * Helper to parse and validate response JSON
 */
function parseResponse(text: string): ParsedListResponse {
  return JSON.parse(text) as ParsedListResponse;
}

/**
 * Test helper to create mock RepositoryInfo
 */
function createMockRepo(
  name: string,
  fileCount: number,
  chunkCount: number,
  overrides?: Partial<RepositoryInfo>
): RepositoryInfo {
  return {
    name,
    source: "git-remote",
    url: `https://github.com/user/${name}.git`,
    localPath: `/data/repos/${name}`,
    collectionName: `repo_${name}`,
    fileCount,
    chunkCount,
    lastIndexedAt: "2025-01-15T10:30:00.000Z",
    indexDurationMs: 5000,
    status: "ready",
    branch: "main",
    includeExtensions: [".ts", ".js"],
    excludePatterns: ["node_modules/**"],
    ...overrides,
  };
}

describe("listIndexedRepositoriesToolDefinition definition", () => {
  it("should have correct tool name", () => {
    expect(listIndexedRepositoriesToolDefinition.name).toBe("list_indexed_repositories");
  });

  it("should have a description", () => {
    expect(listIndexedRepositoriesToolDefinition.description).toBeTruthy();
    expect(listIndexedRepositoriesToolDefinition.description).toBeDefined();
    if (listIndexedRepositoriesToolDefinition.description) {
      expect(listIndexedRepositoriesToolDefinition.description.length).toBeGreaterThan(0);
    }
  });

  it("should have empty input schema (no required parameters)", () => {
    expect(listIndexedRepositoriesToolDefinition.inputSchema.type).toBe("object");
    expect(listIndexedRepositoriesToolDefinition.inputSchema.properties).toEqual({});
    expect(listIndexedRepositoriesToolDefinition.inputSchema.required).toEqual([]);
  });
});

describe("createListRepositoriesHandler", () => {
  let mockRepositoryService: RepositoryMetadataService;
  let handler: ReturnType<typeof createListRepositoriesHandler>;

  beforeEach(() => {
    // Initialize logger with try-catch for parallel test execution safety
    try {
      initializeLogger({ level: "silent", format: "json" });
    } catch {
      // Logger already initialized, continue
    }

    mockRepositoryService = {
      listRepositories: mock(() => Promise.resolve([])),
      getRepository: mock(),
      updateRepository: mock(),
      removeRepository: mock(),
    };
    handler = createListRepositoriesHandler(mockRepositoryService);
  });

  afterEach(() => {
    resetLogger();
  });

  describe("successful responses", () => {
    it("should successfully list empty repositories", async () => {
      // Given: Service returns empty array
      mockRepositoryService.listRepositories = mock(() => Promise.resolve([]));

      // When: Handler called
      const result = await handler({});

      // Then: Valid response with zeros
      expect(result.isError).toBe(false);
      expect(result.content).toHaveLength(1);
      if (!isTextContent(result.content[0])) {
        throw new Error("Expected text content");
      }
      expect(result.content[0].type).toBe("text");

      const response = parseResponse(getTextContent(result.content));
      expect(response.repositories).toEqual([]);
      expect(response.summary).toEqual({
        total_repositories: 0,
        total_files_indexed: 0,
        total_chunks: 0,
      });
    });

    it("should successfully list single repository", async () => {
      // Given: Service returns 1 repository
      const mockRepo = createMockRepo("test-repo", 42, 156);
      mockRepositoryService.listRepositories = mock(() => Promise.resolve([mockRepo]));

      // When: Handler called
      const result = await handler({});

      // Then: Response contains formatted repo
      expect(result.isError).toBe(false);
      const response = parseResponse(getTextContent(result.content));

      expect(response.repositories).toHaveLength(1);
      expect(response.repositories[0]).toEqual({
        name: "test-repo",
        source: "git-remote",
        url: "https://github.com/user/test-repo.git",
        collection_name: "repo_test-repo",
        file_count: 42,
        chunk_count: 156,
        last_indexed: "2025-01-15T10:30:00.000Z",
        status: "ready",
        index_duration_ms: 5000,
      });

      expect(response.summary).toEqual({
        total_repositories: 1,
        total_files_indexed: 42,
        total_chunks: 156,
      });
    });

    it("should successfully list multiple repositories with correct summary", async () => {
      // Given: Service returns 3 repositories
      const mockRepos: RepositoryInfo[] = [
        createMockRepo("repo1", 10, 50),
        createMockRepo("repo2", 20, 60),
        createMockRepo("repo3", 30, 70),
      ];
      mockRepositoryService.listRepositories = mock(() => Promise.resolve(mockRepos));

      // When: Handler called
      const result = await handler({});

      // Then: Response contains all repos with correct totals
      expect(result.isError).toBe(false);
      const response = parseResponse(getTextContent(result.content));

      expect(response.repositories).toHaveLength(3);
      expect(response.repositories[0]!.name).toBe("repo1");
      expect(response.repositories[1]!.name).toBe("repo2");
      expect(response.repositories[2]!.name).toBe("repo3");

      expect(response.summary).toEqual({
        total_repositories: 3,
        total_files_indexed: 60, // 10 + 20 + 30
        total_chunks: 180, // 50 + 60 + 70
      });
    });

    it("should handle repository with error status", async () => {
      // Given: Repository with error status
      const mockRepo = createMockRepo("failed-repo", 0, 0, {
        status: "error",
        errorMessage: "Failed to clone repository",
      });
      mockRepositoryService.listRepositories = mock(() => Promise.resolve([mockRepo]));

      // When: Handler called
      const result = await handler({});

      // Then: Error message included in response
      expect(result.isError).toBe(false);
      const response = parseResponse(getTextContent(result.content));

      expect(response.repositories[0]!.status).toBe("error");
      expect(response.repositories[0]!.error_message).toBe("Failed to clone repository");
    });

    it("should handle repository with indexing status", async () => {
      // Given: Repository currently indexing
      const mockRepo = createMockRepo("indexing-repo", 25, 80, {
        status: "indexing",
      });
      mockRepositoryService.listRepositories = mock(() => Promise.resolve([mockRepo]));

      // When: Handler called
      const result = await handler({});

      // Then: Status is "indexing"
      expect(result.isError).toBe(false);
      const response = parseResponse(getTextContent(result.content));

      expect(response.repositories[0]!.status).toBe("indexing");
    });

    it("should preserve ISO 8601 timestamp format", async () => {
      // Given: Repository with specific timestamp
      const timestamp = "2025-12-10T15:30:45.123Z";
      const mockRepo = createMockRepo("repo", 10, 20, {
        lastIndexedAt: timestamp,
      });
      mockRepositoryService.listRepositories = mock(() => Promise.resolve([mockRepo]));

      // When: Handler called
      const result = await handler({});

      // Then: Timestamp preserved exactly
      expect(result.isError).toBe(false);
      const response = parseResponse(getTextContent(result.content));

      expect(response.repositories[0]!.last_indexed).toBe(timestamp);
    });

    it.each([
      ["incremental update is later", "2025-02-01T08:00:00.000Z", "2025-02-01T08:00:00.000Z"],
      ["full index is later", "2025-01-01T08:00:00.000Z", "2025-01-15T10:30:00.000Z"],
      [
        "later only once offsets are applied",
        "2025-01-15T09:00:00-05:00",
        "2025-01-15T09:00:00-05:00",
      ],
      ["no incremental update", undefined, "2025-01-15T10:30:00.000Z"],
      ["incremental timestamp is unparsable", "not-a-date", "2025-01-15T10:30:00.000Z"],
    ])(
      "should report the later of full index and incremental update: %s (#605)",
      async (_case, lastIncrementalUpdateAt, expected) => {
        // lastIndexedAt is 2025-01-15T10:30:00.000Z
        const repo = createMockRepo("test-repo", 10, 50, { lastIncrementalUpdateAt });
        mockRepositoryService.listRepositories = mock(async () => [repo]);

        const result = await createListRepositoriesHandler(mockRepositoryService)({});

        const parsed = parseResponse(getTextContent(result.content));
        expect(parsed.repositories[0]?.last_indexed).toBe(expected);
      }
    );

    it("should map camelCase to snake_case correctly", async () => {
      // Given: Repository with all fields
      const mockRepo = createMockRepo("test-repo", 100, 300);
      mockRepositoryService.listRepositories = mock(() => Promise.resolve([mockRepo]));

      // When: Handler called
      const result = await handler({});

      // Then: All snake_case fields present
      expect(result.isError).toBe(false);
      const response = parseResponse(getTextContent(result.content));
      const repo = response.repositories[0];

      // Verify snake_case field names
      expect(repo).toHaveProperty("collection_name");
      expect(repo).toHaveProperty("file_count");
      expect(repo).toHaveProperty("chunk_count");
      expect(repo).toHaveProperty("last_indexed");
      expect(repo).toHaveProperty("index_duration_ms");

      // Verify no camelCase fields
      expect(repo).not.toHaveProperty("collectionName");
      expect(repo).not.toHaveProperty("fileCount");
      expect(repo).not.toHaveProperty("chunkCount");
      expect(repo).not.toHaveProperty("lastIndexedAt");
      expect(repo).not.toHaveProperty("indexDurationMs");
    });

    it("should exclude internal fields from response", async () => {
      // Given: Repository with internal fields
      const mockRepo = createMockRepo("test-repo", 10, 20);
      mockRepositoryService.listRepositories = mock(() => Promise.resolve([mockRepo]));

      // When: Handler called
      const result = await handler({});

      // Then: Internal fields not in response
      expect(result.isError).toBe(false);
      const response = parseResponse(getTextContent(result.content));
      const repo = response.repositories[0];

      // Should NOT include these internal fields
      expect(repo).not.toHaveProperty("localPath");
      expect(repo).not.toHaveProperty("branch");
      expect(repo).not.toHaveProperty("includeExtensions");
      expect(repo).not.toHaveProperty("excludePatterns");
    });

    it("surfaces the source discriminator on the response (Issue #6)", async () => {
      const remote = createMockRepo("remote-repo", 1, 1, { source: "git-remote" });
      const local = createMockRepo("local-repo", 1, 1, {
        source: "local-folder",
        url: null,
      });
      mockRepositoryService.listRepositories = mock(() => Promise.resolve([remote, local]));

      const result = await handler({});
      expect(result.isError).toBe(false);
      const response = parseResponse(getTextContent(result.content));

      const remoteResp = response.repositories.find((r) => r.name === "remote-repo");
      const localResp = response.repositories.find((r) => r.name === "local-repo");

      expect(remoteResp?.source).toBe("git-remote");
      expect(remoteResp?.url).toBe("https://github.com/user/remote-repo.git");
      expect(localResp?.source).toBe("local-folder");
      expect(localResp?.url).toBeNull();
    });

    it("exposes local_path for local-folder AND local-git, but never for git-remote (PR #573 review TEST-2 + L-4)", async () => {
      const remote = createMockRepo("remote-repo", 1, 1, {
        source: "git-remote",
        localPath: "/data/repos/remote-repo", // internal clone cache; do NOT expose
      });
      const localFolder = createMockRepo("folder-repo", 1, 1, {
        source: "local-folder",
        url: null,
        localPath: "/Users/dev/notes",
      });
      const localGit = createMockRepo("git-repo", 1, 1, {
        source: "local-git",
        url: null,
        localPath: "/Users/dev/projects/my-app",
      });
      mockRepositoryService.listRepositories = mock(() =>
        Promise.resolve([remote, localFolder, localGit])
      );

      const result = await handler({});
      const response = parseResponse(getTextContent(result.content));

      const remoteResp = response.repositories.find((r) => r.name === "remote-repo");
      const folderResp = response.repositories.find((r) => r.name === "folder-repo");
      const gitResp = response.repositories.find((r) => r.name === "git-repo");

      // git-remote: local_path MUST NOT be present (internal clone-cache path).
      expect(remoteResp).not.toHaveProperty("local_path");
      // local-folder + local-git: user supplied the path; surface it.
      expect(folderResp?.local_path).toBe("/Users/dev/notes");
      expect(gitResp?.local_path).toBe("/Users/dev/projects/my-app");
    });

    it("surfaces doc_graph_coverage when populated and omits it otherwise (Phase D / #567)", async () => {
      const withDocs = createMockRepo("withdocs", 1, 1, {
        docGraphCoverage: ["markdown", "pdf"],
      });
      const withoutDocs = createMockRepo("nodocs", 1, 1);
      const emptyArray = createMockRepo("emptyarr", 1, 1, { docGraphCoverage: [] });
      mockRepositoryService.listRepositories = mock(() =>
        Promise.resolve([withDocs, withoutDocs, emptyArray])
      );

      const result = await handler({});
      const response = parseResponse(getTextContent(result.content));

      const withResp = response.repositories.find((r) => r.name === "withdocs");
      const noResp = response.repositories.find((r) => r.name === "nodocs");
      const emptyResp = response.repositories.find((r) => r.name === "emptyarr");

      expect(withResp?.doc_graph_coverage).toEqual(["markdown", "pdf"]);
      // Omit the field for repos that have no doc-graph data (legacy or empty).
      expect(noResp).not.toHaveProperty("doc_graph_coverage");
      expect(emptyResp).not.toHaveProperty("doc_graph_coverage");
    });
  });

  describe("error handling", () => {
    it("should handle service errors gracefully", async () => {
      // Given: Service throws error
      const error = new Error("Database connection failed");
      mockRepositoryService.listRepositories = mock(() => Promise.reject(error));

      // When: Handler called
      const result = await handler({});

      // Then: Error response returned
      expect(result.isError).toBe(true);
      expect(result.content).toHaveLength(1);
      if (!isTextContent(result.content[0])) {
        throw new Error("Expected text content");
      }
      expect(result.content[0].type).toBe("text");
      expect(getTextContent(result.content)).toContain("Error");
    });

    it("should handle unexpected service errors", async () => {
      // Given: Service throws non-Error
      mockRepositoryService.listRepositories = mock(() => Promise.reject("String error"));

      // When: Handler called
      const result = await handler({});

      // Then: Error response returned
      expect(result.isError).toBe(true);
      expect(result.content).toHaveLength(1);
      if (!isTextContent(result.content[0])) {
        throw new Error("Expected text content");
      }
      expect(result.content[0].type).toBe("text");
    });
  });

  describe("response format", () => {
    it("should return properly formatted JSON", async () => {
      // Given: Service returns repositories
      const mockRepos = [createMockRepo("repo1", 10, 20)];
      mockRepositoryService.listRepositories = mock(() => Promise.resolve(mockRepos));

      // When: Handler called
      const result = await handler({});

      // Then: Response is valid JSON
      expect(result.isError).toBe(false);
      const text = getTextContent(result.content);

      const response = parseResponse(text);
      expect(response).toHaveProperty("repositories");
      expect(response).toHaveProperty("summary");
      expect(Array.isArray(response.repositories)).toBe(true);
    });

    it("should format JSON with pretty printing", async () => {
      // Given: Service returns repositories
      mockRepositoryService.listRepositories = mock(() => Promise.resolve([]));

      // When: Handler called
      const result = await handler({});

      // Then: JSON is formatted with indentation
      expect(result.isError).toBe(false);
      const text = getTextContent(result.content);
      expect(text).toContain("\n");
      expect(text).toContain("  "); // Indentation
    });
  });

  describe("summary calculations", () => {
    it("should calculate summary for mixed repositories", async () => {
      // Given: Repositories with varying counts
      const mockRepos: RepositoryInfo[] = [
        createMockRepo("repo1", 5, 20),
        createMockRepo("repo2", 10, 30),
        createMockRepo("repo3", 15, 40),
        createMockRepo("repo4", 20, 50),
      ];
      mockRepositoryService.listRepositories = mock(() => Promise.resolve(mockRepos));

      // When: Handler called
      const result = await handler({});

      // Then: Summary correctly calculated
      expect(result.isError).toBe(false);
      const response = parseResponse(getTextContent(result.content));

      expect(response.summary).toEqual({
        total_repositories: 4,
        total_files_indexed: 50, // 5+10+15+20
        total_chunks: 140, // 20+30+40+50
      });
    });

    it("should handle zero counts in summary", async () => {
      // Given: Repositories with zero counts
      const mockRepos: RepositoryInfo[] = [
        createMockRepo("repo1", 0, 0),
        createMockRepo("repo2", 0, 0),
      ];
      mockRepositoryService.listRepositories = mock(() => Promise.resolve(mockRepos));

      // When: Handler called
      const result = await handler({});

      // Then: Summary shows zeros
      expect(result.isError).toBe(false);
      const response = parseResponse(getTextContent(result.content));

      expect(response.summary).toEqual({
        total_repositories: 2,
        total_files_indexed: 0,
        total_chunks: 0,
      });
    });
  });

  describe("edge cases", () => {
    it("should handle very large file and chunk counts", async () => {
      // Given: Repository with very large counts (near integer limits)
      const largeCount = 2147483647; // Integer.MAX_VALUE
      const mockRepo = createMockRepo("large-repo", largeCount, largeCount);
      mockRepositoryService.listRepositories = mock(() => Promise.resolve([mockRepo]));

      // When: Handler called
      const result = await handler({});

      // Then: Large numbers handled correctly
      expect(result.isError).toBe(false);
      const response = parseResponse(getTextContent(result.content));

      expect(response.repositories[0]!.file_count).toBe(largeCount);
      expect(response.repositories[0]!.chunk_count).toBe(largeCount);
      expect(response.summary.total_files_indexed).toBe(largeCount);
      expect(response.summary.total_chunks).toBe(largeCount);
    });

    it("should handle repositories with minimal fields", async () => {
      // Given: Repository with only required fields (no optional error_message)
      const mockRepo = createMockRepo("minimal-repo", 0, 0, {
        errorMessage: undefined,
      });
      mockRepositoryService.listRepositories = mock(() => Promise.resolve([mockRepo]));

      // When: Handler called
      const result = await handler({});

      // Then: No error_message field in response when undefined
      expect(result.isError).toBe(false);
      const response = parseResponse(getTextContent(result.content));

      expect(response.repositories[0]).not.toHaveProperty("error_message");
    });

    it("should handle special characters in repository names and URLs", async () => {
      // Given: Repository with special characters
      const specialName = "repo-with_special.chars@2024";
      const specialUrl = "https://github.com/user/repo-with_special.chars%402024.git";
      const mockRepo = createMockRepo(specialName, 10, 20, {
        url: specialUrl,
      });
      mockRepositoryService.listRepositories = mock(() => Promise.resolve([mockRepo]));

      // When: Handler called
      const result = await handler({});

      // Then: Special characters preserved correctly
      expect(result.isError).toBe(false);
      const response = parseResponse(getTextContent(result.content));

      expect(response.repositories[0]!.name).toBe(specialName);
      expect(response.repositories[0]!.url).toBe(specialUrl);
    });
  });
});
