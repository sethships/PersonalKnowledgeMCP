/**
 * Incremental update coordinator for `local-folder` repositories.
 *
 * Mirrors the surface of {@link IncrementalUpdateCoordinator} —
 * `updateRepository(name)` returns the same `CoordinatorResult` — so the
 * `trigger_incremental_update` MCP tool can dispatch on `repo.source` without
 * the call site caring which backend ran.
 *
 * The git-flavored coordinator drives change detection from `git diff`
 * (against GitHub's API or `simple-git`) and treats the commit SHA as the
 * version anchor. This local-folder variant drives change detection from a
 * persisted `FileManifest` — a per-file `(sha256, size, mtime)` map — and
 * records `local-<isoDate>` markers in `UpdateHistoryEntry` instead of git
 * SHAs (the `RepositoryInfo` schema was relaxed in Phase A specifically to
 * accept these).
 *
 * Failure semantics match the git coordinator's:
 *
 *   - `drift_detected` → the registered `localPath` is missing or unreadable
 *     (user moved or deleted the folder). Recoverable via re-registration.
 *   - `no_changes`     → the change detector returned an empty diff.
 *   - `updated`        → pipeline ran; manifest rewritten; metadata advanced.
 *   - `failed`         → pipeline rejected ALL files; manifest left untouched.
 *
 * @module services/local-folder-update-coordinator
 */

import { stat } from "node:fs/promises";
import type { Logger } from "pino";
import { getComponentLogger } from "../logging/index.js";
import type {
  RepositoryMetadataService,
  RepositoryInfo,
  UpdateHistoryEntry,
} from "../repositories/types.js";
import { IncrementalUpdatePipeline } from "./incremental-update-pipeline.js";
import { addHistoryEntry } from "../repositories/metadata-store.js";
import type { CoordinatorResult } from "./incremental-update-coordinator-types.js";
import {
  RepositoryNotFoundError,
  ConcurrentUpdateError,
} from "./incremental-update-coordinator-errors.js";
import { isStaleUpdateLock, formatElapsedTime } from "./interrupted-update-detector.js";
import { FileManifestStoreImpl, FILE_MANIFEST_EMPTY_GENERATED_AT } from "./file-manifest-store.js";
import type { FileManifestEntry } from "./file-manifest-store.js";
import { LocalFolderChangeDetector } from "./local-folder-change-detector.js";

/** Configuration accepted by the coordinator constructor. */
export interface LocalFolderCoordinatorConfig {
  /** Optional history-rotation cap, mirroring the git coordinator's option. */
  updateHistoryLimit?: number;
}

/**
 * Pluggable watch-manager surface used by the coordinator's lifecycle
 * methods. Phase C wires a real `LocalFolderRepoWatchManager` (chokidar +
 * `FolderEventRouter`); tests can pass a fake. When omitted the coordinator
 * still persists `watchEnabled` to metadata but no live watcher attaches —
 * useful for environments that disable filesystem watchers entirely.
 */
export interface LocalFolderWatchManager {
  startWatching(repo: RepositoryInfo): Promise<void>;
  stopWatching(repoName: string): Promise<void>;
}

/**
 * Coordinator for incremental updates of `local-folder` repositories.
 */
export class LocalFolderUpdateCoordinator {
  private readonly logger: Logger;
  private readonly updateHistoryLimit: number;

  constructor(
    private readonly repositoryService: RepositoryMetadataService,
    private readonly updatePipeline: IncrementalUpdatePipeline,
    private readonly changeDetector: LocalFolderChangeDetector = new LocalFolderChangeDetector(),
    private readonly manifestStore: FileManifestStoreImpl = FileManifestStoreImpl.getInstance(),
    config: LocalFolderCoordinatorConfig = {},
    private readonly watchManager?: LocalFolderWatchManager
  ) {
    this.logger = getComponentLogger("services:local-folder-update-coordinator");
    this.updateHistoryLimit = config.updateHistoryLimit ?? 50;
  }

