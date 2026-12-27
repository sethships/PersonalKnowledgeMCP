/**
 * Automatic index updates on a fixed period (issue #607).
 *
 * A thin scheduler around the normal incremental update. Once per period, for
 * each repository, it compares the indexed commit with the current one (the tip
 * of the tracked remote branch, or HEAD of a local checkout) and calls the
 * injected update function only when they differ. It contains no update logic of
 * its own and never uses force, repair or reset paths.
 *
 * @module services/auto-update-service
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import simpleGit, { type SimpleGit } from "simple-git";
import { getComponentLogger } from "../logging/index.js";
import type { RepositoryInfo, RepositoryMetadataService } from "../repositories/types.js";
import { buildAuthenticatedGitUrl, type GitAuthUrlOptions } from "../utils/git-auth-url.js";
import { isLocalPath } from "../utils/path-utils.js";
import { ConcurrentUpdateError } from "./incremental-update-coordinator-errors.js";
import type { CoordinatorResult } from "./incremental-update-coordinator-types.js";

/** Environment variable holding the check period in minutes. */
export const AUTO_UPDATE_INTERVAL_ENV = "AUTO_UPDATE_INTERVAL_MINUTES";

/** Longest period a timer can hold: setTimeout fires at once above 2^31-1 ms. */
const MAX_INTERVAL_MINUTES = 35791;

/** A git call that prints nothing for this long is killed, so a dead remote cannot stall the loop. */
const GIT_TIMEOUT_MS = 60_000;

const STATUS_FILE = "auto-update-status.json";
const LOCK_FILE = "auto-update.lock";

/**
 * Outcome of the last check of one repository.
 *
 * - `updated`: new commits were found and indexed
 * - `current`: nothing new
 * - `skipped`: not checked, see `detail`
 * - `failed`: the check or the update failed, see `detail`
 */
export type AutoUpdateOutcome = "updated" | "current" | "skipped" | "failed";

/** Result of the last check of one repository. */
export interface AutoUpdateRepositoryStatus {
  outcome: AutoUpdateOutcome;
  /** ISO 8601 time of the check. */
  checkedAt: string;
  /** Reason or extra information, credentials removed. */
  detail?: string;
  /** Branch the automatic updates of this repository follow, if known. */
  branch?: string;
}

/** Status record written to the data directory after every check. */
export interface AutoUpdateStatus {
  intervalMinutes: number;
  /** ISO 8601 time the last check finished. */
  lastCheckAt: string;
  repositories: Record<string, AutoUpdateRepositoryStatus>;
  /** Most recent failure. Kept after later successes; `at` tells how old it is. */
  lastError?: { at: string; repository?: string; message: string };
}

/** Dependencies of {@link AutoUpdateService}. */
export interface AutoUpdateServiceOptions {
  repositoryService: Pick<RepositoryMetadataService, "listRepositories" | "getRepository">;
  /**
   * Runs the normal incremental update for one repository. `branch` is the branch
   * chosen for automatic updates, undefined without a choice.
   */
  update: (repositoryName: string, branch?: string) => Promise<CoordinatorResult>;
  dataPath: string;
  intervalMinutes: number;
  credentials?: GitAuthUrlOptions;
  /** Called with the new status after every check. */
  onCheck?: (status: AutoUpdateStatus) => void;
  /** Clock, injectable for tests. */
  now?: () => number;
  /** Timer, injectable for tests. Rejects or resolves when the signal aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
}

type CheckResult = Omit<AutoUpdateRepositoryStatus, "checkedAt">;

/**
 * Parse the check period.
 *
 * @param raw - Value of `AUTO_UPDATE_INTERVAL_MINUTES`
 * @returns Period in minutes; 0 means disabled (also when unset or empty)
 * @throws {Error} If the value is not a whole number in the supported range
 */
export function parseAutoUpdateInterval(raw: string | undefined): number {
  const value = raw?.trim() ?? "";
  if (value === "") return 0;
  const minutes = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!(minutes <= MAX_INTERVAL_MINUTES)) {
    throw new Error(
      `Invalid value for ${AUTO_UPDATE_INTERVAL_ENV}: expected a whole number of minutes ` +
        `from 0 (disabled) to ${MAX_INTERVAL_MINUTES}, got '${value}'`
    );
  }
  return minutes;
}

