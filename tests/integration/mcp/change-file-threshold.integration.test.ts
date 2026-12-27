/**
 * Integration test: the MCP server honors CHANGE_FILE_THRESHOLD and
 * UPDATE_HISTORY_LIMIT (#605)
 *
 * Starts the real server entry point as a child process and calls
 * `trigger_incremental_update` over stdio. No external services are used: every
 * service address points at an in-process HTTP stub, the graph is disabled, and
 * the working directory (where the server looks for `.env` and data) is temporary.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import simpleGit from "simple-git";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type {
  RepositoryInfo,
  RepositoryMetadataFile,
  UpdateHistoryEntry,
} from "../../../src/repositories/types.js";

const SERVER_ENTRY = resolve(import.meta.dir, "../../../src/index.ts");

describe("MCP server update settings (#605)", () => {
  let workDir: string;
  let stub: ReturnType<typeof Bun.serve>;
  let client: Client | undefined;

  beforeEach(async () => {
    // Answers the ChromaDB heartbeat. No update under test reaches a storage call: it is
    // refused, or its only change is excluded from the index.
    stub = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ "nanosecond heartbeat": 1 }),
    });

    workDir = await mkdtemp(join(tmpdir(), "mcp-threshold-"));
    const repoDir = join(workDir, "repo");
    const dataDir = join(workDir, "data");
    await mkdir(repoDir);
    await mkdir(dataDir);

    const git = simpleGit(repoDir);
    await git.init(["-b", "main"]);
    await git.addConfig("user.name", "Test");
    await git.addConfig("user.email", "test@example.invalid");
    await writeFile(join(repoDir, "a.ts"), "export const a = 1;\n");
    await writeFile(join(repoDir, "b.ts"), "export const b = 1;\n");
    await git.add(".");
    await git.commit("base");
    const baseSha = (await git.revparse(["HEAD"])).trim();
    // Deletions only, so the update never needs an embedding provider
    await unlink(join(repoDir, "a.ts"));
    await unlink(join(repoDir, "b.ts"));
    await git.add(".");
    await git.commit("delete both files");

    const repo: RepositoryInfo = {
      name: "demo",
      source: "local-git",
      url: repoDir,
      localPath: repoDir,
      collectionName: "repo_demo",
      fileCount: 2,
      chunkCount: 2,
      lastIndexedAt: "2025-01-01T00:00:00.000Z",
      indexDurationMs: 1,
      status: "ready",
      branch: "main",
      includeExtensions: [".ts"],
      excludePatterns: [],
      lastIndexedCommitSha: baseSha,
    };
    await writeFile(
      join(dataDir, "repositories.json"),
      JSON.stringify({ version: "1.0", repositories: { demo: repo } })
    );
  });

  afterEach(async () => {
    await client?.close();
    client = undefined;
    await stub.stop(true);
    await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  /** Start the server with the given settings and connect a client to it. */
  async function connect(settings: Record<string, string>): Promise<Client> {
    const port = String(stub.port);
    const connected = new Client({ name: "threshold-test", version: "1.0.0" });
    await connected.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [SERVER_ENTRY],
        cwd: workDir,
        stderr: "ignore",
        // Not inherited from this process: the transport adds only a small safe set
        env: {
          ...settings,
          DEFAULT_INSTANCE: "private",
          INSTANCE_PRIVATE_CHROMADB_HOST: "127.0.0.1",
          INSTANCE_PRIVATE_CHROMADB_PORT: port,
          CHROMADB_HOST: "127.0.0.1",
          CHROMADB_PORT: port,
          EMBEDDING_PROVIDER: "ollama",
          OLLAMA_BASE_URL: `http://127.0.0.1:${port}`,
          DATA_PATH: join(workDir, "data"),
          FALKORDB_PASSWORD: "",
          HTTP_TRANSPORT_ENABLED: "false",
          LOG_LEVEL: "error",
        },
      })
    );
    client = connected;
    return connected;
  }

  it("should refuse an update above the configured limit", async () => {
    const server = await connect({ CHANGE_FILE_THRESHOLD: "1" });

    const result = await server.callTool({
      name: "trigger_incremental_update",
      arguments: { repository: "demo" },
    });

    const text = JSON.stringify(result.content);
    expect(text).toContain("Change count (2) exceeds threshold (1)");
    expect(result.isError).toBe(true);
  }, 60_000);

  it.each(["local-git", "local-folder"] as const)(
    "should cap the update history at the configured limit: %s",
    async (source) => {
      const storePath = join(workDir, "data", "repositories.json");
      const stored = JSON.parse(await readFile(storePath, "utf8")) as RepositoryMetadataFile;
      const repo = stored.repositories["demo"]!;
      const oldEntry: UpdateHistoryEntry = {
        timestamp: "2025-01-01T00:00:00.000Z",
        previousCommit: "old",
        newCommit: "old",
        filesAdded: 0,
        filesModified: 0,
        filesDeleted: 0,
        chunksUpserted: 0,
        chunksDeleted: 0,
        durationMs: 1,
        errorCount: 0,
        status: "success",
      };
      const url = source === "local-folder" ? null : repo.url;
      stored.repositories["demo"] = {
        ...repo,
        source,
        url,
        // Nothing to process, so the update succeeds and only adds a history entry
        excludePatterns: ["**/*"],
        updateHistory: [oldEntry, oldEntry],
      };
      await writeFile(storePath, JSON.stringify(stored));
      if (source === "local-folder") {
        await writeFile(join(workDir, "repo", "new.ts"), "export const n = 1;\n");
      }
      const server = await connect({ UPDATE_HISTORY_LIMIT: "2" });

      const result = await server.callTool({
        name: "trigger_incremental_update",
        arguments: { repository: "demo" },
      });

      expect(result.isError ?? false).toBe(false);
      const after = JSON.parse(await readFile(storePath, "utf8")) as RepositoryMetadataFile;
      const history = after.repositories["demo"]?.updateHistory;
      expect(history?.[0]?.timestamp).not.toBe(oldEntry.timestamp);
      expect(history).toHaveLength(2);
    },
    60_000
  );

  it.each(["abc", "-1"])(
    "should report an invalid limit instead of running the update: %s",
    async (value) => {
      const server = await connect({ CHANGE_FILE_THRESHOLD: value });

      const result = await server.callTool({
        name: "trigger_incremental_update",
        arguments: { repository: "demo" },
      });

      expect(JSON.stringify(result.content)).toContain("Invalid value for CHANGE_FILE_THRESHOLD");
      expect(result.isError).toBe(true);
    },
    60_000
  );
});
