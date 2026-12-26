/**
 * Integration tests for automatic index updates (issue #607).
 *
 * Real git repositories, real metadata store, real coordinator and pipeline, all
 * in a temporary directory. Only embeddings and vector storage are fakes, so no
 * live data directory or container is touched.
 */

/* eslint-disable @typescript-eslint/await-thenable */

import {
  afterEach,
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { autoUpdateCommand } from "../../../src/cli/commands/auto-update-command.js";
import { statusCommand } from "../../../src/cli/commands/status-command.js";
import { formatAutoUpdateStatus } from "../../../src/cli/output/formatters.js";
import type { CliDependencies } from "../../../src/cli/utils/dependency-init.js";
import { FileChunker } from "../../../src/ingestion/file-chunker.js";
import { getComponentLogger, initializeLogger, resetLogger } from "../../../src/logging/index.js";
import type { EmbeddingProvider } from "../../../src/providers/index.js";
import { RepositoryMetadataStoreImpl } from "../../../src/repositories/metadata-store.js";
import type { RepositoryInfo } from "../../../src/repositories/types.js";
import {
  AUTO_UPDATE_INTERVAL_ENV,
  AutoUpdateService,
  acquireAutoUpdateLock,
  parseAutoUpdateInterval,
  readAutoUpdateStatus,
  type AutoUpdateServiceOptions,
} from "../../../src/services/auto-update-service.js";
import type { GitHubClient } from "../../../src/services/github-client-types.js";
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
  const processChanges = spyOn(IncrementalUpdatePipeline.prototype, "processChanges");
  const upsertDocuments = mock(async () => {});

  function git(cwd: string, ...args: string[]): string {
    const result = Bun.spawnSync(
      ["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      { cwd }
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
      update: (name) => coordinator.updateRepository(name),
      dataPath,
      intervalMinutes: 5,
      ...overrides,
    });
  }

  beforeEach(async () => {
    initializeLogger({ level: "silent", format: "json" });
    root = await mkdtemp(join(tmpdir(), "pk-auto-update-"));
    dataPath = join(root, "data");
    RepositoryMetadataStoreImpl.resetInstance();
    store = RepositoryMetadataStoreImpl.getInstance(dataPath);
    processChanges.mockClear();
    upsertDocuments.mockClear();

    const embeddings = {
      providerId: "fake",
      modelId: "fake",
      dimensions: 2,
      generateEmbeddings: async (texts: string[]) => texts.map(() => [0.1, 0.2]),
    } as unknown as EmbeddingProvider;
    const storage = {
      upsertDocuments,
      deleteDocumentsByFilePrefix: async () => 0,
    } as unknown as ChromaStorageClient;
    coordinator = new IncrementalUpdateCoordinator(
      {} as GitHubClient,
      store,
      new IncrementalUpdatePipeline(
        new FileChunker(),
        embeddings,
        storage,
        getComponentLogger("test")
      )
    );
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
      expect(await store.getRepository("app")).toEqual(busy);
      expect(processChanges).not.toHaveBeenCalled();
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

    it("reports a remote that is ahead and leaves the checkout alone", async () => {
      const repo = await register("app", "local-git");
      const pushed = await pushCommit("app", "second.ts");
      const before = checkoutState(repo.localPath);

      const status = await service().checkAll();

      expect(status.repositories["app"]?.outcome).toBe("remote_ahead");
      expect(status.repositories["app"]?.detail).toContain(pushed.substring(0, 7));
      expect(checkoutState(repo.localPath)).toBe(before);
      expect(await indexedCommit("app")).toBe(repo.lastIndexedCommitSha);
      expect(processChanges).not.toHaveBeenCalled();

      // Fetched but not merged is still missing from the checkout
      git(repo.localPath, "fetch");
      expect((await service().checkAll()).repositories["app"]?.outcome).toBe("remote_ahead");
    });

    it("indexes commits made in the checkout", async () => {
      const repo = await register("app", "local-git");
      const local = await commit(repo.localPath, "local.ts");
      const before = checkoutState(repo.localPath);

      const status = await service().checkAll();

      expect(status.repositories["app"]).toMatchObject({ outcome: "updated" });
      expect(status.repositories["app"]?.detail).toBeUndefined();
      expect(await indexedCommit("app")).toBe(local);
      expect(checkoutState(repo.localPath)).toBe(before);
    });

    it("does not index another branch", async () => {
      const repo = await register("app", "local-git");
      git(repo.localPath, "switch", "-c", "feature");
      await commit(repo.localPath, "wip.ts");
      const status = await service().checkAll();
      expect(status.repositories["app"]?.outcome).toBe("skipped");
      expect(status.repositories["app"]?.detail).toContain("'feature'");
      expect(await indexedCommit("app")).toBe(repo.lastIndexedCommitSha);
    });

    it("works without a remote, with an unreachable one, and reports failed updates", async () => {
      const repo = await register("app", "local-git");
      git(repo.localPath, "remote", "set-url", "origin", join(root, "missing.git"));
      let result = (await service().checkAll()).repositories["app"];
      expect(result?.outcome).toBe("current");
      expect(result?.detail).toContain("Could not compare with the remote");

      git(repo.localPath, "remote", "remove", "origin");
      result = (await service().checkAll()).repositories["app"];
      expect(result?.outcome).toBe("current");
      expect(result?.detail).toBeUndefined();

      await commit(repo.localPath, "local.ts");
      const update = (): Promise<never> => Promise.reject(new Error("store down"));
      result = (await service({ update }).checkAll()).repositories["app"];
      expect(result).toMatchObject({ outcome: "failed", detail: "store down" });
    });
  });

  describe("loop", () => {
    it("finishes the running update on stop and leaves the rest for later", async () => {
      await register("a");
      await register("b");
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
      expect(Object.keys((await readAutoUpdateStatus(dataPath))?.repositories ?? {})).toEqual([
        "a",
      ]);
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
        output.push(args.join(" "));
      });
    });

    afterEach(() => {
      log.mockRestore();
      if (savedInterval === undefined) delete Bun.env[AUTO_UPDATE_INTERVAL_ENV];
      else Bun.env[AUTO_UPDATE_INTERVAL_ENV] = savedInterval;
    });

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

    it("checks until interrupted, then releases the lock and the graph connection", async () => {
      await register("app");
      const pushed = await pushCommit("app", "second.ts");
      Bun.env[AUTO_UPDATE_INTERVAL_ENV] = "5";
      const deps = dependencies();
      const running = autoUpdateCommand(async () => deps);
      while (!output.some((line) => line.includes("1 updated"))) await Bun.sleep(20);
      await expect(autoUpdateCommand(async () => deps)).rejects.toThrow("already running");
      process.emit("SIGINT", "SIGINT");
      await running;

      expect(await indexedCommit("app")).toBe(pushed);
      expect(output).toContain("  app: updated");
      expect(deps.graphAdapter?.disconnect).toHaveBeenCalledTimes(1);
      acquireAutoUpdateLock(dataPath)();
    });

    it("does not start an update while the vector store is unreachable", async () => {
      await register("app");
      await pushCommit("app", "second.ts");
      Bun.env[AUTO_UPDATE_INTERVAL_ENV] = "5";
      const running = autoUpdateCommand(async () => dependencies(false));
      while (!output.some((line) => line.includes("1 failed"))) await Bun.sleep(20);
      process.emit("SIGTERM", "SIGTERM");
      await running;
      expect(output.join("\n")).toContain("ChromaDB is not reachable");
      expect(processChanges).not.toHaveBeenCalled();
    });

    it("shows the last check in the status output", async () => {
      await register("app", "local-git");
      const deps = dependencies();
      await statusCommand({}, deps);
      expect(output.join("\n")).not.toContain("Automatic Updates");

      await pushCommit("app", "second.ts");
      const status = await service().checkAll();
      output.length = 0;
      await statusCommand({}, deps);
      expect(output.join("\n")).toContain("every 5 min");
      expect(output.join("\n")).toContain("remote_ahead");

      for (const metrics of [false, true]) {
        output.length = 0;
        await statusCommand({ json: true, metrics }, deps);
        expect(JSON.parse(output.join("\n"))).toMatchObject({ autoUpdate: status });
      }
    });

    it("formats overdue checks and the last error", () => {
      const at = "2026-01-01T00:00:00.000Z";
      const text = formatAutoUpdateStatus(
        {
          intervalMinutes: 5,
          lastCheckAt: at,
          repositories: {
            good: { outcome: "current", checkedAt: at },
            bad: { outcome: "failed", checkedAt: at, detail: "no route" },
          },
          lastError: { at, repository: "bad", message: "no route" },
        },
        Date.parse(at) + 11 * 60_000
      );
      expect(text).toContain("Overdue");
      expect(text).toContain("no route");
      expect(text).toContain("Last error: 2026-01-01 00:00:00 UTC bad: no route");
      expect(text).not.toContain("good");
      expect(
        formatAutoUpdateStatus(
          {
            intervalMinutes: 5,
            lastCheckAt: at,
            repositories: {},
            lastError: { at, message: "x" },
          },
          Date.parse(at)
        )
      ).not.toContain("Overdue");
    });
  });
});
