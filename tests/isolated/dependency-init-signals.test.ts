/**
 * Tests for the options of initializeDependencies used by `pk-mcp auto-update`.
 *
 * Isolated: the function creates process-wide singletons. Every connection is
 * stubbed and all paths point to a temporary directory.
 */

/* eslint-disable @typescript-eslint/await-thenable */

import { afterEach, beforeEach, describe, expect, it, spyOn, type Mock } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TokenStoreImpl } from "../../src/auth/token-store.js";
import { initializeDependencies } from "../../src/cli/utils/dependency-init.js";
import { FalkorDBAdapter } from "../../src/graph/adapters/FalkorDBAdapter.js";
import { resetLogger } from "../../src/logging/index.js";
import { RepositoryMetadataStoreImpl } from "../../src/repositories/metadata-store.js";
import { FileManifestStoreImpl } from "../../src/services/file-manifest-store.js";
import { WatchedFolderStoreImpl } from "../../src/services/watched-folder-store.js";
import { ChromaStorageClientImpl } from "../../src/storage/chroma-client.js";

const EVENTS = ["SIGINT", "SIGTERM", "beforeExit"] as const;

describe("initializeDependencies options for long-running commands", () => {
  const savedEnv = { ...process.env };
  let root: string;
  let stubs: { mockRestore: () => void }[];
  let graphConnect: Mock<FalkorDBAdapter["connect"]>;
  let graphHealth: Mock<FalkorDBAdapter["healthCheck"]>;
  let listeners: Map<string, unknown[]>;

  function resetSingletons(): void {
    RepositoryMetadataStoreImpl.resetInstance();
    FileManifestStoreImpl.resetInstance();
    WatchedFolderStoreImpl.resetInstance();
    TokenStoreImpl.resetInstance();
    resetLogger();
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pk-dependency-init-"));
    resetSingletons();
    Object.assign(process.env, {
      DATA_PATH: join(root, "data"),
      CLONE_PATH: join(root, "clones"),
      EMBEDDING_PROVIDER: "transformersjs",
      GRAPH_ADAPTER: "falkordb",
      FALKORDB_PASSWORD: "",
      GITHUB_PAT: "gh-test",
      GIT_PAT: "git-test",
      LOG_LEVEL: "silent",
      LOG_FORMAT: "json",
    });
    graphConnect = spyOn(FalkorDBAdapter.prototype, "connect").mockResolvedValue(undefined);
    graphHealth = spyOn(FalkorDBAdapter.prototype, "healthCheck").mockResolvedValue(true);
    stubs = [
      graphConnect,
      graphHealth,
      spyOn(FalkorDBAdapter.prototype, "disconnect").mockResolvedValue(undefined),
      spyOn(ChromaStorageClientImpl.prototype, "connect").mockResolvedValue(undefined),
      spyOn(ChromaStorageClientImpl.prototype, "healthCheck").mockResolvedValue(true),
    ];
    listeners = new Map(EVENTS.map((event) => [event, process.listeners(event as "SIGINT")]));
  });

  afterEach(async () => {
    for (const event of EVENTS) {
      for (const listener of process.listeners(event as "SIGINT")) {
        if (!listeners.get(event)?.includes(listener)) process.removeListener(event, listener);
      }
    }
    for (const stub of stubs) stub.mockRestore();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    resetSingletons();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function added(signal: "SIGINT" | "SIGTERM"): number {
    return process.listenerCount(signal) - (listeners.get(signal)?.length ?? 0);
  }

  it("leaves stop signals to the command when exitOnSignal is false", async () => {
    const deps = await initializeDependencies({ exitOnSignal: false });
    expect(deps.graphAdapter).toBeDefined();
    expect([added("SIGINT"), added("SIGTERM")]).toEqual([0, 0]);
  });

  it("handles stop signals by default", async () => {
    await initializeDependencies();
    expect([added("SIGINT"), added("SIGTERM")]).toEqual([1, 1]);
  });

  it("gives the update coordinator the configured tokens", async () => {
    const { updateCoordinator } = await initializeDependencies();
    expect(updateCoordinator).toMatchObject({ githubPat: "gh-test", gitPat: "git-test" });
  });

  it("fails with requireGraph when the configured graph database is down", async () => {
    graphConnect.mockRejectedValue(new Error("connection refused"));
    await expect(initializeDependencies({ requireGraph: true })).rejects.toThrow(
      "FalkorDB is configured but not available: connection refused"
    );
    // Other commands go on without the graph
    expect((await initializeDependencies()).graphIngestionService).toBeUndefined();
  });

  it("fails with requireGraph when the graph database is unhealthy", async () => {
    graphHealth.mockResolvedValue(false);
    await expect(initializeDependencies({ requireGraph: true })).rejects.toThrow(
      "FalkorDB is configured but not available: health check failed"
    );
    expect((await initializeDependencies()).graphIngestionService).toBeUndefined();
  });

  it("does not require a graph database that is not configured", async () => {
    delete process.env["FALKORDB_PASSWORD"];
    const deps = await initializeDependencies({ requireGraph: true });
    expect(deps.graphAdapter).toBeUndefined();
  });
});
