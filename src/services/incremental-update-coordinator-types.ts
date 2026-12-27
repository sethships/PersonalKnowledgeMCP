/**
 * Type definitions for incremental update coordinator.
 *
 * @module services/incremental-update-coordinator-types
 */

import type { UpdateStats, FileProcessingError } from "./incremental-update-types.js";
import type { CompletenessCheckResult } from "./index-completeness-types.js";

/**
 * Configuration options for the incremental update coordinator.
 *
 * Allows customization of coordinator behavior without modifying the service.
 *
 * @example
 * ```typescript
 * const config: CoordinatorConfig = {
 *   changeFileThreshold: 1000 // Accept up to 1000 changed files instead of 500
 * };
 * ```
 */
export interface CoordinatorConfig {
  /**
   * Maximum number of changed files an incremental update accepts.
   *
   * Counts only files the pipeline would process (indexable and not excluded,
   * deletions included). Above this limit the update is refused with
   * `ChangeThresholdExceededError`. The CLI and the MCP
   * server set it from CHANGE_FILE_THRESHOLD.
   *
   * @default 500
   */
  changeFileThreshold?: number;

  /**
   * Maximum number of update history entries to retain per repository.
   *
   * When the number of history entries exceeds this limit, the oldest
   * entries are automatically rotated out (FIFO).
   *
   * @default 20
   */
  updateHistoryLimit?: number;

  /**
   * GitHub Personal Access Token used to refresh the authenticated `origin`
   * URL before pulling an existing clone.
   *
   * Without this, `git pull` reuses whatever credential was embedded in the
   * clone's `origin` URL at clone time, which fails once that token expires.
   * Providing the freshly resolved PAT here lets the coordinator self-heal
   * after PAT rotation.
   */
  githubPat?: string;

  /**
   * Generic git token for non-github.com hosts (GitLab, Gitea, etc.), used the
   * same way as {@link githubPat} when refreshing the `origin` URL.
   */
  gitPat?: string;

  /**
   * Milliseconds without any output after which a git process is killed.
   *
   * Git has no limit of its own, so a remote that stops answering would hold
   * `updateInProgress` and block a long-running caller forever.
   *
   * @default 600000 (10 minutes)
   */
  gitBlockTimeoutMs?: number;
}

/**
 * Result status for an incremental update operation.
 *
 * Indicates the outcome of the update attempt:
 * - `no_changes`: HEAD commit matches last indexed commit and the index is healthy; no action taken
 * - `updated`: Incremental update completed successfully (includes partial success)
 * - `failed`: Update failed with errors (all files failed)
 * - `incomplete`: Eligible files existed but all were filtered out; SHA not advanced
 * - `drift_detected`: HEAD commit matches last indexed commit but the completeness check
 *   reports the index is incomplete (chunks missing relative to files on disk). The tracked
 *   SHA has drifted ahead of what is actually indexed; a forced re-index is required to recover.
 */
export type CoordinatorStatus =
  | "no_changes"
  | "updated"
  | "failed"
  | "incomplete"
  | "drift_detected";

/**
 * Complete result of an incremental update operation.
 *
 * Provides status, statistics, commit information, and any errors encountered.
 *
 * @example
 * ```typescript
 * const result: CoordinatorResult = {
 *   status: "updated",
 *   commitSha: "abc123def456...",
 *   commitMessage: "feat: add new feature",
 *   stats: {
 *     filesAdded: 3,
 *     filesModified: 5,
 *     filesDeleted: 1,
 *     chunksUpserted: 47,
 *     chunksDeleted: 12,
 *     durationMs: 2340
 *   },
 *   errors: [],
 *   durationMs: 5230
 * };
 * ```
 */
export interface CoordinatorResult {
  /**
   * Overall status of the update operation.
   *
   * Indicates whether changes were found and processed.
   */
  status: CoordinatorStatus;

  /**
   * Commit SHA that was indexed.
   *
   * The HEAD commit SHA from GitHub. Present for both "no_changes" and "updated" statuses.
   * May be undefined only if the operation fails before fetching the HEAD commit.
   */
  commitSha?: string;

  /**
   * First line of the commit message.
   *
   * Provides context about what changed in this commit.
   * Undefined if status is "no_changes" or "failed".
   */
  commitMessage?: string;

  /**
   * Statistics about files and chunks processed.
   *
   * Tracks counts of operations performed during the update.
   */
  stats: UpdateStats;

  /**
   * Errors encountered during processing.
   *
   * Empty array indicates all files processed successfully.
   * Non-empty array indicates partial success or complete failure.
   *
   * Even when errors exist, the update may have partially succeeded
   * and metadata will be updated with the new commit SHA.
   */
  errors: FileProcessingError[];

  /**
   * Total duration of the coordinator operation in milliseconds.
   *
   * Includes all steps: metadata lookup, GitHub API calls,
   * git pull, pipeline processing, and metadata update.
   */
  durationMs: number;

  /**
   * Optional result of post-update index completeness check.
   *
   * Present only when an `IndexCompletenessChecker` is configured on the coordinator.
   * Compares stored file count against actual eligible files on disk.
   */
  completenessCheck?: CompletenessCheckResult;
}

/**
 * Parsed GitHub repository information from URL.
 *
 * Used internally to extract owner and repo name from GitHub URLs.
 *
 * @example
 * ```typescript
 * const parsed: GitHubRepoInfo = {
 *   owner: "sethb75",
 *   repo: "PersonalKnowledgeMCP"
 * };
 * ```
 */
export interface GitHubRepoInfo {
  /**
   * Repository owner (user or organization).
   *
   * @example "sethb75", "facebook", "microsoft"
   */
  owner: string;

  /**
   * Repository name (without .git suffix).
   *
   * @example "PersonalKnowledgeMCP", "react", "typescript"
   */
  repo: string;
}