/**
 * Take the single-checker lock of a data directory.
 *
 * The lock is an exclusive SQLite transaction on an empty file. The operating
 * system drops it when the process ends for any reason, so a crash or a reboot
 * leaves no stale lock and no process id has to be guessed at.
 *
 * ponytail: relies on OS file locks, which do not reach across a VM boundary or
 * every network share. If the checker ever runs on two hosts against one shared
 * directory, it needs a lease in a shared store instead.
 *
 * @param dataPath - Data directory to lock
 * @returns Function that releases the lock
 * @throws {Error} If another checker holds the lock
 */
export function acquireAutoUpdateLock(dataPath: string): () => void {
  mkdirSync(dataPath, { recursive: true });
  const db = new Database(join(dataPath, LOCK_FILE), { create: true });
  try {
    db.run("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY") {
      throw new Error(
        `Another automatic update process is already running for data directory '${dataPath}'`
      );
    }
    throw error;
  }
  return () => db.close();
}

/**
 * Read the status record.
 *
 * @param dataPath - Data directory
 * @returns The record, or null if no check has completed yet or the file is unreadable
 */
export async function readAutoUpdateStatus(dataPath: string): Promise<AutoUpdateStatus | null> {
  try {
    return (await Bun.file(join(dataPath, STATUS_FILE)).json()) as AutoUpdateStatus;
  } catch {
    return null;
  }
}

/** Error text without credentials: git and HTTP errors can quote an authenticated URL. */
function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.trim().replace(/:\/\/[^@/\s]+@/g, "://");
}

/** Git client that never prompts, never opens a login window and never hangs. */
function backgroundGit(path?: string, env: Record<string, string> = {}): SimpleGit {
  return simpleGit({
    ...(path !== undefined && { baseDir: path }),
    timeout: { block: GIT_TIMEOUT_MS },
  }).env({
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    ...env,
  });
}

/**
 * Environment that gives one git call the credential for `url`.
 *
 * Process arguments are typically readable by other users of the host, the
 * environment is not, so the token does not go into the URL.
 *
 * @param url - Repository URL without credentials
 * @param credentials - Configured tokens
 * @param gitVersion - Installed git version
 * @returns Variables to add, empty when no token applies to the URL
 * @throws {Error} If a token applies and git is too old to read these variables. Older
 *   versions ignore them, which would look like a rejected token.
 */
export function credentialEnv(
  url: string,
  credentials: GitAuthUrlOptions,
  gitVersion: { major: number; minor: number }
): Record<string, string> {
  const authenticated = buildAuthenticatedGitUrl(url, credentials);
  if (authenticated === url) return {};
  const { major, minor } = gitVersion;
  if (major < 2 || (major === 2 && minor < 31)) {
    throw new Error(
      `Checking a repository with a token needs git 2.31 or later, found ${major}.${minor}`
    );
  }
  const { username, password } = new URL(authenticated);
  const pair = `${decodeURIComponent(username)}:${decodeURIComponent(password)}`;
  // Append to settings the user already passes this way
  const index = Number(process.env["GIT_CONFIG_COUNT"] ?? 0);
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: `http.${url}.extraHeader`,
    [`GIT_CONFIG_VALUE_${index}`]: `Authorization: Basic ${Buffer.from(pair).toString("base64")}`,
  };
}

/** "2 file error(s), first: path: message", or nothing without errors. */
function describeErrors(
  kind: string,
  errors: readonly { path: string; error: string }[]
): string[] {
  const first = errors[0];
  if (!first) return [];
  return [`${errors.length} ${kind} error(s), first: ${first.path}: ${errorText(first.error)}`];
}

