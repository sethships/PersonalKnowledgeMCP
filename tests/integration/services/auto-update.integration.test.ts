/**
 * Integration tests for automatic index updates (issue #607).
 *
 * Real git repositories, real metadata store, real coordinator and pipeline, all
 * in a temporary directory. Only embeddings and vector storage are fakes, so no
 * live data directory or container is touched.
 */

/* eslint-disable @typescript-eslint/await-thenable */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  setDefaultTimeout,
  spyOn,
  type Mock,
} from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { autoUpdateBranchCommand } from "../../../src/cli/commands/auto-update-branch-command.js";
import { autoUpdateCommand } from "../../../src/cli/commands/auto-update-command.js";
import { statusCommand } from "../../../src/cli/commands/status-command.js";
import { formatAutoUpdateStatus } from "../../../src/cli/output/formatters.js";
import type { CliDependencies } from "../../../src/cli/utils/dependency-init.js";
import { FileChunker } from "../../../src/ingestion/file-chunker.js";
import { getComponentLogger, initializeLogger, resetLogger } from "../../../src/logging/index.js";
import type { EmbeddingProvider } from "../../../src/providers/index.js";
import { RepositoryMetadataStoreImpl } from "../../../src/repositories/metadata-store.js";
import type { RepositoryInfo, UpdateHistoryEntry } from "../../../src/repositories/types.js";
import {
  AUTO_UPDATE_INTERVAL_ENV,
  AutoUpdateService,
  acquireAutoUpdateLock,
  credentialEnv,
  parseAutoUpdateInterval,
  readAutoUpdateStatus,
  type AutoUpdateServiceOptions,
} from "../../../src/services/auto-update-service.js";
import type { GitHubClient } from "../../../src/services/github-client-types.js";
import type {
  CoordinatorConfig,
  CoordinatorResult,
} from "../../../src/services/incremental-update-coordinator-types.js";
import { ConcurrentUpdateError } from "../../../src/services/incremental-update-coordinator-errors.js";
import { IncrementalUpdateCoordinator } from "../../../src/services/incremental-update-coordinator.js";
import { IncrementalUpdatePipeline } from "../../../src/services/incremental-update-pipeline.js";
import type { ChromaStorageClient } from "../../../src/storage/index.js";

// Every test starts several git processes, which is slow on a busy Windows host
setDefaultTimeout(60_000);

