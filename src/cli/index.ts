#!/usr/bin/env bun
/**
 * Personal Knowledge MCP - CLI Entry Point
 *
 * Command-line interface for repository management:
 * - index: Index a repository
 * - search: Search indexed repositories
 * - status: List indexed repositories
 * - remove: Remove a repository from index
 * - update: Update a repository with latest changes
 * - update-all: Update all repositories
 * - auto-update: Check for new commits on a period and update
 * - auto-update-branch: Choose the branch automatic updates follow
 * - reset-update: Reset stuck update state
 * - migrate-extensions: Backfill empty includeExtensions metadata
 * - health: Health check
 * - token: Manage authentication tokens (create, list, revoke, rotate)
 * - graph: Manage knowledge graph (migrate, populate, transfer)
 * - providers: Manage embedding providers (status, setup)
 * - models: Manage embedding model cache (list, status, validate, clear, path, import)
 * - tables: Manage extracted tables (list)
 * - documents: Manage document folders (index)
 * - watch: Manage watched folders (add, list, remove, pause, resume, rescan)
 */

import "dotenv/config";
import { Command } from "commander";
import { initializeDependencies } from "./utils/dependency-init.js";
import { handleCommandError } from "./utils/error-handler.js";
import { indexCommand } from "./commands/index-command.js";
import { searchCommand } from "./commands/search-command.js";
import { statusCommand } from "./commands/status-command.js";
import { removeCommand } from "./commands/remove-command.js";
import { healthCommand } from "./commands/health-command.js";
import { updateRepositoryCommand } from "./commands/update-repository-command.js";
import { updateAllCommand } from "./commands/update-all-command.js";
import { autoUpdateCommand } from "./commands/auto-update-command.js";
import { autoUpdateBranchCommand } from "./commands/auto-update-branch-command.js";
import { historyCommand } from "./commands/history-command.js";
import { resetUpdateCommand } from "./commands/reset-update-command.js";
import {
  tokenCreateCommand,
  tokenListCommand,
  tokenRevokeCommand,
  tokenRotateCommand,
} from "./commands/token-command.js";
import { migrateExtensionsCommand } from "./commands/migrate-extensions-command.js";
import { checkCompletenessCommand } from "./commands/check-completeness-command.js";
import { repairCommand } from "./commands/repair-command.js";
import { graphMigrateCommand } from "./commands/graph-migrate-command.js";
import { graphPopulateCommand } from "./commands/graph-populate-command.js";
import { graphPopulateAllCommand } from "./commands/graph-populate-all-command.js";
import { graphTransferCommand } from "./commands/graph-transfer-command.js";
import { providersStatusCommand, providersSetupCommand } from "./commands/providers-command.js";
import {
  modelsListCommand,
  modelsStatusCommand,
  modelsValidateCommand,
  modelsClearCommand,
  modelsPathCommand,
  modelsImportCommand,
} from "./commands/models-command.js";
import { tablesListCommand, tablesExportCommand } from "./commands/tables-command.js";
import { documentsIndexCommand } from "./commands/documents-index-command.js";
import {
  watchAddCommand,
  watchListCommand,
  watchRemoveCommand,
  watchPauseCommand,
  watchResumeCommand,
  watchRescanCommand,
} from "./commands/watch-command.js";
import {
  IndexCommandOptionsSchema,
  SearchCommandOptionsSchema,
  StatusCommandOptionsSchema,
  RemoveCommandOptionsSchema,
  UpdateCommandOptionsSchema,
  UpdateAllCommandOptionsSchema,
  HistoryCommandOptionsSchema,
  ResetUpdateCommandOptionsSchema,
  TokenCreateCommandOptionsSchema,
  TokenListCommandOptionsSchema,
  TokenRevokeCommandOptionsSchema,
  TokenRotateCommandOptionsSchema,
  GraphMigrateCommandOptionsSchema,
  GraphPopulateCommandOptionsSchema,
  GraphPopulateAllCommandOptionsSchema,
  GraphTransferCommandOptionsSchema,
  MigrateExtensionsCommandOptionsSchema,
  CheckCompletenessCommandOptionsSchema,
  RepairCommandOptionsSchema,
  ProvidersStatusCommandOptionsSchema,
  ProvidersSetupCommandOptionsSchema,
  ModelsListCommandOptionsSchema,
  ModelsStatusCommandOptionsSchema,
  ModelsValidateCommandOptionsSchema,
  ModelsClearCommandOptionsSchema,
  ModelsPathCommandOptionsSchema,
  ModelsImportCommandOptionsSchema,
  TablesListCommandOptionsSchema,
  TablesExportCommandOptionsSchema,
  DocumentsIndexCommandOptionsSchema,
  WatchAddCommandOptionsSchema,
  WatchListCommandOptionsSchema,
  WatchRemoveCommandOptionsSchema,
  WatchPauseCommandOptionsSchema,
  WatchResumeCommandOptionsSchema,
  WatchRescanCommandOptionsSchema,
} from "./utils/validation.js";

