/**
 * Incremental Update Coordinator Service
 *
 * Orchestrates the complete incremental update workflow for repositories.
 * Coordinates GitHub API client, repository metadata, git operations, and
 * the incremental update pipeline to efficiently update the knowledge base.
 *
 * @module services/incremental-update-coordinator
 */

import simpleGit from "simple-git";
import type { SimpleGit } from "simple-git";
import { parseGitUrl } from "../utils/git-url-parser.js";
import { isLocalPath } from "../utils/path-utils.js";
import { buildAuthenticatedGitUrl, sanitizeGitUrl } from "../utils/git-auth-url.js";
import type { Logger } from "pino";
import { getComponentLogger } from "../logging/index.js";
import type {
  GitHubClient,
  CommitComparison,
  CommitInfo,
  FileChange,
} from "./github-client-types.js";
import type {
  RepositoryMetadataService,
  RepositoryInfo,
  UpdateHistoryEntry,
} from "../repositories/types.js";
import { IncrementalUpdatePipeline } from "./incremental-update-pipeline.js";
import { addHistoryEntry } from "../repositories/metadata-store.js";
import { GitHubNotFoundError } from "./github-client-errors.js";
import { isStaleUpdateLock, formatElapsedTime } from "./interrupted-update-detector.js";
import type {
  CoordinatorConfig,
  CoordinatorResult,
} from "./incremental-update-coordinator-types.js";
import type { IndexCompletenessChecker } from "./index-completeness-checker.js";
import type { CompletenessCheckResult } from "./index-completeness-types.js";
import {
  RepositoryNotFoundError,
  ForcePushDetectedError,
  ChangeThresholdExceededError,
  GitPullError,
  MissingCommitShaError,
  ConcurrentUpdateError,
} from "./incremental-update-coordinator-errors.js";

/** Default for {@link CoordinatorConfig.gitBlockTimeoutMs}. */
const GIT_BLOCK_TIMEOUT_MS = 10 * 60_000;

/**
 * Service for orchestrating incremental repository updates.
 *
 * Coordinates all steps of the update workflow:
 * 1. Load repository metadata
 * 2. Parse GitHub owner/repo from URL
 * 3. Fetch HEAD commit from GitHub API
 * 4. Compare with last indexed commit
 * 5. Handle special cases (no changes, force push, threshold exceeded)
 * 6. Update local clone via git pull
 * 7. Process changes through pipeline
 * 8. Update repository metadata with new commit SHA
 *
 * @example
 * ```typescript
 * const coordinator = new IncrementalUpdateCoordinator(
 *   githubClient,
 *   repositoryService,
 *   updatePipeline
 * );
 *
 * try {
 *   const result = await coordinator.updateRepository("my-api");
 *   if (result.status === "no_changes") {
 *     console.log("Repository is up-to-date");
 *   } else {
 *     console.log(`Updated to commit ${result.commitSha}`);
 *   }
 * } catch (error) {
 *   if (error instanceof ForcePushDetectedError) {
 *     console.log("Force push detected - trigger full re-index");
 *   } else if (error instanceof ChangeThresholdExceededError) {
 *     console.log("Too many changes - raise the limit or trigger full re-index");
 *   }
 * }
 * ```
 */
export class IncrementalUpdateCoordinator {
  /**
   * Maximum number of changed files an incremental update accepts.
   *
   * Counts only files the pipeline would process. Above this limit the update
   * is refused, because full re-indexing is typically more efficient.
   *
   * @default 500
   */
  private readonly changeFileThreshold: number;

  /**
   * Maximum number of update history entries to retain per repository.
   *
   * When the number of history entries exceeds this limit, the oldest
   * entries are automatically rotated out (FIFO).
   *
   * @default 20
   */
  private readonly updateHistoryLimit: number;

  /**
   * Lazy-initialized logger instance.
   */
  private _logger: Logger | null = null;

  /**
   * Optional custom git pull implementation for testing.
   */
  private readonly customGitPull?: (localPath: string, branch: string) => Promise<void>;

  /**
   * Optional completeness checker for post-update index validation.
   */
  private readonly completenessChecker?: IndexCompletenessChecker;

  /**
   * Optional factory for creating SimpleGit instances (for testing).
   */
  private readonly simpleGitFactory?: (path: string) => SimpleGit;

  /**
   * GitHub PAT used to refresh the authenticated `origin` URL before pulling.
   */
  private readonly githubPat?: string;

  /**
   * Generic git token for non-github hosts, used the same way as {@link githubPat}.
   */
  private readonly gitPat?: string;

  /**
   * Milliseconds without output after which a git process is killed.
   */
  private readonly gitBlockTimeoutMs: number;