describe("automatic index updates", () => {
  let root: string;
  let dataPath: string;
  let store: RepositoryMetadataStoreImpl;
  let coordinator: IncrementalUpdateCoordinator;
  /** Replaces the embedding step of an update; reset before every test. */
  let embed: (texts: string[]) => Promise<number[][]>;
  /** Chunks the vector store reports as deleted per file. */
  let deletedChunks: number;

  function createCoordinator(options: CoordinatorConfig = {}): IncrementalUpdateCoordinator {
    const embeddings = {
      providerId: "fake",
      modelId: "fake",
      dimensions: 2,
      generateEmbeddings: (texts: string[]) => embed(texts),
    } as unknown as EmbeddingProvider;
    const storage = {
      upsertDocuments,
      deleteDocumentsByFilePrefix: async () => deletedChunks,
    } as unknown as ChromaStorageClient;
    return new IncrementalUpdateCoordinator(
      {} as GitHubClient,
      store,
      new IncrementalUpdatePipeline(
        new FileChunker(),
        embeddings,
        storage,
        getComponentLogger("test")
      ),
      options
    );
  }
  const processChanges = spyOn(IncrementalUpdatePipeline.prototype, "processChanges");
  const upsertDocuments = mock(async () => {});

  // Personal git settings (signing, hooks, credential helpers) and real tokens must
  // not reach these tests. The code under test inherits process.env as well.
  const savedEnv = { ...process.env };

  beforeAll(() => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("GIT_") || key === "GITHUB_PAT") delete process.env[key];
    }
    process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  });

  afterAll(() => {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    processChanges.mockRestore();
  });

  function git(cwd: string, ...args: string[]): string {
    const result = Bun.spawnSync(
      ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      { cwd, env: process.env, timeout: 30_000 }
    );
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }

  /** Commit a file in a work tree and return the new commit. */
  async function commit(dir: string, file: string): Promise<string> {
    await writeFile(join(dir, file), `export const name = "${file}";\n`);
    git(dir, "add", ".");
    git(dir, "commit", "-m", `add ${file}`);
    return git(dir, "rev-parse", "HEAD");
  }

  /** Commit in the author's work tree and push: a merge made by someone else. */
  async function pushCommit(name: string, file: string): Promise<string> {
    const sha = await commit(join(root, `${name}-author`), file);
    git(join(root, `${name}-author`), "push", "origin", "main");
    return sha;
  }

  /**
   * Git server that knows one branch and only answers requests with a credential.
   * `requests` lists what it was asked, with the decoded credential.
   *
   * node:http, because the MCP HTTP transport replaces the global Response for the
   * whole test process, and Bun.serve then loses the content type git needs.
   */
  async function privateRemote(sha: string | undefined): Promise<{
    url: string;
    requests: string[];
    reject: () => void;
    stop: () => void;
  }> {
    const pkt = (s: string): string => (s.length + 4).toString(16).padStart(4, "0") + s;
    const requests: string[] = [];
    let accept = true;
    const server = createServer((request, response) => {
      const auth = request.headers.authorization;
      requests.push(`${request.method} ${request.url} ${auth ? atob(auth.slice(6)) : "-"}`);
      if (!auth || !accept) {
        response.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"' }).end();
        return;
      }
      response
        .writeHead(200, { "Content-Type": "application/x-git-upload-pack-advertisement" })
        .end(
          `${pkt("# service=git-upload-pack\n")}0000` +
            `${pkt(`${sha} refs/heads/main\0 agent=test\n`)}0000`
        );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/o/r.git`,
      requests,
      reject: () => (accept = false),
      stop: () => {
        server.closeAllConnections();
        server.close();
      },
    };
  }

  /** Create a bare remote with one commit, clone it and register the clone as indexed. */
  async function register(
    name: string,
    source: "git-remote" | "local-git" = "git-remote"
  ): Promise<RepositoryInfo> {
    const bare = join(root, `${name}.git`);
    const author = join(root, `${name}-author`);
    const clone = join(root, `${name}-clone`);
    git(root, "init", "--bare", "-b", "main", bare);
    git(root, "init", "-b", "main", author);
    git(author, "remote", "add", "origin", bare);
    const sha = await pushCommit(name, "first.ts");
    git(root, "clone", bare, clone);
    const repo: RepositoryInfo = {
      name,
      source,
      url: source === "local-git" ? clone : pathToFileURL(bare).href,
      localPath: clone,
      collectionName: `repo_${name}`,
      fileCount: 1,
      chunkCount: 1,
      lastIndexedAt: "2026-01-01T00:00:00.000Z",
      indexDurationMs: 1,
      status: "ready",
      branch: "main",
      includeExtensions: [".ts"],
      excludePatterns: [],
      lastIndexedCommitSha: sha,
    };
    await store.updateRepository(repo);
    return repo;
  }

  async function indexedCommit(name: string): Promise<string | undefined> {
    return (await store.getRepository(name))?.lastIndexedCommitSha;
  }

  function service(overrides: Partial<AutoUpdateServiceOptions> = {}): AutoUpdateService {
    return new AutoUpdateService({
      repositoryService: store,
      update: (name, branch) => coordinator.updateRepository(name, { branch }),
      dataPath,
      intervalMinutes: 5,
      ...overrides,
    });
  }

  beforeEach(async () => {
    initializeLogger({ level: "silent", format: "json" });
    root = await mkdtemp(join(tmpdir(), "pk-auto-update-"));
    dataPath = join(root, "data");
    await writeFile(join(root, "gitconfig"), "");
    process.env["GIT_CONFIG_GLOBAL"] = join(root, "gitconfig");
    RepositoryMetadataStoreImpl.resetInstance();
    store = RepositoryMetadataStoreImpl.getInstance(dataPath);
    processChanges.mockClear();
    upsertDocuments.mockClear();

    embed = async (texts) => texts.map(() => [0.1, 0.2]);
    deletedChunks = 0;
    coordinator = createCoordinator();
  });

  afterEach(async () => {
    RepositoryMetadataStoreImpl.resetInstance();
    resetLogger();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  describe("period setting", () => {
    it("treats 0, unset and empty as disabled", () => {
      expect(parseAutoUpdateInterval("0")).toBe(0);
      expect(parseAutoUpdateInterval(undefined)).toBe(0);
      expect(parseAutoUpdateInterval(" ")).toBe(0);
      expect(parseAutoUpdateInterval("15")).toBe(15);
      expect(parseAutoUpdateInterval("35791")).toBe(35791);
    });

    it.each(["-1", "1.5", "5m", "abc", "1e3", "NaN", "35792"])("rejects %s", (value) => {
      expect(() => parseAutoUpdateInterval(value)).toThrow(
        `Invalid value for ${AUTO_UPDATE_INTERVAL_ENV}`
      );
    });
  });

  describe("tracked remote branch", () => {
    it("indexes a new commit at the first check after it was pushed", async () => {
      await register("app");
      const controller = new AbortController();
      const sleeps: number[] = [];
      let clock = Date.parse("2026-01-01T00:00:00.000Z");
      let pushed = "";
      await service({
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
          if (sleeps.length === 1) {
            expect(processChanges).not.toHaveBeenCalled();
            pushed = await pushCommit("app", "second.ts");
          } else {
            controller.abort();
          }
        },
      }).run(controller.signal);

      expect(sleeps).toEqual([300_000, 300_000]);
      expect(await indexedCommit("app")).toBe(pushed);
      expect(processChanges).toHaveBeenCalledTimes(1);
      expect(upsertDocuments).toHaveBeenCalledTimes(1);
      expect((await readAutoUpdateStatus(dataPath))?.repositories["app"]?.outcome).toBe("updated");
    });

    it("does not start an update when there are no new commits", async () => {
      await register("app");
      const update = mock(() => Promise.reject(new Error("must not run")));
      const status = await service({ update }).checkAll();
      expect(status.repositories["app"]?.outcome).toBe("current");
      expect(status.lastError).toBeUndefined();
      expect(update).not.toHaveBeenCalled();
    });

    it("reports a failure and still updates the other repositories", async () => {
      const broken = await register("a-broken");
      await store.updateRepository({
        ...broken,
        url: pathToFileURL(join(root, "missing.git")).href,
      });
      const gone = await register("b-gone");
      await store.updateRepository({ ...gone, branch: "deleted" });
      await register("c-good");
      const pushed = await pushCommit("c-good", "second.ts");

      const status = await service().checkAll();

      expect(status.repositories["a-broken"]?.outcome).toBe("failed");
      expect(status.repositories["b-gone"]?.detail).toContain("Branch 'deleted' was not found");
      expect(status.lastError?.repository).toBe("b-gone");
      expect(status.repositories["c-good"]?.outcome).toBe("updated");
      expect(await indexedCommit("c-good")).toBe(pushed);

      // The last error survives a later check without failures
      await store.removeRepository("a-broken");
      await store.removeRepository("b-gone");
      const next = await service().checkAll();
      expect(Object.keys(next.repositories)).toEqual(["c-good"]);
      expect(next.lastError).toEqual(status.lastError);
    });

    it("reports a failed fetch instead of calling the index current", async () => {
      const repo = await register("app");
      await pushCommit("app", "second.ts");
      // The coordinator only logs a failed fetch and then sees no changes
      git(repo.localPath, "remote", "set-url", "origin", join(root, "missing.git"));
      const status = await service().checkAll();
      expect(status.repositories["app"]?.outcome).toBe("failed");
      expect(status.repositories["app"]?.detail).toContain("'no_changes'");
    });

    it("reports file errors, incomplete updates and concurrent updates", async () => {
      await register("app");
      const pushed = await pushCommit("app", "second.ts");
      const stats = {
        filesAdded: 1,
        filesModified: 0,
        filesDeleted: 0,
        chunksUpserted: 0,
        chunksDeleted: 0,
        durationMs: 1,
      };
      const errors = [{ path: "second.ts", error: "embedding failed" }];
      const check = async (
        update: AutoUpdateServiceOptions["update"]
      ): Promise<string | undefined> => {
        const result = (await service({ update }).checkAll()).repositories["app"];
        return `${result?.outcome}: ${result?.detail}`;
      };

      expect(await check(async () => ({ status: "updated", stats, errors, durationMs: 1 }))).toBe(
        "updated: 1 file error(s), first: second.ts: embedding failed"
      );
      expect(
        await check(async () => ({ status: "incomplete", stats, errors, durationMs: 1 }))
      ).toBe(
        `failed: Branch is at ${pushed.substring(0, 7)}, but the update ended with status ` +
          `'incomplete' (1 file error(s), first: second.ts: embedding failed)`
      );
      // Someone else finished the same update between the check and this one
      expect(
        await check(async () => ({
          status: "no_changes",
          commitSha: pushed,
          stats,
          errors: [],
          durationMs: 1,
        }))
      ).toBe("current: undefined");
      expect(await check(() => Promise.reject(new ConcurrentUpdateError("app", "now")))).toBe(
        "skipped: Update in progress since now"
      );
    });

    it("keeps the error of a partly failed update after the next check", async () => {
      const repo = await register("app");
      const pushed = await pushCommit("app", "second.ts");
      const stats = {
        filesAdded: 1,
        filesModified: 0,
        filesDeleted: 0,
        chunksUpserted: 1,
        chunksDeleted: 0,
        durationMs: 1,
      };
      const errors = [{ path: "second.ts", error: "store failed" }];
      // As the coordinator does: the commit counts as indexed, the file is not retried
      const update = async (): Promise<CoordinatorResult> => {
        await store.updateRepository({ ...repo, lastIndexedCommitSha: pushed });
        return { status: "updated", stats, errors, durationMs: 1 };
      };

      expect((await service({ update }).checkAll()).repositories["app"]?.outcome).toBe("updated");
      const next = await service({ update }).checkAll();

      expect(next.repositories["app"]?.outcome).toBe("current");
      expect(next.lastError).toMatchObject({
        repository: "app",
        message: "1 file error(s), first: second.ts: store failed",
      });
    });

    it("reports graph errors, which the pipeline keeps apart from file errors", async () => {
      await register("app");
      await pushCommit("app", "second.ts");
      const update = async (): Promise<CoordinatorResult> => ({
        status: "updated",
        stats: {
          filesAdded: 1,
          filesModified: 0,
          filesDeleted: 0,
          chunksUpserted: 1,
          chunksDeleted: 0,
          durationMs: 1,
          graph: {
            graphNodesCreated: 0,
            graphNodesDeleted: 0,
            graphRelationshipsCreated: 0,
            graphRelationshipsDeleted: 0,
            graphFilesProcessed: 0,
            graphFilesSkipped: 0,
            graphErrors: [{ path: "second.ts", error: "connection lost", operation: "ingest" }],
          },
        },
        errors: [],
        durationMs: 1,
      });
      const status = await service({ update }).checkAll();
      const message = "1 graph error(s), first: second.ts: connection lost";
      expect(status.repositories["app"]).toMatchObject({ outcome: "updated", detail: message });
      expect(status.lastError?.message).toBe(message);
    });

    it("authenticates with one request for refs and hides the token", async () => {
      const repo = await register("app");
      const remote = await privateRemote(repo.lastIndexedCommitSha);
      const trace = join(root, "trace.log");
      process.env["GIT_TRACE"] = trace;
      try {
        await store.updateRepository({ ...repo, url: remote.url });
        const checker = service({ credentials: { gitPat: "tok123" } });
        expect((await checker.checkAll()).repositories["app"]?.outcome).toBe("current");
        expect(remote.requests).toEqual(["GET /o/r.git/info/refs?service=git-upload-pack tok123:"]);
        // Git traces the arguments of every process it starts
        const commands = await Bun.file(trace).text();
        expect(commands).toContain("ls-remote");
        expect(commands).not.toContain("tok123");

        remote.reject();
        expect((await checker.checkAll()).repositories["app"]?.outcome).toBe("failed");
        const record = await Bun.file(join(dataPath, "auto-update-status.json")).text();
        expect(record).not.toContain("tok123");
      } finally {
        delete process.env["GIT_TRACE"];
        remote.stop();
      }
    });

    it("needs git 2.31 only for repositories with a token", () => {
      const url = "https://git.example.com/o/r.git";
      const credentials = { gitPat: "tok123" };
      expect(() => credentialEnv(url, credentials, { major: 2, minor: 30 })).toThrow(
        "git 2.31 or later"
      );
      expect(credentialEnv(url, {}, { major: 2, minor: 30 })).toEqual({});
      expect(credentialEnv(url, credentials, { major: 3, minor: 0 })).toEqual({
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `http.${url}.extraHeader`,
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${btoa("tok123:")}`,
      });
    });

    it("keeps git settings the user passes in the environment", () => {
      process.env["GIT_CONFIG_COUNT"] = "2";
      try {
        const env = credentialEnv(
          "https://github.com/o/r.git",
          { githubPat: "tok123" },
          { major: 2, minor: 31 }
        );
        expect(env["GIT_CONFIG_COUNT"]).toBe("3");
        expect(env["GIT_CONFIG_KEY_2"]).toBe("http.https://github.com/o/r.git.extraHeader");
      } finally {
        delete process.env["GIT_CONFIG_COUNT"];
      }
    });

    it("keeps credentials out of the status record", async () => {
      await register("app");
      await pushCommit("app", "second.ts");
      await service({
        update: () =>
          Promise.reject(new Error("unable to access 'https://secret:x-oauth-basic@host/a/b'")),
      }).checkAll();
      const text = await Bun.file(join(dataPath, "auto-update-status.json")).text();
      expect(text).toContain("https://host/a/b");
      expect(text).not.toContain("secret");
    });
  });

  describe("skipped repositories", () => {
    it("skips and reports a repository with updateInProgress, however old the flag is", async () => {
      const repo = await register("app");
      await pushCommit("app", "second.ts");
      const busy = { ...repo, updateInProgress: true, updateStartedAt: "2020-01-01T00:00:00.000Z" };
      await store.updateRepository(busy);

      const status = await service().checkAll();

      expect(status.repositories["app"]?.outcome).toBe("skipped");
      expect(status.repositories["app"]?.detail).toContain("since 2020-01-01T00:00:00.000Z");
      // Without --recover the command sets the status to error, which is skipped too
      expect(status.repositories["app"]?.detail).toContain("pk-mcp reset-update app --recover");
      expect(await store.getRepository("app")).toEqual(busy);
      expect(processChanges).not.toHaveBeenCalled();
    });

    it("skips a repository that was removed while another one was updated", async () => {
      await register("a");
      await register("b");
      await pushCommit("a", "second.ts");
      const status = await service({
        update: async (name) => {
          await store.removeRepository("b");
          return coordinator.updateRepository(name);
        },
      }).checkAll();
      expect(status.repositories["a"]?.outcome).toBe("updated");
      expect(status.repositories["b"]).toMatchObject({
        outcome: "skipped",
        detail: "No longer registered",
      });
      expect(status.lastError).toBeUndefined();
    });

    it("skips repositories in error and folders without git history", async () => {
      const repo = await register("bad");
      await store.updateRepository({ ...repo, status: "error", errorMessage: "broken" });
      await store.updateRepository({ ...repo, name: "docs", source: "local-folder", url: null });
      const { repositories } = await service().checkAll();
      expect(repositories["bad"]?.detail).toBe("Status is 'error': broken");
      expect(repositories["docs"]?.outcome).toBe("skipped");
    });
  });

  describe("unattended updates", () => {
    it("recovers from an outage with one history entry for all retries", async () => {
      const repo = await register("app");
      const earlier: UpdateHistoryEntry[] = ["2", "1"].map((day) => ({
        timestamp: `2026-01-0${day}T00:00:00.000Z`,
        previousCommit: "0".repeat(40),
        newCommit: repo.lastIndexedCommitSha ?? "",
        filesAdded: 1,
        filesModified: 0,
        filesDeleted: 0,
        chunksUpserted: 1,
        chunksDeleted: 0,
        durationMs: 1,
        errorCount: 0,
        status: "success",
      }));
      await store.updateRepository({ ...repo, updateHistory: earlier });
      const pushed = await pushCommit("app", "second.ts");
      const working = embed;

      embed = () => Promise.reject(new Error("provider down"));
      for (let check = 0; check < 3; check++) {
        expect((await service().checkAll()).repositories["app"]?.outcome).toBe("failed");
      }
      const held = await store.getRepository("app");
      expect(held?.lastIndexedCommitSha).toBe(repo.lastIndexedCommitSha);
      expect(held?.updateHistory?.map((entry) => entry.status)).toEqual([
        "incomplete",
        "success",
        "success",
      ]);
      expect(held?.updateHistory?.slice(1)).toEqual(earlier);

      embed = working;
      expect((await service().checkAll()).repositories["app"]?.outcome).toBe("updated");
      const recovered = await store.getRepository("app");
      expect(recovered?.lastIndexedCommitSha).toBe(pushed);
      expect(recovered?.fileCount).toBe(2);
      expect(recovered?.updateHistory).toHaveLength(4);
    });

    it("does not let counts that are too low block an update", async () => {
      const repo = await register("app");
      // Counts below the real ones, as repeated retries left them before
      await store.updateRepository({ ...repo, fileCount: 0, chunkCount: 0 });
      deletedChunks = 3;
      const author = join(root, "app-author");
      git(author, "rm", "first.ts");
      git(author, "commit", "-m", "remove first.ts");
      git(author, "push", "origin", "main");

      expect((await service().checkAll()).repositories["app"]).toMatchObject({
        outcome: "updated",
      });
      expect(await store.getRepository("app")).toMatchObject({
        fileCount: 0,
        chunkCount: 0,
        lastIndexedCommitSha: git(author, "rev-parse", "HEAD"),
      });
    });

    it("does not bring back a repository that is removed during its update", async () => {
      await register("app");
      await pushCommit("app", "second.ts");
      const working = embed;
      embed = async (texts) => {
        await store.removeRepository("app");
        return working(texts);
      };
      await service().checkAll();
      expect(upsertDocuments).toHaveBeenCalledTimes(1);
      expect(await store.getRepository("app")).toBeNull();
    });

    it("fetches with the configured token, not the one stored in the clone", async () => {
      const repo = await register("app");
      const remote = await privateRemote(repo.lastIndexedCommitSha);
      try {
        const stored = new URL(remote.url);
        stored.username = "old-token";
        git(repo.localPath, "remote", "set-url", "origin", stored.href);
        await store.updateRepository({ ...repo, url: remote.url });

        await createCoordinator({ gitPat: "new-token" }).updateRepository("app");

        const requests = remote.requests.join("\n");
        expect(requests).toContain("new-token:");
        expect(requests).not.toContain("old-token");
      } finally {
        remote.stop();
      }
    });

    it("gives up on a remote that stops answering and releases the repository", async () => {
      const repo = await register("app");
      const sockets = new Set<Socket>();
      const server = createTcpServer((socket) => {
        sockets.add(socket.on("error", () => {}));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const url = `http://127.0.0.1:${port}/o/r.git`;
      git(repo.localPath, "remote", "set-url", "origin", url);
      await store.updateRepository({ ...repo, url });

      const update = createCoordinator({ gitBlockTimeoutMs: 1_000 }).updateRepository("app");
      try {
        const ended = await Promise.race([
          update.then(() => true),
          Bun.sleep(20_000).then(() => false),
        ]);
        expect(sockets.size).toBeGreaterThan(0);
        expect(ended).toBe(true);
        expect((await store.getRepository("app"))?.updateInProgress).toBe(false);
      } finally {
        for (const socket of sockets) socket.destroy();
        server.close();
        await update;
      }
    });
  });

  describe("local-git checkouts", () => {
    /** Everything a pull, fetch or branch switch would change. */
    function checkoutState(dir: string): string {
      return [
        git(dir, "for-each-ref"),
        git(dir, "symbolic-ref", "HEAD"),
        git(dir, "status", "--porcelain"),
        git(dir, "count-objects", "-v"),
      ].join("\n");
    }

    it("updates when HEAD moved and leaves the checkout alone", async () => {
      const repo = await register("app", "local-git");
      await pushCommit("app", "remote.ts"); // A fetch or pull would now change the checkout
      const local = await commit(repo.localPath, "local.ts");
      const before = checkoutState(repo.localPath);

      const status = await service().checkAll();

      expect(status.repositories["app"]?.outcome).toBe("updated");
      expect(await indexedCommit("app")).toBe(local);
      expect(processChanges).toHaveBeenCalledTimes(1);
      expect(checkoutState(repo.localPath)).toBe(before);
    });

    it("does not download missing contents into a partial clone", async () => {
      const repo = await register("app", "local-git");
      const author = join(root, "app-author");
      git(author, "mv", "first.ts", "renamed.ts");
      const head = await commit(author, "renamed.ts");
      git(author, "push", "origin", "main");
      const bare = join(root, "app.git");
      git(bare, "config", "uploadpack.allowFilter", "true");
      git(bare, "config", "uploadpack.allowAnySHA1InWant", "true");
      const partial = join(root, "app-partial");
      git(root, "clone", "--filter=blob:none", pathToFileURL(bare).href, partial);
      await store.updateRepository({ ...repo, url: partial, localPath: partial });
      const before = checkoutState(partial);

      const status = await service().checkAll();

      expect(status.repositories["app"]?.outcome).toBe("updated");
      expect(await indexedCommit("app")).toBe(head);
      expect(processChanges.mock.calls[0]?.[0]).toEqual([
        { path: "first.ts", status: "deleted" },
        { path: "renamed.ts", status: "added" },
      ]);
      expect(checkoutState(partial)).toBe(before);
    });

    it("does not update when HEAD is unchanged, and does not contact the remote", async () => {
      const repo = await register("app", "local-git");
      await pushCommit("app", "second.ts");
      git(repo.localPath, "remote", "set-url", "origin", join(root, "missing.git"));
      const before = checkoutState(repo.localPath);

      const result = (await service().checkAll()).repositories["app"];

      expect(result?.outcome).toBe("current");
      expect(result?.detail).toBeUndefined();
      expect(await indexedCommit("app")).toBe(repo.lastIndexedCommitSha);
      expect(processChanges).not.toHaveBeenCalled();
      expect(checkoutState(repo.localPath)).toBe(before);
    });

    it("skips a moved checkout while an update is in progress", async () => {
      const repo = await register("app", "local-git");
      await commit(repo.localPath, "local.ts");
      const busy = { ...repo, updateInProgress: true, updateStartedAt: new Date().toISOString() };
      await store.updateRepository(busy);

      const status = await service().checkAll();

      expect(status.repositories["app"]?.outcome).toBe("skipped");
      expect(await store.getRepository("app")).toEqual(busy);
      expect(processChanges).not.toHaveBeenCalled();
    });

    it("skips other branches and a detached HEAD, then updates on the default branch", async () => {
      const repo = await register("app", "local-git");
      git(repo.localPath, "switch", "-c", "feature");
      await commit(repo.localPath, "feature.ts");
      const before = checkoutState(repo.localPath);

      let status = await service().checkAll();
      expect(status.repositories["app"]).toMatchObject({
        outcome: "skipped",
        detail: "The checkout is on 'feature'. Automatic updates follow 'main'",
        branch: "main",
      });
      expect(status.lastError).toBeUndefined();
      expect(checkoutState(repo.localPath)).toBe(before);

      git(repo.localPath, "switch", "--detach");
      status = await service().checkAll();
      expect(status.repositories["app"]).toMatchObject({
        outcome: "skipped",
        detail: "The checkout is on a detached HEAD. Automatic updates follow 'main'",
      });
      expect(status.lastError).toBeUndefined();
      expect(await indexedCommit("app")).toBe(repo.lastIndexedCommitSha);
      expect(processChanges).not.toHaveBeenCalled();

      git(repo.localPath, "switch", "main");
      const head = await commit(repo.localPath, "main.ts");
      status = await service().checkAll();
      expect(status.repositories["app"]).toMatchObject({ outcome: "updated", branch: "main" });
      expect(await indexedCommit("app")).toBe(head);
    });

    it("follows main or master when origin/HEAD is not set", async () => {
      const repo = await register("app", "local-git");
      git(repo.localPath, "remote", "set-head", "origin", "--delete");
      git(repo.localPath, "switch", "-c", "feature");
      await commit(repo.localPath, "feature.ts");
      expect((await service().checkAll()).repositories["app"]).toMatchObject({
        outcome: "skipped",
        detail: "The checkout is on 'feature'. Automatic updates follow 'main' or 'master'",
      });

      git(repo.localPath, "switch", "main");
      git(repo.localPath, "branch", "-m", "master");
      const head = await commit(repo.localPath, "master.ts");
      expect((await service().checkAll()).repositories["app"]).toMatchObject({
        outcome: "updated",
        branch: "master",
      });
      expect(await indexedCommit("app")).toBe(head);
    });

    it("follows the branch origin/HEAD points at", async () => {
      const repo = await register("app", "local-git");
      git(
        repo.localPath,
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/trunk/v2"
      );
      await commit(repo.localPath, "main.ts");
      expect((await service().checkAll()).repositories["app"]).toMatchObject({
        outcome: "skipped",
        detail: "The checkout is on 'main'. Automatic updates follow 'trunk/v2'",
      });

      git(repo.localPath, "switch", "-c", "trunk/v2");
      const head = await commit(repo.localPath, "trunk.ts");
      expect((await service().checkAll()).repositories["app"]?.outcome).toBe("updated");
      expect(await indexedCommit("app")).toBe(head);
    });
  });

  describe("chosen branch", () => {
    let log: Mock<typeof console.log>;
    beforeEach(() => {
      log = spyOn(console, "log").mockImplementation(() => {});
    });
    afterEach(() => log.mockRestore());

    const choose = (branch: string): Promise<void> =>
      autoUpdateBranchCommand("app", branch, {}, store);
    const clear = (): Promise<void> =>
      autoUpdateBranchCommand("app", undefined, { clear: true }, store);

    /** Commit in the author's work tree on another branch and push it. */
    async function pushBranch(branch: string, file: string): Promise<string> {
      const author = join(root, "app-author");
      const exists = git(author, "branch", "--list", branch) !== "";
      git(author, "switch", ...(exists ? [] : ["-c"]), branch);
      const sha = await commit(author, file);
      git(author, "push", "origin", branch);
      git(author, "switch", "main");
      return sha;
    }

    it("applies to a local checkout until it is cleared, also after a restart", async () => {
      const repo = await register("app", "local-git");
      await choose("develop");
      RepositoryMetadataStoreImpl.resetInstance();
      store = RepositoryMetadataStoreImpl.getInstance(dataPath);
      coordinator = createCoordinator();

      await commit(repo.localPath, "main.ts");
      expect((await service().checkAll()).repositories["app"]).toMatchObject({
        outcome: "skipped",
        detail: "The checkout is on 'main'. Automatic updates follow 'develop'",
      });
      git(repo.localPath, "switch", "-c", "develop");
      const develop = await commit(repo.localPath, "develop.ts");
      expect((await service().checkAll()).repositories["app"]).toMatchObject({
        outcome: "updated",
        branch: "develop",
      });
      expect(await indexedCommit("app")).toBe(develop);

      await clear();
      expect((await store.getRepository("app"))?.autoUpdateBranch).toBeUndefined();
      expect((await service().checkAll()).repositories["app"]?.detail).toContain("follow 'main'");
      git(repo.localPath, "switch", "main");
      expect((await service().checkAll()).repositories["app"]?.outcome).toBe("updated");
      expect(await indexedCommit("app")).toBe(git(repo.localPath, "rev-parse", "main"));
    });

    it.each(["any git host", "github.com"])("applies to a remote on %s", async (host) => {
      const repo = await register("app");
      if (host === "github.com") {
        // Git reads the local remote instead. A GitHub API call would throw, because
        // the test client has no methods.
        const url = "https://github.com/o/r.git";
        git(root, "config", "--global", `url.${repo.url}.insteadOf`, url);
        await store.updateRepository({ ...repo, url });
      }
      const first = await pushBranch("develop", "develop.ts");
      const main = await pushCommit("app", "main.ts");
      await choose("develop");

      let status = await service().checkAll();
      expect(status.repositories["app"]).toMatchObject({ outcome: "updated", branch: "develop" });
      expect(await indexedCommit("app")).toBe(first);
      expect(git(repo.localPath, "ls-files").split("\n")).toEqual(["develop.ts", "first.ts"]);
      expect((await service().checkAll()).repositories["app"]?.outcome).toBe("current");

      const second = await pushBranch("develop", "second.ts");
      status = await service().checkAll();
      expect(status.repositories["app"]?.outcome).toBe("updated");
      expect(await indexedCommit("app")).toBe(second);

      // A manual update still uses the branch the repository was registered with
      processChanges.mockClear();
      expect((await coordinator.updateRepository("app")).status).toBe("updated");
      expect(await indexedCommit("app")).toBe(main);
      expect(git(repo.localPath, "rev-parse", "HEAD")).toBe(main);
      expect(processChanges.mock.calls[0]?.[0]).toEqual([
        { path: "develop.ts", status: "deleted" },
        { path: "main.ts", status: "added" },
        { path: "second.ts", status: "deleted" },
      ]);
    });

    it("reports a chosen branch the remote does not have", async () => {
      await register("app");
      await choose("gone");
      const status = await service().checkAll();
      expect(status.repositories["app"]).toMatchObject({ outcome: "failed", branch: "gone" });
      expect(status.lastError?.message).toBe("Branch 'gone' was not found on the remote");
    });

    it("keeps a choice made while an update runs", async () => {
      await register("app");
      const pushed = await pushCommit("app", "second.ts");
      const working = embed;
      embed = async (texts) => {
        await choose("develop");
        return working(texts);
      };
      await service().checkAll();
      expect(await store.getRepository("app")).toMatchObject({
        autoUpdateBranch: "develop",
        lastIndexedCommitSha: pushed,
      });
    });

    it.each([
      "",
      " ",
      "a b",
      "a..b",
      "-x",
      "--upload-pack=x",
      "@{-1}",
      "HEAD",
      "a.lock",
      "a~1",
      "/a",
    ])("rejects the name '%s'", async (name) => {
      const repo = await register("app");
      await expect(choose(name)).rejects.toThrow("not a valid branch name");
      expect(await store.getRepository("app")).toEqual(repo);
    });

    it("rejects unknown repositories, folders, and unclear requests", async () => {
      const repo = await register("app");
      await expect(autoUpdateBranchCommand("other", "main", {}, store)).rejects.toThrow("other");
      await expect(autoUpdateBranchCommand("app", undefined, {}, store)).rejects.toThrow("--clear");
      await expect(autoUpdateBranchCommand("app", "main", { clear: true }, store)).rejects.toThrow(
        "--clear"
      );
      await store.updateRepository({ ...repo, name: "docs", source: "local-folder", url: null });
      await expect(autoUpdateBranchCommand("docs", "main", {}, store)).rejects.toThrow("folder");
    });
  });

  describe("loop", () => {
    it("finishes the running update on stop and leaves the rest for later", async () => {
      await register("a");
      await register("b");
      const before = await service().checkAll();
      const pushed = await pushCommit("a", "second.ts");
      await pushCommit("b", "second.ts");
      const controller = new AbortController();
      await service({
        update: (name) => {
          controller.abort();
          return coordinator.updateRepository(name);
        },
      }).run(controller.signal);
      expect(await indexedCommit("a")).toBe(pushed);
      expect((await store.getRepository("a"))?.updateInProgress).toBe(false);
      const after = (await readAutoUpdateStatus(dataPath))?.repositories;
      expect(after?.["a"]?.outcome).toBe("updated");
      expect(after?.["b"]).toEqual(before.repositories["b"]);
    });

    it("counts the check itself towards the period and does not overlap checks", async () => {
      const controller = new AbortController();
      const sleeps: number[] = [];
      const minutes = [2, 7];
      let clock = 0;
      let active = 0;
      await service({
        now: () => clock,
        repositoryService: {
          listRepositories: async () => {
            expect(++active).toBe(1);
            clock += (minutes[sleeps.length] ?? 0) * 60_000;
            return [];
          },
          getRepository: async () => null,
        },
        onCheck: () => active--,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
          if (sleeps.length === 2) controller.abort();
        },
      }).run(controller.signal);
      expect(sleeps).toEqual([180_000, 0]);
      // checkAll records errors instead of throwing, a failed expectation included
      expect((await readAutoUpdateStatus(dataPath))?.lastError).toBeUndefined();
    });

    it("keeps running after a failed check and passes on timer errors", async () => {
      const failing = service({
        repositoryService: {
          listRepositories: () => Promise.reject(new Error("unreadable")),
          getRepository: () => Promise.resolve(null),
        },
        sleep: () => Promise.reject(new Error("timer")),
      });
      await expect(failing.run(new AbortController().signal)).rejects.toThrow("timer");
      expect((await failing.checkAll()).lastError?.message).toBe("unreadable");
    });

    it("does not stop when the status record cannot be written", async () => {
      await writeFile(join(root, "file"), "");
      const status = await service({ dataPath: join(root, "file") }).checkAll();
      expect(status.repositories).toEqual({});
    });
  });

  describe("single checker per data directory", () => {
    it("refuses a second checker until the first one releases the lock", () => {
      const release = acquireAutoUpdateLock(dataPath);
      expect(() => acquireAutoUpdateLock(dataPath)).toThrow("already running");
      release();
      acquireAutoUpdateLock(dataPath)();
    });

    it("holds across processes and ends when the owner is killed", async () => {
      const module = join(import.meta.dir, "../../../src/services/auto-update-service.ts");
      const owner = Bun.spawn(
        [
          process.execPath,
          "-e",
          `const { acquireAutoUpdateLock } = await import(${JSON.stringify(pathToFileURL(module).href)});
           globalThis.release = acquireAutoUpdateLock(${JSON.stringify(dataPath)});
           console.log("locked");
           setInterval(() => {}, 1000);`,
        ],
        { stdout: "pipe" }
      );
      try {
        const { value } = await owner.stdout.getReader().read();
        expect(new TextDecoder().decode(value)).toContain("locked");
        expect(() => acquireAutoUpdateLock(dataPath)).toThrow("already running");
      } finally {
        owner.kill("SIGKILL");
        await owner.exited;
      }
      acquireAutoUpdateLock(dataPath)();
    });
  });

  describe("commands", () => {
    const savedInterval = Bun.env[AUTO_UPDATE_INTERVAL_ENV];
    let output: string[];
    let log: Mock<typeof console.log>;

    beforeEach(() => {
      output = [];
      log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        output.push(stripVTControlCharacters(args.join(" ")));
      });
    });

    afterEach(() => {
      log.mockRestore();
      if (savedInterval === undefined) delete Bun.env[AUTO_UPDATE_INTERVAL_ENV];
      else Bun.env[AUTO_UPDATE_INTERVAL_ENV] = savedInterval;
      delete Bun.env["GIT_PAT"];
    });

    /** Start the command, wait for its first check, run `body`, then stop it with `signal`. */
    async function whileRunning(
      deps: CliDependencies,
      signal: "SIGINT" | "SIGTERM" | "SIGHUP",
      body: () => Promise<void> = async () => {}
    ): Promise<void> {
      const listeners = process.listenerCount(signal);
      let ended = false;
      let handled = false;
      const running = autoUpdateCommand(async () => deps).finally(() => (ended = true));
      running.catch(() => {}); // Reported by the await below
      try {
        // The summary line starts with the time of the check
        while (!ended && !output.some((line) => /^\d{4}-.*Z /.test(line))) await Bun.sleep(20);
        if (!ended) await body();
      } finally {
        handled = process.listenerCount(signal) > listeners;
        // Stop the command in any case, so a missing handler fails below and not by timeout
        const stopSignal = handled ? signal : "SIGINT";
        if (!ended) process.emit(stopSignal, stopSignal);
        await running;
      }
      expect(handled).toBe(true);
      expect(process.listenerCount(signal)).toBe(listeners);
    }

    function dependencies(healthy = true): CliDependencies {
      return {
        repositoryService: store,
        updateCoordinator: coordinator,
        chromaClient: { healthCheck: async () => healthy },
        graphAdapter: { disconnect: mock(async () => {}) },
        dataPath,
      } as unknown as CliDependencies;
    }

    it("does nothing when disabled and rejects invalid values before connecting", async () => {
      const initialize = mock(async () => dependencies());
      Bun.env[AUTO_UPDATE_INTERVAL_ENV] = "0";
      await autoUpdateCommand(initialize);
      expect(output.join("\n")).toContain("disabled");

      Bun.env[AUTO_UPDATE_INTERVAL_ENV] = "often";
      await expect(autoUpdateCommand(initialize)).rejects.toThrow("got 'often'");
      expect(initialize).not.toHaveBeenCalled();
    });

    // No service is contacted: both cases end before the dependencies are created
    it.each([
      ["0", 0, "disabled"],
      ["", 0, "disabled"],
      ["often", 1, "got 'often'"],
    ])("exits for the setting '%s' with code %d", (value, code, text) => {
      const result = Bun.spawnSync(
        [process.execPath, join(import.meta.dir, "../../../src/cli/index.ts"), "auto-update"],
        {
          cwd: root,
          env: { ...process.env, [AUTO_UPDATE_INTERVAL_ENV]: value },
          timeout: 30_000,
        }
      );
      expect(result.stdout.toString() + result.stderr.toString()).toContain(text);
      expect(result.exitCode).toBe(code);
    });

    it("turns off git prompts before anything can run git", async () => {
      Bun.env[AUTO_UPDATE_INTERVAL_ENV] = "5";
      delete process.env["GIT_TERMINAL_PROMPT"];
      delete process.env["GCM_INTERACTIVE"];
      let seen: (string | undefined)[] = [];
      await expect(
        autoUpdateCommand(async () => {
          seen = [process.env["GIT_TERMINAL_PROMPT"], process.env["GCM_INTERACTIVE"]];
          throw new Error("stop here");
        })
      ).rejects.toThrow("stop here");
      expect(seen).toEqual(["0", "never"]);
    });

    it("updates to the branch chosen through the CLI", async () => {
      await register("app");
      const author = join(root, "app-author");
      git(author, "switch", "-c", "develop");
      const develop = await commit(author, "develop.ts");
      git(author, "push", "origin", "develop");
      const cli = join(import.meta.dir, "../../../src/cli/index.ts");
      const run = (...args: string[]): number =>
        Bun.spawnSync([process.execPath, cli, "auto-update-branch", ...args], {
          cwd: root,
          env: { ...process.env, DATA_PATH: dataPath },
          timeout: 30_000,
        }).exitCode;

      expect(run("app", "a..b")).toBe(1);
      expect(run("app", "develop")).toBe(0);
      Bun.env[AUTO_UPDATE_INTERVAL_ENV] = "5";
      await whileRunning(dependencies(), "SIGINT");
      expect(output.join("\n")).toContain("1 updated");
      expect(await indexedCommit("app")).toBe(develop);

      expect(run("app", "--clear")).toBe(0);
      expect((await store.getRepository("app"))?.autoUpdateBranch).toBeUndefined();
    });

    it("sends the configured token to the remote", async () => {
      const repo = await register("app");
      const remote = await privateRemote(repo.lastIndexedCommitSha);
      try {
        await store.updateRepository({ ...repo, url: remote.url });
        Bun.env[AUTO_UPDATE_INTERVAL_ENV] = "5";
        Bun.env["GIT_PAT"] = "tok123";
        await whileRunning(dependencies(), "SIGINT");
        expect(output.join("\n")).toContain("1 current");
        expect(remote.requests.join("\n")).toContain("tok123:");
      } finally {
        remote.stop();
      }
    });

    // SIGHUP: the terminal was closed
    it.each(["SIGINT", "SIGHUP"] as const)("checks until %s, then cleans up", async (signal) => {
      await register("app");
      const pushed = await pushCommit("app", "second.ts");
      Bun.env[AUTO_UPDATE_INTERVAL_ENV] = "5";
      const deps = dependencies();
      const refused = dependencies();
      await whileRunning(deps, signal, async () => {
        await expect(autoUpdateCommand(async () => refused)).rejects.toThrow("already running");
      });

      expect(refused.graphAdapter?.disconnect).toHaveBeenCalledTimes(1);
      expect(output.join("\n")).toContain("1 updated");
      expect(await indexedCommit("app")).toBe(pushed);
      expect(output).toContain("  app: updated");
      expect(deps.graphAdapter?.disconnect).toHaveBeenCalledTimes(1);
      acquireAutoUpdateLock(dataPath)();
    });

    it("does not start an update while the vector store is unreachable", async () => {
      await register("app");
      await pushCommit("app", "second.ts");
      Bun.env[AUTO_UPDATE_INTERVAL_ENV] = "5";
      await whileRunning(dependencies(false), "SIGTERM");
      expect(output.join("\n")).toContain("1 failed");
      expect(output.join("\n")).toContain("ChromaDB is not reachable");
      expect(processChanges).not.toHaveBeenCalled();
    });

    it("shows the last check in the status output", async () => {
      await register("app", "local-git");
      const deps = dependencies();
      await statusCommand({}, deps);
      expect(output.join("\n")).not.toContain("Automatic Updates");
      for (const metrics of [false, true]) {
        output.length = 0;
        await statusCommand({ json: true, metrics }, deps);
        expect(JSON.parse(output.join("\n"))).not.toHaveProperty("autoUpdate");
      }

      await commit(join(root, "app-clone"), "second.ts");
      const status = await service().checkAll();
      output.length = 0;
      await statusCommand({}, deps);
      expect(output.join("\n")).toContain("every 5 min");
      expect(output.join("\n")).toContain("app: updated");

      for (const metrics of [false, true]) {
        output.length = 0;
        await statusCommand({ json: true, metrics }, deps);
        expect(JSON.parse(output.join("\n"))).toMatchObject({ autoUpdate: status });
      }
    });

    it("formats overdue checks and the last error", () => {
      const at = "2026-01-01T00:00:00.000Z";
      const text = stripVTControlCharacters(
        formatAutoUpdateStatus(
          {
            intervalMinutes: 5,
            lastCheckAt: at,
            repositories: {
              good: { outcome: "current", checkedAt: at, branch: "develop" },
              bad: { outcome: "failed", checkedAt: at, detail: "no route" },
            },
            lastError: { at, repository: "bad", message: "no route" },
          },
          Date.parse(at) + 11 * 60_000
        )
      );
      expect(text).toContain("Overdue");
      expect(text).toContain("bad: failed - no route");
      expect(text).toContain("Last error: 2026-01-01 00:00:00 UTC bad: no route");
      expect(text).toContain("good: current (follows 'develop')");
      expect(
        formatAutoUpdateStatus(
          {
            intervalMinutes: 5,
            lastCheckAt: at,
            repositories: {},
            lastError: { at, message: "x" },
          },
          Date.parse(at) + 10 * 60_000
        )
      ).not.toContain("Overdue");
    });
  });
});
