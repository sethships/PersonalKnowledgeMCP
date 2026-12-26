/**
 * Auto-Update Command - Keep indexes current without manual updates
 *
 * Long-running command that checks all repositories on the period given by
 * AUTO_UPDATE_INTERVAL_MINUTES and runs the normal incremental update for those
 * with new commits.
 */

/* eslint-disable no-console */

import type { CliDependencies } from "../utils/dependency-init.js";
import {
  AUTO_UPDATE_INTERVAL_ENV,
  AutoUpdateService,
  acquireAutoUpdateLock,
  parseAutoUpdateInterval,
  type AutoUpdateStatus,
} from "../../services/auto-update-service.js";

/** One summary line per check, plus one line per repository with something to report. */
function printCheck(status: AutoUpdateStatus): void {
  const entries = Object.entries(status.repositories);
  const counts = new Map<string, number>();
  for (const [, { outcome }] of entries) counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  const summary = [...counts].map(([outcome, count]) => `${count} ${outcome}`).join(", ");
  console.log(`${status.lastCheckAt} ${summary || "no repositories checked"}`);
  for (const [name, { outcome, detail }] of entries) {
    if (outcome !== "current" || detail) {
      console.log(`  ${name}: ${outcome}${detail ? ` - ${detail}` : ""}`);
    }
  }
}

/**
 * Execute auto-update command
 *
 * Returns at once when the period is 0 or unset. Otherwise runs until SIGINT or
 * SIGTERM; the first signal lets a running update finish, the second one kills.
 *
 * @param initialize - Creates the CLI dependencies; not called when disabled
 * @throws {Error} If the period is invalid or another checker uses the data directory
 */
export async function autoUpdateCommand(initialize: () => Promise<CliDependencies>): Promise<void> {
  const intervalMinutes = parseAutoUpdateInterval(Bun.env[AUTO_UPDATE_INTERVAL_ENV]);
  if (intervalMinutes === 0) {
    console.log(
      `Automatic updates are disabled. Set ${AUTO_UPDATE_INTERVAL_ENV} to a number of minutes to enable them.`
    );
    return;
  }

  const deps = await initialize();
  const releaseLock = acquireAutoUpdateLock(deps.dataPath);
  const controller = new AbortController();
  const stop = (): void => {
    console.log("Stopping automatic updates (a running update finishes first)...");
    controller.abort();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  try {
    const service = new AutoUpdateService({
      repositoryService: deps.repositoryService,
      update: async (name) => {
        // A deletion-only update against an unreachable store would set the
        // repository to "error" and exclude it from every later check.
        if (!(await deps.chromaClient.healthCheck())) {
          throw new Error("ChromaDB is not reachable; the update is retried at the next check");
        }
        return deps.updateCoordinator.updateRepository(name);
      },
      dataPath: deps.dataPath,
      intervalMinutes,
      credentials: { githubPat: Bun.env["GITHUB_PAT"], gitPat: Bun.env["GIT_PAT"] },
      onCheck: printCheck,
    });
    console.log(`Checking for new commits every ${intervalMinutes} minute(s). Ctrl+C stops.`);
    await service.run(controller.signal);
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    releaseLock();
    await deps.graphAdapter?.disconnect();
  }
}
