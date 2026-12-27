/**
 * Auto-Update-Branch Command - Choose the branch that automatic updates follow
 *
 * Stores the choice in the repository metadata, where `pk-mcp auto-update` reads
 * it before every check. Manual updates do not use it.
 */

/* eslint-disable no-console */

import simpleGit from "simple-git";
import { initializeLogger, type LogLevel } from "../../logging/index.js";
import { RepositoryMetadataStoreImpl } from "../../repositories/metadata-store.js";
import type { RepositoryMetadataService } from "../../repositories/types.js";
import { RepositoryNotFoundError } from "../../services/errors.js";

/** Reject names git would refuse for a branch. Git gets the name as one argument, without a shell. */
async function assertBranchName(name: string): Promise<void> {
  try {
    // Git prints the name it accepted. Inside a repository it expands a name such as
    // `@{-1}` to the previously checked out branch, so the output must be the name itself.
    const accepted = await simpleGit().raw(["check-ref-format", "--branch", name]);
    if (accepted.trim() !== name) throw new Error("expanded");
  } catch {
    throw new Error(`'${name}' is not a valid branch name`);
  }
}

/**
 * Execute auto-update-branch command
 *
 * @param repository - Repository name
 * @param branch - Branch to follow; omitted with `clear`
 * @param options - `clear` goes back to the default branch
 * @param repositoryService - Optional injected service (for testing)
 * @throws {Error} If the request is unclear, the name is invalid, or the repository has no branches
 * @throws {RepositoryNotFoundError} If the repository is not registered
 */
export async function autoUpdateBranchCommand(
  repository: string,
  branch: string | undefined,
  options: { clear?: boolean },
  repositoryService?: RepositoryMetadataService
): Promise<void> {
  if ((branch === undefined) === !options.clear) {
    throw new Error("Give either a branch name or --clear");
  }
  if (branch !== undefined) await assertBranchName(branch);

  let service = repositoryService;
  if (!service) {
    initializeLogger({
      level: (Bun.env["LOG_LEVEL"] as LogLevel) || "warn",
      format: (Bun.env["LOG_FORMAT"] as "json" | "pretty") || "pretty",
    });
    service = RepositoryMetadataStoreImpl.getInstance(Bun.env["DATA_PATH"] || "./data");
  }

  const repo = await service.getRepository(repository);
  if (!repo) throw new RepositoryNotFoundError(repository);
  if (repo.source === "local-folder") {
    throw new Error(`'${repository}' is a folder without git history, so it has no branches`);
  }

  await service.updateRepository({ ...repo, autoUpdateBranch: branch });
  console.log(
    branch === undefined
      ? `Automatic updates of '${repository}' follow the default branch again.`
      : `Automatic updates of '${repository}' now follow '${branch}'.`
  );
}