const program = new Command();

program
  .name("pk-mcp")
  .description("Personal Knowledge MCP - CLI for repository indexing and semantic search")
  .version("1.0.0");

// Index command
program
  .command("index")
  .description(
    "Index a git repository or a local folder for semantic + graph search. " +
      "The argument is auto-detected: a git URL is cloned; a filesystem path is registered as " +
      "'local-git' (when it contains a .git directory) or 'local-folder' (otherwise)."
  )
  .argument(
    "<url>",
    "Git URL (e.g. https://github.com/user/repo.git) OR an absolute or relative local folder path"
  )
  .option(
    "-n, --name <name>",
    "Repository display name. Defaults to the repo name from the URL or the basename of the path"
  )
  .option("-b, --branch <branch>", "Branch to clone (git remotes only; ignored for local sources)")
  .option(
    "-f, --force",
    "Force reindexing if a repository with this name or path is already registered"
  )
  .option("-p, --provider <provider>", "Embedding provider (openai, transformersjs, local, ollama)")
  .option(
    "--tier <tier>",
    "Security tier: private | work | public. Local folders default to 'private'; 'public' is refused"
  )
  .option(
    "--watch",
    "Enable the filesystem watcher after indexing a local folder (default: enabled for local folders)"
  )
  .option("--no-watch", "Disable the filesystem watcher (local folders only)")
  .option(
    "--follow-symlinks",
    "Follow symlinks inside the local folder. Out-of-folder targets are rejected even when set (default: skip)"
  )
  .action(async (url: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = IndexCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies({ provider: validatedOptions.provider });
      await indexCommand(url, validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Search command
program
  .command("search")
  .description("Search indexed repositories using semantic search")
  .argument("<query>", "Search query")
  .option("-l, --limit <number>", "Maximum results (1-100)", "10")
  .option("-t, --threshold <number>", "Similarity threshold (0.0-1.0)", "0.7")
  .option("-r, --repo <name>", "Filter to specific repository")
  .option("-j, --json", "Output as JSON")
  .action(async (query: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = SearchCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await searchCommand(query, validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Status command
program
  .command("status")
  .description("List indexed repositories and their status")
  .option("-j, --json", "Output as JSON")
  .option("--check", "Check GitHub for available updates")
  .option("--metrics", "Display aggregate update metrics")
  .action(async (options: Record<string, unknown>) => {
    try {
      const validatedOptions = StatusCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await statusCommand(validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Remove command
program
  .command("remove")
  .description("Remove a repository from the index")
  .argument("<name>", "Repository name to remove")
  .option("-f, --force", "Skip confirmation prompt")
  .option("--delete-files", "Also delete local repository files")
  .action(async (name: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = RemoveCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await removeCommand(name, validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Health command
program
  .command("health")
  .description("Check health of all services")
  .action(async () => {
    try {
      const deps = await initializeDependencies();
      await healthCommand(deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Update command
program
  .command("update")
  .description("Update a repository with latest changes")
  .argument("<repository>", "Repository name to update")
  .option("-f, --force", "Force full re-index instead of incremental update")
  .option("-j, --json", "Output as JSON")
  .option("-v, --verbose", "Show all errors with actionable guidance")
  .action(async (repository: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = UpdateCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await updateRepositoryCommand(repository, validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Update-all command
program
  .command("update-all")
  .description("Update all repositories with latest changes")
  .option("-j, --json", "Output as JSON")
  .action(async (options: Record<string, unknown>) => {
    try {
      const validatedOptions = UpdateAllCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await updateAllCommand(validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Auto-update command
program
  .command("auto-update")
  .description(
    "Check all repositories for new commits every AUTO_UPDATE_INTERVAL_MINUTES and update them (runs until stopped)"
  )
  .action(async () => {
    try {
      await autoUpdateCommand(() =>
        initializeDependencies({ exitOnSignal: false, requireGraph: true })
      );
    } catch (error) {
      handleCommandError(error);
    }
  });

// Auto-update-branch command
program
  .command("auto-update-branch")
  .description("Choose the branch that automatic updates of a repository follow")
  .argument("<repository>", "Repository name")
  .argument("[branch]", "Branch to follow")
  .option("--clear", "Follow the default branch again")
  .action(async (repository: string, branch: string | undefined, options: { clear?: boolean }) => {
    try {
      await autoUpdateBranchCommand(repository, branch, options);
    } catch (error) {
      handleCommandError(error);
    }
  });

// History command
program
  .command("history")
  .description("Display update history for a repository")
  .argument("<repository>", "Repository name to show history for")
  .option("-l, --limit <number>", "Maximum history entries to show (1-100)", "10")
  .option("-j, --json", "Output as JSON")
  .action(async (repository: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = HistoryCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await historyCommand(repository, validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Reset-update command
program
  .command("reset-update")
  .description("Reset stuck update state for a repository")
  .argument("<repository>", "Repository name to reset")
  .option("-f, --force", "Skip confirmation prompt")
  .option("-r, --recover", "Attempt automatic recovery")
  .option("-j, --json", "Output as JSON")
  .action(async (repository: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = ResetUpdateCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await resetUpdateCommand(repository, validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Migrate-extensions command
program
  .command("migrate-extensions")
  .description("Backfill empty includeExtensions metadata with default values")
  .option("--dry-run", "Preview changes without modifying data")
  .option("-j, --json", "Output as JSON")
  .action(async (options: Record<string, unknown>) => {
    try {
      const validatedOptions = MigrateExtensionsCommandOptionsSchema.parse(options);
      await migrateExtensionsCommand(validatedOptions);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Check-completeness command
program
  .command("check-completeness")
  .description(
    "Check index completeness by comparing stored file counts against eligible files on disk"
  )
  .argument("[repository]", "Repository name (checks all if omitted)")
  .option("-j, --json", "Output as JSON")
  .action(async (repository: string | undefined, options: Record<string, unknown>) => {
    try {
      const validatedOptions = CheckCompletenessCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await checkCompletenessCommand(repository, validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Repair command
program
  .command("repair")
  .description(
    "Repair an incomplete index by re-embedding only the missing files (or fixing drifted metadata)"
  )
  .argument("<repository>", "Repository name to repair")
  .option("--dry-run", "Diagnose only; report missing files without making changes")
  .option("-j, --json", "Output as JSON")
  .action(async (repository: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = RepairCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await repairCommand(repository, validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Token command group
const tokenProgram = program.command("token").description("Manage authentication tokens");

// Token create subcommand
tokenProgram
  .command("create")
  .description("Create a new authentication token")
  .requiredOption("-n, --name <name>", "Token name (e.g., 'Cursor IDE')")
  .option("-s, --scopes <scopes>", "Permission scopes: read,write,admin", "read")
  .option("-i, --instances <instances>", "Instance access: private,work,public", "public")
  .option("-e, --expires <duration>", "Expiration: 30d, 1y, 12h, 2w, 3m, or never", "never")
  .action(async (options: Record<string, unknown>) => {
    try {
      const validatedOptions = TokenCreateCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await tokenCreateCommand(validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Token list subcommand
tokenProgram
  .command("list")
  .description("List all tokens")
  .option("-j, --json", "Output as JSON")
  .option("--all", "Include expired and revoked tokens")
  .action(async (options: Record<string, unknown>) => {
    try {
      const validatedOptions = TokenListCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await tokenListCommand(validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Token revoke subcommand
tokenProgram
  .command("revoke")
  .description("Revoke a token")
  .option("-n, --name <name>", "Revoke by token name")
  .option("--id <prefix>", "Revoke by hash prefix (8+ characters)")
  .option("-f, --force", "Skip confirmation prompt")
  .action(async (options: Record<string, unknown>) => {
    try {
      const validatedOptions = TokenRevokeCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await tokenRevokeCommand(validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Token rotate subcommand
tokenProgram
  .command("rotate")
  .description("Rotate a token (revoke old, create new with same metadata)")
  .requiredOption("-n, --name <name>", "Token name to rotate")
  .action(async (options: Record<string, unknown>) => {
    try {
      const validatedOptions = TokenRotateCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await tokenRotateCommand(validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Graph command group
const graphProgram = program.command("graph").description("Manage knowledge graph");

// Graph migrate subcommand
graphProgram
  .command("migrate")
  .description("Apply schema migrations to graph database")
  .option("-a, --adapter <type>", "Graph adapter: neo4j or falkordb", "falkordb")
  .option("--dry-run", "Show what would be executed without applying")
  .option("-f, --force", "Re-apply all migrations even if already applied")
  .option("--status", "Show current schema version and pending migrations")
  .option("-j, --json", "Output as JSON")
  .action(async (options: Record<string, unknown>) => {
    try {
      const validatedOptions = GraphMigrateCommandOptionsSchema.parse(options);
      await graphMigrateCommand(validatedOptions);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Graph populate subcommand
graphProgram
  .command("populate")
  .description("Populate knowledge graph from an indexed repository")
  .argument("<repository>", "Repository name to populate")
  .option("-a, --adapter <type>", "Graph adapter: neo4j or falkordb", "falkordb")
  .option("-f, --force", "Delete existing graph data and repopulate")
  .option("-j, --json", "Output as JSON")
  .action(async (repository: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = GraphPopulateCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await graphPopulateCommand(repository, validatedOptions, deps.repositoryService);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Graph populate-all subcommand
graphProgram
  .command("populate-all")
  .description("Populate knowledge graph for all indexed repositories")
  .option("-a, --adapter <type>", "Graph adapter: neo4j or falkordb", "falkordb")
  .option("-f, --force", "Delete existing graph data and repopulate")
  .option("-j, --json", "Output as JSON")
  .action(async (options: Record<string, unknown>) => {
    try {
      const validatedOptions = GraphPopulateAllCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await graphPopulateAllCommand(validatedOptions, deps.repositoryService);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Graph transfer subcommand (data migration between databases)
graphProgram
  .command("transfer")
  .description("Migrate graph data from one database to another (e.g., Neo4j to FalkorDB)")
  .option("-s, --source <type>", "Source database type (neo4j, falkordb)", "neo4j")
  .option("-t, --target <type>", "Target database type (neo4j, falkordb)", "falkordb")
  .option("--dry-run", "Show what would be migrated without writing to target")
  .option("-b, --batch-size <number>", "Batch size for processing (1-10000)", "1000")
  .option("--validation-samples <number>", "Number of nodes to sample for validation (0-100)", "10")
  .option("-j, --json", "Output as JSON")
  .action(async (options: Record<string, unknown>) => {
    try {
      const validatedOptions = GraphTransferCommandOptionsSchema.parse(options);
      await graphTransferCommand(validatedOptions);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Providers command group
const providersProgram = program.command("providers").description("Manage embedding providers");

// Providers status subcommand
providersProgram
  .command("status")
  .description("Show available providers and their status")
  .option("-j, --json", "Output as JSON")
  .action(async (options: Record<string, unknown>) => {
    try {
      const validatedOptions = ProvidersStatusCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await providersStatusCommand(validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Providers setup subcommand
providersProgram
  .command("setup")
  .description("Download/prepare local embedding models")
  .argument("<provider>", "Provider to set up (transformersjs, local, ollama)")
  .option("-m, --model <model>", "Model to download (provider-specific)")
  .option("-f, --force", "Re-download even if model exists")
  .action(async (provider: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = ProvidersSetupCommandOptionsSchema.parse({
        ...options,
        provider,
      });
      await providersSetupCommand(validatedOptions);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Models command group
const modelsProgram = program.command("models").description("Manage embedding model cache");

// Models list subcommand
modelsProgram
  .command("list")
  .description("List all cached embedding models")
  .option("-p, --provider <provider>", "Filter to specific provider (transformersjs, ollama)")
  .option("-j, --json", "Output as JSON")
  .action(async (options: Record<string, unknown>) => {
    try {
      const validatedOptions = ModelsListCommandOptionsSchema.parse(options);
      await modelsListCommand(validatedOptions);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Models status subcommand
modelsProgram
  .command("status")
  .description("Show cache status and disk usage")
  .option("-p, --provider <provider>", "Filter to specific provider (transformersjs, ollama)")
  .option("-j, --json", "Output as JSON")
  .action(async (options: Record<string, unknown>) => {
    try {
      const validatedOptions = ModelsStatusCommandOptionsSchema.parse(options);
      await modelsStatusCommand(validatedOptions);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Models validate subcommand
modelsProgram
  .command("validate")
  .description("Validate cached model integrity")
  .argument("[modelId]", "Model ID to validate (all models if not specified)")
  .option("-p, --provider <provider>", "Filter to specific provider (transformersjs, ollama)")
  .option("--fix", "Attempt to fix invalid models by re-downloading")
  .option("-j, --json", "Output as JSON")
  .action(async (modelId: string | undefined, options: Record<string, unknown>) => {
    try {
      const validatedOptions = ModelsValidateCommandOptionsSchema.parse(options);
      await modelsValidateCommand(modelId, validatedOptions);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Models clear subcommand
modelsProgram
  .command("clear")
  .description("Clear cached models")
  .argument("[modelId]", "Model ID to clear (all models if not specified)")
  .option("-p, --provider <provider>", "Filter to specific provider (transformersjs, ollama)")
  .option("-f, --force", "Skip confirmation prompt")
  .option("--dry-run", "Show what would be cleared without actually clearing")
  .action(async (modelId: string | undefined, options: Record<string, unknown>) => {
    try {
      const validatedOptions = ModelsClearCommandOptionsSchema.parse(options);
      await modelsClearCommand(modelId, validatedOptions);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Models path subcommand
modelsProgram
  .command("path")
  .description("Show path for manual model placement (air-gapped installations)")
  .argument("<modelId>", "Model ID to get path for")
  .option("-p, --provider <provider>", "Provider (default: transformersjs)")
  .action((modelId: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = ModelsPathCommandOptionsSchema.parse(options);
      modelsPathCommand(modelId, validatedOptions);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Models import subcommand
modelsProgram
  .command("import")
  .description("Import model from local files (air-gapped installations)")
  .argument("<sourcePath>", "Path to source model files")
  .requiredOption("-p, --provider <provider>", "Provider (transformersjs, ollama)")
  .requiredOption("-m, --model-id <modelId>", "Model identifier to use in cache")
  .option("--validate", "Validate after import")
  .option("--overwrite", "Overwrite existing cached model")
  .action(async (sourcePath: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = ModelsImportCommandOptionsSchema.parse(options);
      await modelsImportCommand(sourcePath, validatedOptions);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Tables command group
const tablesProgram = program.command("tables").description("Manage extracted tables");

// Tables list subcommand
tablesProgram
  .command("list")
  .description("List extracted tables from indexed documents")
  .option("-d, --document <path>", "Filter to tables from a specific document")
  .option("--folder <path>", "Filter to tables within a folder path")
  .option("-r, --repo <name>", "Filter to specific repository")
  .option("-j, --json", "Output as JSON")
  .action(async (options: Record<string, unknown>) => {
    try {
      const validatedOptions = TablesListCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await tablesListCommand(validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Tables export subcommand
tablesProgram
  .command("export")
  .description("Export a table to CSV or JSON format")
  .argument("<table-id>", "Table identifier (repo:filePath:tableIndex)")
  .option("-f, --format <format>", "Export format (csv, json)", "csv")
  .option("-o, --output <path>", "Output file path (default: stdout)")
  .action(async (tableId: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = TablesExportCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await tablesExportCommand(tableId, validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Documents command group
const documentsProgram = program.command("documents").description("Manage document folders");

// Documents index subcommand
documentsProgram
  .command("index")
  .description("Index a local folder of documents (PDF, DOCX, Markdown, TXT, images)")
  .argument("<folder-path>", "Local folder path to index")
  .option("-r, --recursive", "Index subdirectories (default: top-level only)")
  .option(
    "-t, --types <types>",
    "Comma-separated types to include: pdf,docx,md,txt,image (default: all)"
  )
  .option("--dry-run", "Show what would be indexed without actually indexing")
  .option("-f, --force", "Re-index even if folder is already registered")
  .option("-n, --name <name>", "Display name for the folder (default: folder basename)")
  .option("-p, --provider <provider>", "Embedding provider (openai, transformersjs, local, ollama)")
  .action(async (folderPath: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = DocumentsIndexCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies({ provider: validatedOptions.provider });
      await documentsIndexCommand(folderPath, validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Watch command group
const watchProgram = program.command("watch").description("Manage watched folders");

// Watch add subcommand
watchProgram
  .command("add")
  .description("Register a folder for watching and indexing")
  .argument("<folderPath>", "Local folder path to watch")
  .option("-n, --name <name>", "Custom name for the folder")
  .option("-j, --json", "Output as JSON")
  .action(async (folderPath: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = WatchAddCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await watchAddCommand(folderPath, validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Watch list subcommand
watchProgram
  .command("list")
  .description("Display all watched folders with status")
  .option("-j, --json", "Output as JSON")
  .action(async (options: Record<string, unknown>) => {
    try {
      const validatedOptions = WatchListCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await watchListCommand(validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Watch remove subcommand
watchProgram
  .command("remove")
  .description("Unregister a watched folder")
  .argument("<nameOrPath>", "Folder name or path to remove")
  .option("-f, --force", "Skip confirmation prompt")
  .option("-j, --json", "Output as JSON")
  .action(async (nameOrPath: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = WatchRemoveCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await watchRemoveCommand(nameOrPath, validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Watch pause subcommand
watchProgram
  .command("pause")
  .description("Disable watching without removing registration")
  .argument("<nameOrPath>", "Folder name or path to pause")
  .option("-j, --json", "Output as JSON")
  .action(async (nameOrPath: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = WatchPauseCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await watchPauseCommand(nameOrPath, validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Watch resume subcommand
watchProgram
  .command("resume")
  .description("Re-enable a paused watched folder")
  .argument("<nameOrPath>", "Folder name or path to resume")
  .option("-j, --json", "Output as JSON")
  .action(async (nameOrPath: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = WatchResumeCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies();
      await watchResumeCommand(nameOrPath, validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// Watch rescan subcommand
watchProgram
  .command("rescan")
  .description("Manually trigger re-indexing for a watched folder")
  .argument("<nameOrPath>", "Folder name or path to rescan")
  .option("--full", "Delete existing index and perform full re-index")
  .option("-p, --provider <provider>", "Embedding provider (openai, transformersjs, local, ollama)")
  .option("-j, --json", "Output as JSON")
  .action(async (nameOrPath: string, options: Record<string, unknown>) => {
    try {
      const validatedOptions = WatchRescanCommandOptionsSchema.parse(options);
      const deps = await initializeDependencies({ provider: validatedOptions.provider });
      await watchRescanCommand(nameOrPath, validatedOptions, deps);
    } catch (error) {
      handleCommandError(error);
    }
  });

// `program.parseAsync()` awaits all async `.action(...)` handlers, so we know
// every command has finished by the time it resolves. The explicit `exit(0)`
// is needed because long-lived clients (ChromaDB HTTP keepalive, FalkorDB Redis
// connection, embedder workers) keep the event loop alive otherwise.
// Per-command errors are already caught inside each `.action()` and routed through
// `handleCommandError` (which calls `process.exit(1)`); the catch here is a safety
// net for parse-time errors and any handler that didn't catch its own throw.
program
  .parseAsync()
  .then(() => process.exit(0))
  .catch((err: unknown) => handleCommandError(err));