  /**
   * Create an incremental update coordinator.
   *
   * @param githubClient - GitHub API client for commit detection
   * @param repositoryService - Service for repository metadata management
   * @param updatePipeline - Pipeline for processing file changes
   * @param config - Optional configuration (threshold, custom git pull for testing, etc.)
   */
  constructor(
    private readonly githubClient: GitHubClient,
    private readonly repositoryService: RepositoryMetadataService,
    private readonly updatePipeline: IncrementalUpdatePipeline,
    config: CoordinatorConfig & {
      customGitPull?: (localPath: string, branch: string) => Promise<void>;
      completenessChecker?: IndexCompletenessChecker;
      simpleGitFactory?: (path: string) => SimpleGit;
    } = {}
  ) {
    this.changeFileThreshold = config.changeFileThreshold ?? 500;
    this.updateHistoryLimit = config.updateHistoryLimit ?? 20;
    this.customGitPull = config.customGitPull;
    this.completenessChecker = config.completenessChecker;
    this.simpleGitFactory = config.simpleGitFactory;
    this.githubPat = config.githubPat;
    this.gitPat = config.gitPat;
    this.gitBlockTimeoutMs = config.gitBlockTimeoutMs ?? GIT_BLOCK_TIMEOUT_MS;
  }

  /**
   * Create a SimpleGit instance for the given path.
   * Uses injected factory if provided (for testing), otherwise uses simpleGit directly.
   */
  private createGit(path: string): SimpleGit {
    return this.simpleGitFactory
      ? this.simpleGitFactory(path)
      : simpleGit(path, { timeout: { block: this.gitBlockTimeoutMs } });
  }

  /**
   * Get logger instance (lazy initialization).
   */
  private get logger(): Logger {
    if (!this._logger) {
      this._logger = getComponentLogger("services:incremental-update-coordinator");
    }
    return this._logger;
  }

  /**
   * Generate a unique correlation ID for tracing update operations.
   *
   * Format: update-{timestamp}-{shortHash}
   * - timestamp: Unix epoch seconds (10 digits)
   * - shortHash: 5-character random hex string
   *
   * @returns Correlation ID string
   *
   * @example "update-1734367200-a3c9f"
   */
  private generateCorrelationId(): string {
    const timestamp = Math.floor(Date.now() / 1000);
    const randomHex = Math.random().toString(16).substring(2, 7);
    return `update-${timestamp}-${randomHex}`;
  }