  /**
   * Start the filesystem watcher for a `local-folder` repo and persist the
   * `watchEnabled: true` flag so the MCP server can restore the watch on
   * restart (Phase C / T5.3).
   *
   * Safe to call when no watch manager was injected — the persistence step
   * still runs so the next process startup (with a watch manager wired) will
   * resume the watch automatically. This makes the registration code path
   * insensitive to whether the current process has a live watcher fleet.
   */
  async startWatching(repo: RepositoryInfo): Promise<void> {
    if (repo.source !== "local-folder") {
      throw new Error(
        `startWatching requires a local-folder repository, got source="${repo.source}" for "${repo.name}"`
      );
    }

    if (this.watchManager) {
      await this.watchManager.startWatching(repo);
    } else {
      this.logger.info(
        { repository: repo.name },
        "startWatching: no watch manager wired; persisting watchEnabled=true only"
      );
    }

    if (repo.watchEnabled !== true) {
      await this.repositoryService.updateRepository({ ...repo, watchEnabled: true });
    }
  }

  /**
   * Stop the filesystem watcher for a `local-folder` repo and persist
   * `watchEnabled: false` so the watcher does not resume on restart.
   */
  async stopWatching(repositoryName: string): Promise<void> {
    if (this.watchManager) {
      await this.watchManager.stopWatching(repositoryName);
    }

    const repo = await this.repositoryService.getRepository(repositoryName);
    if (!repo) return;
    if (repo.watchEnabled === true) {
      await this.repositoryService.updateRepository({ ...repo, watchEnabled: false });
    }
  }