/** Tip of a branch on a remote (URL or remote name). One `git ls-remote`, nothing is fetched. */
async function remoteTip(git: SimpleGit, remote: string, branch: string): Promise<string> {
  const ref = `refs/heads/${branch}`;
  const output = await git.listRemote([remote, ref]);
  const line = output.split("\n").find((l) => l.trim().endsWith(`\t${ref}`));
  const sha = line?.split("\t")[0]?.trim();
  if (!sha) {
    throw new Error(`Branch '${branch}' was not found on the remote`);
  }
  return sha;
}

/** Branch a symbolic ref points at, or undefined if the ref is missing or not symbolic. */
async function symbolicBranch(
  git: SimpleGit,
  ref: string,
  prefix: string
): Promise<string | undefined> {
  // --quiet: a detached HEAD or a missing ref is an answer here, not an error
  const target = (await git.raw(["symbolic-ref", "--quiet", ref])).trim();
  return target.startsWith(prefix) ? target.slice(prefix.length) : undefined;
}

/** Checks every repository once per period and updates those that moved. */
export class AutoUpdateService {
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<unknown>;
  private readonly logger: Logger = getComponentLogger("services:auto-update");

  constructor(private readonly options: AutoUpdateServiceOptions) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  }

  /**
   * Check immediately and then once per period until the signal aborts.
   *
   * An abort during a check lets the repository being updated finish, so its
   * `updateInProgress` flag is not left behind. A check that outlasts the period
   * is followed by the next one directly; checks do not overlap.
   *
   * @param signal - Stops the loop
   */
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const startedAt = this.now();
      await this.checkAll(signal);
      const remaining = startedAt + this.options.intervalMinutes * 60_000 - this.now();
      try {
        await this.sleep(Math.max(0, remaining), signal);
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    }
  }

  /**
   * Check every repository once, one after another, and write the status record.
   *
   * Does not throw: failures are recorded and the remaining repositories still run.
   *
   * @param signal - When aborted, repositories not yet reached keep their previous status
   * @returns The new status
   */
  async checkAll(signal?: AbortSignal): Promise<AutoUpdateStatus> {
    const previous = await readAutoUpdateStatus(this.options.dataPath);
    let repositories = previous?.repositories ?? {};
    let lastError = previous?.lastError;

    try {
      const names = (await this.options.repositoryService.listRepositories()).map((r) => r.name);
      // Starting from the registered names drops the status of removed repositories
      repositories = Object.fromEntries(
        Object.entries(repositories).filter(([name]) => names.includes(name))
      );
      for (const name of names) {
        if (signal?.aborted) break;
        const result = await this.checkRepository(name);
        const checkedAt = this.timestamp();
        repositories[name] = { ...result, checkedAt };
        // Files that failed in an otherwise successful update are not retried, because
        // the commit counts as indexed. The next check would erase the only trace.
        if (result.outcome === "failed" || (result.outcome === "updated" && result.detail)) {
          lastError = {
            at: checkedAt,
            repository: name,
            message: result.detail ?? "Unknown error",
          };
          this.logger.error(
            { repository: name, outcome: result.outcome, detail: result.detail },
            "Automatic update reported errors"
          );
        }
      }
    } catch (error) {
      lastError = { at: this.timestamp(), message: errorText(error) };
      this.logger.error({ error: lastError.message }, "Automatic update check failed");
    }

    const status: AutoUpdateStatus = {
      intervalMinutes: this.options.intervalMinutes,
      lastCheckAt: this.timestamp(),
      repositories,
      ...(lastError && { lastError }),
    };
    await this.writeStatus(status);
    this.options.onCheck?.(status);
    return status;
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }

  private async checkRepository(name: string): Promise<CheckResult> {
    let branch: string | undefined;
    try {
      // Read again: earlier repositories in this check may have taken a while
      const repo = await this.options.repositoryService.getRepository(name);
      if (!repo) {
        return { outcome: "skipped", detail: "No longer registered" };
      }
      if (repo.updateInProgress) {
        return {
          outcome: "skipped",
          detail:
            `Update in progress since ${repo.updateStartedAt ?? "an unknown time"}. If no update ` +
            `is running, it was interrupted: run 'pk-mcp reset-update ${name} --recover'`,
        };
      }
      if (repo.status !== "ready") {
        return {
          outcome: "skipped",
          detail: `Status is '${repo.status}'${repo.errorMessage ? `: ${errorText(repo.errorMessage)}` : ""}`,
        };
      }
      if (repo.source === "local-folder" || !repo.url) {
        return { outcome: "skipped", detail: "Folder without git history: nothing to compare" };
      }
      branch = repo.autoUpdateBranch;
      // The path test also covers entries written before `source` existed
      if (repo.source === "local-git" || isLocalPath(repo.url)) {
        return await this.checkCheckout(repo);
      }
      branch ??= repo.branch;
      return { ...(await this.checkRemote(repo, repo.url, branch)), branch };
    } catch (error) {
      if (error instanceof ConcurrentUpdateError) {
        return { outcome: "skipped", detail: `Update in progress since ${error.updateStartedAt}` };
      }
      return { outcome: "failed", detail: errorText(error), ...(branch && { branch }) };
    }
  }

  /** Repository cloned by this tool: compare with the followed branch on the remote. */
  private async checkRemote(
    repo: RepositoryInfo,
    url: string,
    branch: string
  ): Promise<CheckResult> {
    const env = credentialEnv(url, this.options.credentials ?? {}, await backgroundGit().version());
    const tip = await remoteTip(backgroundGit(undefined, env), url, branch);
    return this.updateTo(repo, tip);
  }

  /**
   * Checkout owned by the user: index its HEAD while it is on the followed branch.
   * Without a choice that is the default branch: the one origin/HEAD points at, or
   * main or master. Only reads; the remote is not contacted.
   */
  private async checkCheckout(repo: RepositoryInfo): Promise<CheckResult> {
    const git = backgroundGit(repo.localPath);
    const current = await symbolicBranch(git, "HEAD", "refs/heads/");
    const followed =
      repo.autoUpdateBranch ??
      (await symbolicBranch(git, "refs/remotes/origin/HEAD", "refs/remotes/origin/"));
    const allowed = followed ? [followed] : ["main", "master"];
    if (!current || !allowed.includes(current)) {
      return {
        outcome: "skipped",
        detail:
          `The checkout is on ${current ? `'${current}'` : "a detached HEAD"}. ` +
          `Automatic updates follow ${allowed.map((name) => `'${name}'`).join(" or ")}`,
        ...(followed && { branch: followed }),
      };
    }
    const head = await git.revparse(["HEAD"]);
    return { ...(await this.updateTo(repo, head.trim())), branch: current };
  }

  /** Run the normal incremental update if the index is not at `commit` yet. */
  private async updateTo(repo: RepositoryInfo, commit: string): Promise<CheckResult> {
    if (repo.lastIndexedCommitSha === commit) return { outcome: "current" };

    const result = await this.options.update(repo.name, repo.autoUpdateBranch);
    const errors = [
      ...describeErrors("file", result.errors),
      ...describeErrors("graph", result.stats.graph?.graphErrors ?? []),
    ].join("; ");

    if (result.status === "updated") {
      return { outcome: "updated", ...(errors && { detail: errors }) };
    }
    // The coordinator only logs a failed fetch and then compares with the old
    // commit, so "no changes" counts as success only if it saw the new commit.
    if (result.status === "no_changes" && result.commitSha === commit) {
      return { outcome: "current" };
    }
    return {
      outcome: "failed",
      detail:
        `Branch is at ${commit.substring(0, 7)}, but the update ended with status ` +
        `'${result.status}'${errors ? ` (${errors})` : ""}`,
    };
  }

  private async writeStatus(status: AutoUpdateStatus): Promise<void> {
    const path = join(this.options.dataPath, STATUS_FILE);
    try {
      await writeFile(`${path}.tmp`, JSON.stringify(status, null, 2));
      await rename(`${path}.tmp`, path);
    } catch (error) {
      this.logger.error({ error: errorText(error) }, "Could not write the automatic update status");
    }
  }
}