  /**
   * Orchestrate incremental update for a repository.
   *
   * Performs the complete update workflow:
   * 1. Validates repository exists in metadata
   * 2. Fetches HEAD commit from GitHub
   * 3. Compares with last indexed commit
   * 4. Short-circuits if no changes
   * 5. Detects force push (base commit not found)
   * 6. Checks change threshold (files the pipeline would process, default limit 500)
   * 7. Updates local clone (git pull)
   * 8. Processes changes via pipeline
   * 9. Updates metadata with new commit SHA
   *
   * @param repositoryName - Name of repository to update (metadata key)
   * @param options - `branch`: branch of the remote to update to instead of the one the
   *   repository was registered with. Has no effect on a checkout the user owns.
   * @returns Result with status, statistics, and any errors
   *
   * @throws {RepositoryNotFoundError} If repository not in metadata store
   * @throws {MissingCommitShaError} If no lastIndexedCommitSha recorded
   * @throws {ForcePushDetectedError} If base commit no longer exists (force push)
   * @throws {ChangeThresholdExceededError} If the files the pipeline would process exceed the
   *   configured limit (default 500)
   * @throws {GitPullError} If local clone update fails
   * @throws {Error} For GitHub API errors, network issues, etc.
   *
   * @example
   * ```typescript
   * const result = await coordinator.updateRepository("my-api");
   * console.log(`Status: ${result.status}`);
   * console.log(`Files added: ${result.stats.filesAdded}`);
   * console.log(`Files modified: ${result.stats.filesModified}`);
   * ```
   */
  async updateRepository(
    repositoryName: string,
    options: { branch?: string } = {}
  ): Promise<CoordinatorResult> {
    const startTime = Date.now();

    // Generate correlation ID for tracing this update operation
    const correlationId = this.generateCorrelationId();

    // Create correlation-aware logger
    const logger = this.logger.child({ correlationId });

    logger.info(
      { operation: "coordinator_update_repository", repository: repositoryName },
      "Starting incremental update"
    );

    // Track whether we've set the in-progress flag (for cleanup in finally)
    let inProgressFlagSet = false;
    // The `updateStartedAt` THIS run wrote, doubling as the lock's owner token.
    // Once the lock became a lease, another run can legitimately take it over
    // mid-flight, and neither the final metadata write nor the `finally`
    // cleanup may touch a lock that is no longer ours.
    let ownedLockToken: string | undefined;
    // Keep reference to loaded repository for finally block
    let repo: RepositoryInfo | null = null;

    try {
      // Step 1: Load repository metadata
      repo = await this.repositoryService.getRepository(repositoryName);
      if (!repo) {
        throw new RepositoryNotFoundError(repositoryName);
      }

      logger.debug(
        { operation: "coordinator_load_metadata", repository: repositoryName, url: repo.url },
        "Repository metadata loaded"
      );

      // Check if repository has a commit SHA recorded
      if (!repo.lastIndexedCommitSha) {
        throw new MissingCommitShaError(repositoryName);
      }

      // Check if an update is already in progress (concurrent update prevention).
      //
      // The flag is a lease, not a permanent lock. Both this coordinator and
      // LocalFolderUpdateCoordinator clear it in a `finally`, so it can only
      // outlive its owner when the process is killed hard or hangs forever on
      // a storage call. Treating such a leftover as a live update wedges the
      // repository permanently: every later update throws, and the MCP surface
      // has no tool to reset it. Past the lease we log and take over instead.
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

      // Step 1b: Mark update as in-progress BEFORE doing any work
      // This allows detection of interrupted updates if service crashes
      const updateStartedAt = new Date().toISOString();
      await this.repositoryService.updateRepository({
        ...repo,
        updateInProgress: true,
        updateStartedAt,
      });
      inProgressFlagSet = true;
      ownedLockToken = updateStartedAt;

      logger.debug(
        { operation: "coordinator_set_in_progress", repository: repositoryName, updateStartedAt },
        "Update marked as in-progress"
      );

      // Step 2-5: Detect changes — via GitHub API for github.com repos,
      // or via local git diff for all other hosts and local paths.
      // url is non-null for git-remote and local-git sources. Phase B will
      // route local-folder repos to LocalFolderUpdateCoordinator before this
      // path runs.
      const parsedUrl = parseGitUrl(repo.url!);
      const isGitHub = parsedUrl?.isGitHub === true;

      let headCommit: CommitInfo;
      let comparison: CommitComparison;
      let clonePulled = false;

      // A pull would merge the other branch into the one the clone is on, and the
      // GitHub comparison only lists changes since the two branches split. So on a
      // change of branch, compare the commits in the clone and then switch it.
      const branch = options.branch ?? repo.branch;
      const switchBranch =
        !isLocalPath(repo.url!) &&
        (branch !== repo.branch || (await this.isOnOtherBranch(repo.localPath, branch)));

      if (isGitHub && parsedUrl && !switchBranch) {
        const { owner, repo: repoName } = parsedUrl;

        logger.debug(
          { operation: "coordinator_parse_url", owner, repo: repoName, branch: repo.branch },
          "Parsed GitHub repository info"
        );

        // Fetch HEAD commit from GitHub API
        headCommit = await this.githubClient.getHeadCommit(
          owner,
          repoName,
          repo.branch,
          correlationId
        );

        logger.info(
          {
            repository: repositoryName,
            headSha: headCommit.sha.substring(0, 7),
            message: headCommit.message,
          },
          "Fetched HEAD commit from GitHub"
        );

        // Short-circuit if no changes
        if (repo.lastIndexedCommitSha === headCommit.sha) {
          const durationMs = Date.now() - startTime;
          logger.info(
            { repository: repositoryName, durationMs },
            "No changes detected - repository is up-to-date"
          );

          const noChangesCompletenessCheck = await this.runCompletenessCheck(
            repositoryName,
            logger
          );
          // runCompletenessCheck already emits a structured warn on `incomplete`,
          // so don't log a second line here. The returned status below is what
          // callers act on.
          const isDrift = noChangesCompletenessCheck?.status === "incomplete";
          return {
            status: isDrift ? "drift_detected" : "no_changes",
            commitSha: headCommit.sha,
            commitMessage: headCommit.message,
            stats: {
              filesAdded: 0,
              filesModified: 0,
              filesDeleted: 0,
              chunksUpserted: 0,
              chunksDeleted: 0,
              durationMs: 0,
            },
            errors: [],
            durationMs,
            completenessCheck: noChangesCompletenessCheck,
          };
        }

        // Detect force push and get changed file list via GitHub API
        try {
          comparison = await this.githubClient.compareCommits(
            owner,
            repoName,
            repo.lastIndexedCommitSha,
            headCommit.sha,
            correlationId
          );

          logger.info(
            {
              repository: repositoryName,
              baseSha: comparison.baseSha.substring(0, 7),
              headSha: comparison.headSha.substring(0, 7),
              totalCommits: comparison.totalCommits,
              filesChanged: comparison.files.length,
            },
            "Compared commits via GitHub API"
          );
        } catch (error) {
          if (error instanceof GitHubNotFoundError) {
            logger.warn(
              {
                repository: repositoryName,
                lastIndexedSha: repo.lastIndexedCommitSha.substring(0, 7),
              },
              "Force push detected - base commit not found"
            );
            throw new ForcePushDetectedError(
              repositoryName,
              repo.lastIndexedCommitSha,
              headCommit.sha
            );
          }
          throw error;
        }

        if (comparison.filesTruncated) {
          // The API list is incomplete. Pull now, so the clone has both commits,
          // and read the complete list from it (Step 7 is then already done).
          await this.updateLocalClone(repo.localPath, repo.branch, repo.url!);
          clonePulled = true;
          const files = await this.listChangedFilesFromClone(
            repo.localPath,
            repo.lastIndexedCommitSha,
            headCommit.sha
          );
          logger.info(
            {
              repository: repositoryName,
              filesFromApi: comparison.files.length,
              filesChanged: files.length,
            },
            "GitHub API change list was truncated - using the local git diff"
          );
          comparison = { ...comparison, files, filesTruncated: false };
        }
      } else {
        // Non-GitHub host or local path — use local git operations for change detection
        const localResult = await this.buildLocalGitComparison(
          repo.localPath,
          branch,
          repo.lastIndexedCommitSha,
          repo.url!,
          logger,
          switchBranch
        );

        if (!localResult) {
          // No changes detected
          const durationMs = Date.now() - startTime;
          logger.info(
            { repository: repositoryName, durationMs },
            "No changes detected - repository is up-to-date"
          );
          const noChangesCompletenessCheck = await this.runCompletenessCheck(
            repositoryName,
            logger
          );
          // runCompletenessCheck already emits a structured warn on `incomplete`,
          // so don't log a second line here. The returned status below is what
          // callers act on.
          const isDrift = noChangesCompletenessCheck?.status === "incomplete";
          return {
            status: isDrift ? "drift_detected" : "no_changes",
            commitSha: repo.lastIndexedCommitSha,
            commitMessage: "up-to-date",
            stats: {
              filesAdded: 0,
              filesModified: 0,
              filesDeleted: 0,
              chunksUpserted: 0,
              chunksDeleted: 0,
              durationMs: 0,
            },
            errors: [],
            durationMs,
            completenessCheck: noChangesCompletenessCheck,
          };
        }

        headCommit = localResult.headCommit;
        comparison = localResult.comparison;

        logger.info(
          {
            repository: repositoryName,
            headSha: headCommit.sha.substring(0, 7),
            filesChanged: comparison.files.length,
          },
          "Detected changes via local git diff"
        );
      }

      // Step 6: Check change threshold. Count only files the pipeline would process,
      // so skipped files (images, lockfiles, excluded paths) cannot refuse an update.
      const processableCount = IncrementalUpdatePipeline.selectProcessableChanges(
        comparison.files,
        repo.includeExtensions,
        repo.excludePatterns
      ).length;
      if (processableCount > this.changeFileThreshold) {
        logger.warn(
          {
            repository: repositoryName,
            filesChanged: processableCount,
            totalFilesInDiff: comparison.files.length,
            threshold: this.changeFileThreshold,
          },
          "Change count exceeds threshold"
        );
        throw new ChangeThresholdExceededError(
          repositoryName,
          processableCount,
          this.changeFileThreshold
        );
      }

      // Step 7: Update local clone (git pull).
      // Skipped for local-path repos (the directory is managed by the user, not cloned)
      // and when a truncated API comparison already required the pull.
      if (clonePulled) {
        logger.debug({ repository: repositoryName }, "Local clone already updated");
      } else if (switchBranch) {
        await this.switchLocalClone(repo.localPath, branch, headCommit.sha);
        logger.info({ repository: repositoryName, branch }, "Switched local clone to branch");
      } else if (!isLocalPath(repo.url!)) {
        await this.updateLocalClone(repo.localPath, repo.branch, repo.url!);
        logger.info(
          { repository: repositoryName, localPath: repo.localPath },
          "Updated local clone"
        );
      } else {
        logger.debug({ repository: repositoryName }, "Skipping git pull — local path repository");
      }

      // Step 8: Process changes via pipeline
      const pipelineResult = await this.updatePipeline.processChanges(comparison.files, {
        repository: repo.name,
        localPath: repo.localPath,
        collectionName: repo.collectionName,
        includeExtensions: repo.includeExtensions,
        excludePatterns: repo.excludePatterns,
        correlationId,
        // Per-repository provider fallback for legacy collections without
        // embedding metadata (#591)
        repoEmbedding: {
          provider: repo.embeddingProvider,
          model: repo.embeddingModel,
          dimensions: repo.embeddingDimensions,
        },
      });

      logger.info(
        {
          repository: repositoryName,
          filesAdded: pipelineResult.stats.filesAdded,
          filesModified: pipelineResult.stats.filesModified,
          filesDeleted: pipelineResult.stats.filesDeleted,
          chunksUpserted: pipelineResult.stats.chunksUpserted,
          chunksDeleted: pipelineResult.stats.chunksDeleted,
          errorCount: pipelineResult.errors.length,
        },
        "Pipeline processing completed"
      );

      // Step 9: Update repository metadata with new commit SHA
      // Determine history entry status based on error count
      const totalFilesProcessed =
        pipelineResult.stats.filesAdded +
        pipelineResult.stats.filesModified +
        pipelineResult.stats.filesDeleted;

      // Guard: If eligible files existed in diff but 0 were processed and 0 errors,
      // this indicates a filtering misconfiguration. Don't advance SHA.
      const allEligibleFiltered =
        pipelineResult.filterStats.eligibleChanges > 0 &&
        totalFilesProcessed === 0 &&
        pipelineResult.errors.length === 0;

      // Guard (issue #589): Content-producing changes existed but nothing was
      // stored and errors occurred — e.g., the embed/store step failed after
      // the per-file chunk deletes already ran. Advancing the SHA would make
      // the loss permanent because the next update would see "no changes".
      // Keep the SHA at the previous commit so the next run retries the diff.
      const zeroUpsertFailure =
        pipelineResult.stats.filesAdded + pipelineResult.stats.filesModified > 0 &&
        pipelineResult.stats.chunksUpserted === 0 &&
        pipelineResult.errors.length > 0;

      // SHA must not advance under either guard condition
      const blockShaAdvancement = allEligibleFiltered || zeroUpsertFailure;

      if (zeroUpsertFailure) {
        logger.warn(
          {
            operation: "coordinator_sha_guard",
            repository: repositoryName,
            filesAdded: pipelineResult.stats.filesAdded,
            filesModified: pipelineResult.stats.filesModified,
            chunksUpserted: pipelineResult.stats.chunksUpserted,
            chunksDeleted: pipelineResult.stats.chunksDeleted,
            errorCount: pipelineResult.errors.length,
          },
          "SHA advancement blocked: changed files produced no stored chunks and errors occurred " +
            "(embed/store likely failed). Index remains at previous commit so the next " +
            "incremental update retries these files."
        );
      }

      // Status taxonomy (issue #589, review H1):
      //
      // Both SHA-blocking guards (`allEligibleFiltered` and `zeroUpsertFailure`)
      // MUST classify as "incomplete", NOT "failed". A "failed" historyStatus
      // sets the repo `status` to "error" (see below), which excludes the repo
      // from update-all-command.ts and graph-populate-all-command.ts (both filter
      // on `status === "ready"`). For a zero-upsert failure the SHA is held, so an
      // "error" status would drop the repo from every future bulk update —
      // reintroducing the silent-permanent-loss failure mode this PR fixes. By
      // routing both guards to "incomplete" the repo stays "ready" (searchable)
      // and is retried on the next update. The zeroUpsertFailure-specific warn
      // log is emitted separately above; the allEligibleFiltered branch keeps its
      // own warn log here.
      let historyStatus: "success" | "partial" | "failed" | "incomplete";
      if (allEligibleFiltered || zeroUpsertFailure) {
        historyStatus = "incomplete";
        if (allEligibleFiltered) {
          logger.warn(
            {
              operation: "coordinator_sha_guard",
              repository: repositoryName,
              eligibleChanges: pipelineResult.filterStats.eligibleChanges,
              totalChanges: pipelineResult.filterStats.totalChanges,
              filteredChanges: pipelineResult.filterStats.filteredChanges,
            },
            "SHA advancement blocked: eligible files existed but none were processed. " +
              "This likely indicates a filtering misconfiguration. " +
              "Index remains at previous commit to prevent data loss."
          );
        }
      } else if (pipelineResult.errors.length === 0) {
        historyStatus = "success";
      } else if (totalFilesProcessed === 0) {
        // Errors occurred but no files were tracked as changed - treat as failed
        historyStatus = "failed";
      } else if (pipelineResult.errors.length >= totalFilesProcessed) {
        historyStatus = "failed";
      } else {
        historyStatus = "partial";
      }

      // Create history entry
      const historyEntry: UpdateHistoryEntry = {
        timestamp: new Date().toISOString(),
        // Validated above - throws MissingCommitShaError if undefined
        previousCommit: repo.lastIndexedCommitSha,
        // If a guard triggered, don't record HEAD as newCommit (SHA not advanced)
        newCommit: blockShaAdvancement ? repo.lastIndexedCommitSha : headCommit.sha,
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
        // Include graph stats if graph service was configured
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

      // Add to history with rotation. A retry of the same held-back commit replaces the
      // entry of the previous attempt (newest first), so that repeated retries do not
      // push real updates out of the history.
      const previousEntry = repo.updateHistory?.[0];
      const isRepeatedRetry =
        previousEntry?.status === "incomplete" &&
        previousEntry.previousCommit === repo.lastIndexedCommitSha;
      const updatedHistory = addHistoryEntry(
        blockShaAdvancement && isRepeatedRetry ? repo.updateHistory?.slice(1) : repo.updateHistory,
        historyEntry,
        this.updateHistoryLimit
      );

      const updatedMetadata: RepositoryInfo = {
        ...repo,
        updateHistory: updatedHistory,
        // Only advance SHA when files were actually processed AND their chunks
        // were stored (or no eligible files existed)
        lastIndexedCommitSha: blockShaAdvancement ? repo.lastIndexedCommitSha : headCommit.sha,
        // Reported as "last indexed", so it advances only when the index did.
        // The time of an unsuccessful attempt is kept in updateHistory.
        lastIncrementalUpdateAt:
          blockShaAdvancement || historyStatus === "failed"
            ? repo.lastIncrementalUpdateAt
            : new Date().toISOString(),
        incrementalUpdateCount: (repo.incrementalUpdateCount || 0) + 1,
        // Update file and chunk counts based on pipeline results. With the SHA held
        // back the next run repeats the whole diff, so its files are counted then.
        // Never below zero: the store rejects negative counts, and the update could
        // then not be completed on any later run either.
        fileCount: blockShaAdvancement
          ? repo.fileCount
          : Math.max(
              0,
              repo.fileCount + pipelineResult.stats.filesAdded - pipelineResult.stats.filesDeleted
            ),
        chunkCount: Math.max(
          0,
          repo.chunkCount + pipelineResult.stats.chunksUpserted - pipelineResult.stats.chunksDeleted
        ),
        // Only set "error" when ALL files failed (historyStatus === "failed")
        // Partial success is still usable for search
        status: historyStatus === "failed" ? "error" : "ready",
        errorMessage:
          historyStatus === "failed"
            ? `Incremental update completed with ${pipelineResult.errors.length} error(s)`
            : allEligibleFiltered
              ? `Incremental update incomplete: ${pipelineResult.filterStats.eligibleChanges} eligible file(s) were filtered out`
              : zeroUpsertFailure
                ? `Incremental update incomplete: no chunks were stored for ` +
                  `${pipelineResult.stats.filesAdded + pipelineResult.stats.filesModified} changed file(s); ` +
                  `SHA not advanced, next update will retry`
                : undefined,
        // Clear the in-progress flag (update completed successfully or with partial errors)
        updateInProgress: false,
        updateStartedAt: undefined,
      };

      // Another run may have reclaimed the lease while we were working, or the
      // repository may have been removed. Our `updatedMetadata` is spread from a
      // snapshot taken at OUR start time, so committing it would overwrite everything
      // the current owner has written, or register the removed repository again.
      const lockHolder = await this.repositoryService.getRepository(repositoryName);
      if (lockHolder?.updateStartedAt !== ownedLockToken) {
        inProgressFlagSet = false; // Not ours to clear.
        logger.error(
          {
            repository: repositoryName,
            ownedLockToken,
            currentLock: lockHolder?.updateStartedAt,
          },
          lockHolder
            ? "Update lease was reclaimed by a concurrent run; abandoning metadata write to avoid " +
                "overwriting the current owner. The index changes made by this run remain in place " +
                "and the next update will reconcile them."
            : "Repository was removed during its update; not registering it again"
        );
      } else {
        await this.repositoryService.updateRepository({
          ...updatedMetadata,
          // The user can change this one while an update runs
          autoUpdateBranch: lockHolder?.autoUpdateBranch,
        });
        inProgressFlagSet = false; // Flag cleared in metadata

        logger.info(
          {
            repository: repositoryName,
            newCommitSha: updatedMetadata.lastIndexedCommitSha?.substring(0, 7),
          },
          "Repository metadata updated"
        );
      }

      // Step 10: Run completeness check after update (skip on failed pipeline)
      const shouldRunCompleteness = pipelineResult.errors.length === 0;
      const updatedCompletenessCheck = shouldRunCompleteness
        ? await this.runCompletenessCheck(repositoryName, logger)
        : undefined;

      // Step 11: Return result
      const durationMs = Date.now() - startTime;

      let resultStatus: CoordinatorResult["status"];
      if (historyStatus === "failed") {
        resultStatus = "failed";
      } else if (blockShaAdvancement) {
        // Covers allEligibleFiltered and zeroUpsertFailure (issue #589):
        // the index was not brought up to the head commit, so the caller
        // should know the update must be retried.
        resultStatus = "incomplete";
      } else {
        resultStatus = "updated"; // includes partial success
      }

      logger.info(
        {
          metric: "incremental_update_duration_ms",
          value: durationMs,
          repository: repositoryName,
          status: resultStatus,
        },
        "Incremental update completed"
      );

      return {
        status: resultStatus,
        commitSha: headCommit.sha,
        commitMessage: headCommit.message,
        stats: pipelineResult.stats,
        errors: pipelineResult.errors,
        durationMs,
        completenessCheck: updatedCompletenessCheck,
      };
    } catch (error) {
      // Log error and re-throw (let caller handle specific error types)
      const durationMs = Date.now() - startTime;
      logger.error(
        {
          error: error instanceof Error ? error.message : String(error),
          repository: repositoryName,
          durationMs,
        },
        "Incremental update failed"
      );

      // Re-throw known coordinator errors and other errors
      throw error;
    } finally {
      // Always clear the in-progress flag if we set it, even on error
      // This prevents false "interrupted update" detection for handled errors
      if (inProgressFlagSet && repo) {
        try {
          // Re-fetch current metadata to avoid overwriting any changes made during processing.
          // This is necessary because the main try block may have already updated metadata
          // (e.g., for successful updates), and we don't want to revert those changes.
          // Only release a lock that is still ours: past the lease another run
          // can have taken it over, and clearing that one would let a third run
          // start while the current owner is still writing.
          const currentRepo = await this.repositoryService.getRepository(repositoryName);
          if (
            currentRepo &&
            currentRepo.updateInProgress &&
            currentRepo.updateStartedAt === ownedLockToken
          ) {
            await this.repositoryService.updateRepository({
              ...currentRepo,
              updateInProgress: false,
              updateStartedAt: undefined,
            });
            logger.debug({ repository: repositoryName }, "Cleared in-progress flag after error");
          }
        } catch (cleanupError) {
          // Log but don't throw - the original error is more important
          logger.warn(
            {
              repository: repositoryName,
              error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
            },
            "Failed to clear in-progress flag during error cleanup. Manual verification recommended."
          );
        }
      }
    }
  }

  /**
   * Run post-update completeness check if checker is configured.
   *
   * Non-blocking: errors are logged as warnings and the method returns undefined
   * rather than propagating errors to the caller.
   *
   * @param repositoryName - Name of the repository to check
   * @param logger - Correlation-aware logger for the current operation
   * @returns Completeness check result, or undefined if checker is not configured or check fails
   */
  private async runCompletenessCheck(
    repositoryName: string,
    logger: Logger
  ): Promise<CompletenessCheckResult | undefined> {
    if (!this.completenessChecker) {
      return undefined;
    }

    try {
      // Re-fetch repo metadata to get the most recent fileCount
      const repo = await this.repositoryService.getRepository(repositoryName);
      if (!repo) {
        logger.warn(
          { repository: repositoryName },
          "Cannot run completeness check - repository not found after update"
        );
        return undefined;
      }

      const result = await this.completenessChecker.checkCompleteness(repo);

      if (result.status === "incomplete") {
        logger.warn(
          {
            repository: repositoryName,
            indexedFileCount: result.indexedFileCount,
            eligibleFileCount: result.eligibleFileCount,
            missingFileCount: result.missingFileCount,
            divergencePercent: result.divergencePercent,
          },
          "Index completeness check detected incomplete index"
        );
      }

      return result;
    } catch (error) {
      logger.warn(
        {
          repository: repositoryName,
          error: error instanceof Error ? error.message : String(error),
        },
        "Completeness check failed (non-blocking)"
      );
      return undefined;
    }
  }

  /**
   * Build a CommitComparison using local git operations instead of the GitHub API.
   *
   * Used for non-GitHub hosts and local-path repositories. For remote repos the
   * clone is fetched first so the local state reflects the remote HEAD.
   *
   * @returns `null` when there are no new changes, otherwise the head commit and comparison.
   * @throws {GitPullError} If the complete list of changes cannot be determined
   */
  private async buildLocalGitComparison(
    localPath: string,
    branch: string,
    lastIndexedCommitSha: string,
    repoUrl: string,
    logger: Logger,
    switchBranch: boolean
  ): Promise<{
    headCommit: CommitInfo;
    comparison: CommitComparison;
  } | null> {
    const git = this.createGit(localPath);

    // For remote (non-local-path) repos, fetch to get latest remote state
    if (!isLocalPath(repoUrl)) {
      try {
        await this.refreshOriginUrl(git, repoUrl);
        // Fetch with depth 100: covers most incremental update windows.
        // When the base commit falls outside this depth (e.g., very infrequent updates),
        // the diff may fail, and the update is then refused.
        // A shallow clone only maps the branch it was created with, so any other
        // branch needs its origin/<branch> named here.
        const ref = switchBranch ? `+refs/heads/${branch}:refs/remotes/origin/${branch}` : branch;
        await git.fetch(["origin", ref, "--depth", "100"]);
        logger.debug({ localPath, branch }, "Fetched latest from remote for change detection");
      } catch (err) {
        logger.warn(
          { localPath, branch, err },
          "git fetch failed; comparing against current local HEAD"
        );
      }
    }

    // For remote repos, read the fetched remote branch tip; for local paths read HEAD
    const headRef = isLocalPath(repoUrl) ? "HEAD" : `origin/${branch}`;
    const headSha = (await git.revparse([headRef])).trim();

    if (headSha === lastIndexedCommitSha) {
      return null; // No changes
    }

    // Get commit metadata for the new HEAD
    const logResult = await git.log([headSha, "-1"]);
    const latestLog = logResult.latest;
    const headCommit: CommitInfo = {
      sha: headSha,
      message: latestLog?.message ?? "",
      author: latestLog?.author_name ?? "",
      date: latestLog?.date ?? new Date().toISOString(),
    };

    // Get changed files between last indexed commit and new HEAD
    const files = await this.listChangedFilesFromClone(
      localPath,
      lastIndexedCommitSha,
      headSha,
      !isLocalPath(repoUrl)
    );

    // Count commits between base and head (best-effort)
    let totalCommits = 1;
    try {
      const logBetween = await git.log({ from: lastIndexedCommitSha, to: headSha });
      totalCommits = logBetween.total;
    } catch {
      // ignore
    }

    const comparison: CommitComparison = {
      baseSha: lastIndexedCommitSha,
      headSha,
      totalCommits,
      files,
    };

    return { headCommit, comparison };
  }

  /**
   * List every file that differs between two commits, using the local clone.
   *
   * There is no fallback: an incomplete list would advance the indexed commit
   * past changes that were never processed, so any failure refuses the update.
   *
   * @param detectRenames - False for a checkout the user owns: rename detection reads
   *   file contents, which git downloads into a partial clone when they are missing.
   *   A rename is then listed as a deletion plus an addition.
   * @throws {GitPullError} If the clone cannot produce the diff
   */
  private async listChangedFilesFromClone(
    localPath: string,
    baseSha: string,
    headSha: string,
    detectRenames = true
  ): Promise<FileChange[]> {
    try {
      // quotePath=false keeps non-ASCII paths readable instead of quoted and escaped
      const diffOutput = await this.createGit(localPath).raw([
        "-c",
        "core.quotePath=false",
        "diff",
        "--name-status",
        detectRenames ? "--find-renames" : "--no-renames",
        baseSha,
        headSha,
      ]);
      return this.parseNameStatus(diffOutput);
    } catch (error) {
      const message = error instanceof Error ? error.message.trim() : String(error);
      throw new GitPullError(
        localPath,
        `could not list all files changed since the last indexed commit (${message}). ` +
          `Retry, or run a full re-index with 'pk-mcp update <repo> --force'`
      );
    }
  }

  /** Parse `git diff --name-status` output into file changes. */
  private parseNameStatus(diffOutput: string): FileChange[] {
    const files: FileChange[] = [];
    for (const line of diffOutput.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      const parts = trimmed.split(/\t+/);
      const statusCode = parts[0]?.charAt(0);

      if (!statusCode || !parts[1]) continue;

      const status =
        statusCode === "A"
          ? "added"
          : statusCode === "D"
            ? "deleted"
            : statusCode === "R"
              ? "renamed"
              : "modified";

      if (status === "renamed" && parts[2]) {
        files.push({ path: parts[2], status, previousPath: parts[1] });
      } else {
        files.push({ path: parts[1], status: status as "added" | "modified" | "deleted" });
      }
    }
    return files;
  }

  /**
   * Whether a clone was left on another branch by an update with a `branch` option.
   *
   * An unreadable clone counts as no, so that the update itself reports the problem.
   */
  private async isOnOtherBranch(localPath: string, branch: string): Promise<boolean> {
    try {
      const head = await this.createGit(localPath).raw(["symbolic-ref", "--quiet", "HEAD"]);
      const current = head.trim();
      return current.startsWith("refs/heads/") && current !== `refs/heads/${branch}`;
    } catch {
      return false;
    }
  }

  /**
   * Put a clone owned by this tool on `branch` at `sha`, whatever it was on before.
   *
   * @throws {GitPullError} If git cannot check out the commit
   */
  private async switchLocalClone(localPath: string, branch: string, sha: string): Promise<void> {
    try {
      await this.createGit(localPath).raw(["checkout", "--force", "-B", branch, sha]);
    } catch (error) {
      throw new GitPullError(localPath, error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Point `origin` of a clone at the current token.
   *
   * Must run before every fetch or pull: the clone stores the token it was created
   * with, which may have expired. The remote is only rewritten when a credential
   * applies, so public and SSH repositories keep their URL.
   *
   * @returns False when no credential applies to the URL
   */
  private async refreshOriginUrl(git: SimpleGit, url: string): Promise<boolean> {
    const authenticatedUrl = buildAuthenticatedGitUrl(url, {
      githubPat: this.githubPat,
      gitPat: this.gitPat,
    });
    if (authenticatedUrl === url) return false;
    await git.remote(["set-url", "origin", authenticatedUrl]);
    return true;
  }

  /**
   * Update local repository clone via git pull.
   *
   * Performs `git pull origin <branch>` on the local clone to sync with
   * remote repository before processing changes.
   *
   * Uses custom git pull implementation if provided (for testing),
   * otherwise uses simple-git.
   *
   * Before pulling, the `origin` remote URL is refreshed with a freshly
   * authenticated URL built from the resolved PAT. This prevents stale,
   * expired credentials embedded in the clone's `origin` URL (from clone time)
   * from causing "Authentication failed" after PAT rotation. Mirrors
   * `RepositoryCloner.fetchLatest`.
   *
   * @param localPath - Absolute path to local repository clone
   * @param branch - Branch name to pull
   * @param url - Canonical repository URL (used to rebuild the authenticated remote)
   * @throws {GitPullError} If git pull fails (conflicts, network issues, etc.)
   */
  private async updateLocalClone(localPath: string, branch: string, url: string): Promise<void> {
    this.logger.debug({ localPath, branch }, "Updating local clone via git pull");

    try {
      // Use custom git pull implementation if provided (for testing)
      if (this.customGitPull) {
        await this.customGitPull(localPath, branch);
        this.logger.debug({ localPath, branch }, "Git pull completed (custom implementation)");
        return;
      }

      // Otherwise use simple-git
      const git = this.createGit(localPath);

      if (await this.refreshOriginUrl(git, url)) {
        this.logger.debug({ localPath, branch }, "Refreshed authenticated origin URL");
      } else if (this.githubPat || this.gitPat) {
        // A token is configured but no credential was injected — the URL is an
        // SSH remote or could not be parsed. Log sanitized so a subsequent
        // stale-credential pull failure is diagnosable.
        this.logger.debug(
          { localPath, branch, url: sanitizeGitUrl(url) },
          "Origin URL not rewritten despite configured token (SSH or unparseable URL)"
        );
      }

      // Perform git pull origin <branch>
      const result = await git.pull("origin", branch);

      this.logger.debug(
        {
          localPath,
          branch,
          files: result.files,
          insertions: result.insertions,
          deletions: result.deletions,
          summary: result.summary,
        },
        "Git pull completed"
      );
    } catch (error) {
      // Extract error message
      const errorMessage = error instanceof Error ? error.message : String(error);

      this.logger.error({ localPath, branch, error: errorMessage }, "Git pull failed");

      throw new GitPullError(localPath, errorMessage);
    }
  }
}