  /**
   * Run an incremental update for a `local-folder` repository.
   *
   * Defensive against being invoked for a repo whose `source` is not
   * `local-folder` — returns a `failed` result with a descriptive error rather
   * than touching the pipeline. The dispatch in `trigger_incremental_update.ts`
   * already routes by source, but a second layer here makes the coordinator
   * safe to call directly from tests and future call sites.
   *
   * @param repositoryName - Name from `RepositoryInfo.name`.
   * @returns `CoordinatorResult` with the same shape the git coordinator emits.
   */
  async updateRepository(repositoryName: string): Promise<CoordinatorResult> {
    const startTime = Date.now();
    const logger = this.logger.child({ repository: repositoryName });

    let inProgressFlagSet = false;
    // The `updateStartedAt` THIS run wrote, doubling as the lock's owner token.
    // Once the lock became a lease, another run can legitimately take it over
    // mid-flight, and neither the final metadata write nor the `finally`
    // cleanup may touch a lock that is no longer ours.
    let ownedLockToken: string | undefined;
    let repo: RepositoryInfo | null = null;

    try {
      repo = await this.repositoryService.getRepository(repositoryName);
      if (!repo) {
        throw new RepositoryNotFoundError(repositoryName);
      }

      if (repo.source !== "local-folder") {
        logger.warn(
          { source: repo.source },
          "LocalFolderUpdateCoordinator invoked for non-local-folder repo; refusing"
        );
        return this.failedResult(
          `Repository '${repositoryName}' has source '${repo.source}', not 'local-folder'.`,
          startTime
        );
      }

      // Concurrent-update guard mirrors the git coordinator (line 253).
      //
      // TOCTOU caveat (PR #573 review M-4): the read here and the write below
      // (`updateInProgress: true`) are separate operations. The MCP path is
      // safe because `JobTracker` and the rate limiter dedupe concurrent
      // invocations before they reach the coordinator. Direct callers (CLI
      // `pk-mcp update`, recovery) carry a small race risk: two concurrent
      // CLI invocations could both observe `updateInProgress=false`, both
      // proceed to set it to `true`, and then race the metadata writes at
      // line ~273. Manifest writes are serialized per-repo via the
      // `FileManifestStoreImpl` write queue so the index itself stays
      // consistent.
      //
      // The write side is now owner-checked, which is what closes that gap: the
      // `updateStartedAt` this run writes below doubles as an owner token, and
      // both the final metadata write and the `finally` cleanup compare against
      // it before touching the record. A run whose lease was taken over
      // abandons its write instead of clobbering the current owner's, so the
      // remaining race is limited to which run ends up owning the lock, not to
      // losing a committed update.
      //
      // Stale-lease takeover mirrors the git coordinator: a flag left behind
      // by a hard kill or an indefinitely hung run would otherwise block every
      // future update with no MCP-side way to clear it.
      if (repo.updateInProgress && repo.updateStartedAt) {
        if (!isStaleUpdateLock(repo.updateStartedAt)) {
          throw new ConcurrentUpdateError(repositoryName, repo.updateStartedAt);
        }
        logger.warn(
          {
            repository: repositoryName,
            updateStartedAt: repo.updateStartedAt,
            elapsed: formatElapsedTime(Date.now() - new Date(repo.updateStartedAt).getTime()),
          },
          "Reclaiming stale in-progress lock from an interrupted update and continuing"
        );
      }

      // Drift: the registered folder is gone (user moved, renamed, or deleted it).
      // No exception — return drift_detected, the existing surface for this state.
      const localPathOk = await this.localPathExistsAsDirectory(repo.localPath);
      if (!localPathOk) {
        logger.warn(
          { localPath: repo.localPath },
          "Drift detected — registered local folder no longer exists or is not readable"
        );
        return {
          status: "drift_detected",
          stats: this.zeroStats(),
          errors: [],
          durationMs: Date.now() - startTime,
        };
      }

      // Mark in-progress so a crash mid-pipeline is recoverable on next call.
      const updateStartedAt = new Date().toISOString();
      await this.repositoryService.updateRepository({
        ...repo,
        updateInProgress: true,
        updateStartedAt,
      });
      inProgressFlagSet = true;
      ownedLockToken = updateStartedAt;

      // Detect changes against the prior manifest.
      const priorManifest = await this.manifestStore.loadManifest(repositoryName);
      const { changes, nextManifestFiles } = await this.changeDetector.detect(repo);

      if (changes.length === 0) {
        // No changes — clear in-progress and bail. We deliberately do NOT rewrite
        // the manifest here because nothing changed; keeping the prior generatedAt
        // makes "last update timestamp" diagnostics more meaningful.
        //
        // Owner-checked for the same reason as the final write below: this
        // spreads `repo`, the snapshot taken at OUR start time. If the lease was
        // reclaimed while change detection ran, committing it would both revert
        // the current owner's record and clear a lock that is not ours. The
        // window is small (the full lease has to elapse between acquiring the
        // lock and finishing detection) but the failure mode is identical.
        const lockHolder = await this.repositoryService.getRepository(repositoryName);
        if (lockHolder && lockHolder.updateStartedAt !== ownedLockToken) {
          inProgressFlagSet = false; // Not ours to clear.
          logger.error(
            {
              ownedLockToken,
              currentLock: lockHolder.updateStartedAt,
            },
            "Update lease was reclaimed by a concurrent run; abandoning the no-changes metadata " +
              "write to avoid overwriting the current owner."
          );
        } else {
          await this.repositoryService.updateRepository({
            ...repo,
            updateInProgress: false,
            updateStartedAt: undefined,
          });
          inProgressFlagSet = false;
        }
        logger.info("No changes detected — local folder is up to date");
        return {
          status: "no_changes",
          stats: this.zeroStats(),
          errors: [],
          durationMs: Date.now() - startTime,
        };
      }

      // Run the existing pipeline. Its contract is source-agnostic — it consumes
      // FileChange[] without caring whether they came from git diff or a
      // manifest diff (incremental-update-pipeline.ts:161).
      const pipelineResult = await this.updatePipeline.processChanges(changes, {
        repository: repo.name,
        localPath: repo.localPath,
        collectionName: repo.collectionName,
        includeExtensions: repo.includeExtensions,
        excludePatterns: repo.excludePatterns,
        // Per-repository provider fallback for legacy collections without
        // embedding metadata (#591)
        repoEmbedding: {
          provider: repo.embeddingProvider,
          model: repo.embeddingModel,
          dimensions: repo.embeddingDimensions,
        },
      });

      const totalFilesProcessed =
        pipelineResult.stats.filesAdded +
        pipelineResult.stats.filesModified +
        pipelineResult.stats.filesDeleted;

      let historyStatus: "success" | "partial" | "failed" | "incomplete";
      if (pipelineResult.errors.length === 0) {
        historyStatus = "success";
      } else if (totalFilesProcessed === 0) {
        historyStatus = "failed";
      } else if (pipelineResult.errors.length >= totalFilesProcessed) {
        historyStatus = "failed";
      } else {
        historyStatus = "partial";
      }

      // For files the pipeline reported errors on, carry the PRIOR fingerprint
      // forward instead of the freshly-walked one. Without this, a partial
      // failure rewrites the manifest with the new (sha256, size, mtime) of an
      // errored file, so the next update sees a clean diff and never retries it
      // — silent permanent data loss in the index. If the file had no prior
      // fingerprint (it was an `added` change that errored), drop it from the
      // manifest entirely so the next walk reports it as `added` again.
      // A failed embedding batch names its files in `affectedFiles`, not in `path`.
      const errorPaths = new Set(pipelineResult.errors.flatMap((e) => e.affectedFiles ?? [e.path]));
      for (const errPath of errorPaths) {
        const prior = priorManifest.files[errPath];
        if (prior) {
          nextManifestFiles[errPath] = prior;
        } else {
          delete nextManifestFiles[errPath];
        }
      }

      // Rewrite the manifest ONLY if the pipeline didn't outright fail. Leaving
      // the prior manifest in place on full failure means the next update sees
      // the same diff and can retry, rather than silently advancing the
      // baseline past unprocessed files.
      const manifestRewritten = historyStatus !== "failed";
      const newManifest = this.changeDetector.buildNextManifest(repositoryName, nextManifestFiles);
      if (manifestRewritten) {
        await this.manifestStore.saveManifest(repositoryName, newManifest);
      }

      // Synthetic SHA markers per Phase A's relaxed schema. The "previous"
      // marker is the manifest we diffed against; "new" is the manifest we
      // just wrote (or would have written, if we wrote one).
      const previousMarker =
        priorManifest.generatedAt === FILE_MANIFEST_EMPTY_GENERATED_AT
          ? `local-${FILE_MANIFEST_EMPTY_GENERATED_AT}`
          : `local-${priorManifest.generatedAt}`;
      const newMarker = manifestRewritten ? `local-${newManifest.generatedAt}` : previousMarker;

      const historyEntry: UpdateHistoryEntry = {
        timestamp: new Date().toISOString(),
        previousCommit: previousMarker,
        newCommit: newMarker,
        filesAdded: pipelineResult.stats.filesAdded,
        filesModified: pipelineResult.stats.filesModified,
        filesDeleted: pipelineResult.stats.filesDeleted,
        chunksUpserted: pipelineResult.stats.chunksUpserted,
        chunksDeleted: pipelineResult.stats.chunksDeleted,
        durationMs: pipelineResult.stats.durationMs,
        errorCount: pipelineResult.errors.length,
        status: historyStatus,
        // Surface oversized-chunk skips (issue #589) when the pipeline reported any.
        ...(pipelineResult.stats.chunksSkipped !== undefined && {
          chunksSkipped: pipelineResult.stats.chunksSkipped,
        }),
        skippedFileCount: pipelineResult.filterStats.skippedChanges,
        eligibleFileCount: pipelineResult.filterStats.eligibleChanges,
        ...(pipelineResult.stats.graph && {
          graphNodesCreated: pipelineResult.stats.graph.graphNodesCreated,
          graphNodesDeleted: pipelineResult.stats.graph.graphNodesDeleted,
          graphRelationshipsCreated: pipelineResult.stats.graph.graphRelationshipsCreated,
          graphRelationshipsDeleted: pipelineResult.stats.graph.graphRelationshipsDeleted,
          graphFilesProcessed: pipelineResult.stats.graph.graphFilesProcessed,
          graphFilesSkipped: pipelineResult.stats.graph.graphFilesSkipped,
          graphErrorCount: pipelineResult.stats.graph.graphErrors.length,
        }),
      };

      const updatedHistory = addHistoryEntry(
        repo.updateHistory,
        historyEntry,
        this.updateHistoryLimit
      );

      // Content changed, but errors kept every chunk from being stored. This can
      // still be "partial", because one failed batch is a single error.
      const nothingStored =
        pipelineResult.stats.filesAdded + pipelineResult.stats.filesModified > 0 &&
        pipelineResult.stats.chunksUpserted === 0 &&
        pipelineResult.errors.length > 0;

      // Count files by manifest entries, not by pipeline stats: the stats include
      // files whose chunks were lost, and those are added again on the next run.
      const { includeExtensions, excludePatterns } = repo;
      const countIndexable = (files: Record<string, FileManifestEntry>): number =>
        IncrementalUpdatePipeline.selectProcessableChanges(
          Object.keys(files).map((path) => ({ path, status: "modified" })),
          includeExtensions,
          excludePatterns
        ).length;
      const fileCountDelta = manifestRewritten
        ? countIndexable(nextManifestFiles) - countIndexable(priorManifest.files)
        : 0;

      const updatedMetadata: RepositoryInfo = {
        ...repo,
        updateHistory: updatedHistory,
        // Reported as "last indexed", so it advances only when the index did.
        // The time of an unsuccessful attempt is kept in updateHistory.
        lastIncrementalUpdateAt:
          historyStatus === "failed" || nothingStored
            ? repo.lastIncrementalUpdateAt
            : new Date().toISOString(),
        incrementalUpdateCount: (repo.incrementalUpdateCount || 0) + 1,
        fileCount: repo.fileCount + fileCountDelta,
        chunkCount:
          repo.chunkCount +
          pipelineResult.stats.chunksUpserted -
          pipelineResult.stats.chunksDeleted,
        status: historyStatus === "failed" ? "error" : "ready",
        errorMessage:
          historyStatus === "failed"
            ? `Incremental update failed with ${pipelineResult.errors.length} error(s)`
            : undefined,
        updateInProgress: false,
        updateStartedAt: undefined,
      };

      // Another run may have reclaimed the lease while we were working. Our
      // `updatedMetadata` is spread from a snapshot taken at OUR start time, so
      // committing it would overwrite everything the current owner has written.
      const lockHolder = await this.repositoryService.getRepository(repositoryName);
      if (lockHolder && lockHolder.updateStartedAt !== ownedLockToken) {
        inProgressFlagSet = false; // Not ours to clear.
        logger.error(
          {
            repository: repositoryName,
            ownedLockToken,
            currentLock: lockHolder.updateStartedAt,
          },
          "Update lease was reclaimed by a concurrent run; abandoning metadata write to avoid " +
            "overwriting the current owner. The index changes made by this run remain in place " +
            "and the next update will reconcile them."
        );
      } else {
        await this.repositoryService.updateRepository(updatedMetadata);
        inProgressFlagSet = false;
      }

      const resultStatus: CoordinatorResult["status"] =
        historyStatus === "failed" ? "failed" : "updated";

      const durationMs = Date.now() - startTime;
      logger.info(
        {
          status: resultStatus,
          filesAdded: pipelineResult.stats.filesAdded,
          filesModified: pipelineResult.stats.filesModified,
          filesDeleted: pipelineResult.stats.filesDeleted,
          durationMs,
        },
        "Local folder incremental update completed"
      );

      return {
        status: resultStatus,
        commitSha: newMarker,
        commitMessage: undefined,
        stats: pipelineResult.stats,
        errors: pipelineResult.errors,
        durationMs,
      };
    } catch (error) {
      logger.error({ err: error }, "Local folder incremental update failed with unhandled error");
      throw error;
    } finally {
      // Mirror the git coordinator's safety net: if we set the in-progress
      // flag and didn't clear it on the happy path, clear it now so the next
      // attempt isn't blocked by a stale lock.
      if (inProgressFlagSet && repo) {
        try {
          // Only release a lock that is still ours: past the lease another run
          // can have taken it over, and clearing that one would let a third run
          // start while the current owner is still writing.
          const current = await this.repositoryService.getRepository(repositoryName);
          if (current && current.updateInProgress && current.updateStartedAt === ownedLockToken) {
            await this.repositoryService.updateRepository({
              ...current,
              updateInProgress: false,
              updateStartedAt: undefined,
            });
          }
        } catch (cleanupErr) {
          this.logger.warn(
            { err: cleanupErr, repository: repositoryName },
            "Failed to clear in-progress flag during error cleanup"
          );
        }
      }
    }
  }

  private async localPathExistsAsDirectory(absPath: string): Promise<boolean> {
    try {
      const st = await stat(absPath);
      return st.isDirectory();
    } catch {
      return false;
    }
  }

  private zeroStats(): CoordinatorResult["stats"] {
    return {
      filesAdded: 0,
      filesModified: 0,
      filesDeleted: 0,
      chunksUpserted: 0,
      chunksDeleted: 0,
      durationMs: 0,
    };
  }

  private failedResult(message: string, startTime: number): CoordinatorResult {
    return {
      status: "failed",
      stats: this.zeroStats(),
      errors: [{ path: "(coordinator)", error: message }],
      durationMs: Date.now() - startTime,
    };
  }
}
