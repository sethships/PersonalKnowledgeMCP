/**
 * Personal Knowledge MCP - Main Entry Point
 *
 * This is the MCP server entry point that initializes all dependencies
 * and starts the MCP server. Supports multiple transport types:
 * - stdio: For Claude Code integration (always enabled)
 * - HTTP/SSE: For legacy network clients (configurable)
 * - Streamable HTTP: For modern MCP clients per 2025-03-26 spec (configurable)
 */

import "dotenv/config";
import { PersonalKnowledgeMCPServer } from "./mcp/server.js";
import { SearchServiceImpl } from "./services/search-service.js";
import { createEmbeddingProvider } from "./providers/factory.js";
import { embeddingProviderFactory } from "./providers/EmbeddingProviderFactory.js";
import { RepositoryEmbeddingProviderResolver } from "./providers/repository-provider-resolver.js";
import { resolveEmbeddingDefaults } from "./providers/provider-defaults.js";
import { RepositoryMetadataStoreImpl } from "./repositories/metadata-store.js";
import { initializeLogger, getComponentLogger, type LogLevel } from "./logging/index.js";
import {
  detectInterruptedUpdates,
  formatElapsedTime,
} from "./services/interrupted-update-detector.js";
import { evaluateRecoveryStrategy } from "./services/interrupted-update-recovery.js";
import { pruneOrphanManifests } from "./services/orphan-manifest-reaper.js";
import { FileManifestStoreImpl } from "./services/file-manifest-store.js";
import {
  createHttpApp,
  startHttpServer,
  loadHttpConfig,
  startSessionCleanup,
  startStreamableSessionCleanup,
} from "./http/index.js";
import { loadInstanceConfig, getEnabledInstances } from "./config/index.js";
import { createGraphAdapter } from "./graph/adapters/index.js";
import type { GraphStorageAdapter } from "./graph/adapters/types.js";
import { createInstanceRouter } from "./mcp/instance-router.js";
import { GraphServiceImpl } from "./services/graph-service.js";
import type { GraphService } from "./services/graph-service-types.js";

// Incremental update dependencies
import { FileChunker } from "./ingestion/file-chunker.js";
import { FileScanner } from "./ingestion/file-scanner.js";
import { RepositoryCloner } from "./ingestion/repository-cloner.js";
import { IngestionService } from "./services/ingestion-service.js";
import { GitHubClientImpl } from "./services/github-client.js";
import { IncrementalUpdatePipeline } from "./services/incremental-update-pipeline.js";
import { IncrementalUpdateCoordinator } from "./services/incremental-update-coordinator.js";
import { LocalFolderUpdateCoordinator } from "./services/local-folder-update-coordinator.js";
import { IndexCompletenessChecker } from "./services/index-completeness-checker.js";
import { MCPRateLimiter } from "./mcp/rate-limiter.js";
import { JobTracker } from "./mcp/job-tracker.js";
import { GraphIngestionService } from "./graph/ingestion/GraphIngestionService.js";
import { EntityExtractor } from "./graph/extraction/EntityExtractor.js";
import { RelationshipExtractor } from "./graph/extraction/RelationshipExtractor.js";
import { resolveGitHubPAT } from "./services/github-pat-resolver.js";
import { DocumentSearchServiceImpl } from "./services/document-search-service.js";
import { FolderWatcherService } from "./services/folder-watcher-service.js";
import { WatchedFolderStoreImpl } from "./services/watched-folder-store.js";
import { ChangeDetectionService } from "./services/change-detection-service.js";
import { FolderDocumentIndexingService } from "./services/folder-document-indexing-service.js";
import { FolderEventRouter } from "./services/folder-event-router.js";
import { LocalFolderRepoWatchManager } from "./services/local-folder-repo-watch-manager.js";
import { ListWatchedFoldersServiceImpl } from "./services/list-watched-folders-service.js";
import { DocumentTypeDetector } from "./documents/DocumentTypeDetector.js";
import { DocumentChunker } from "./documents/DocumentChunker.js";
import { parseNonNegativeIntEnv } from "./utils/env.js";

// Initialize logger at application startup
initializeLogger({
  level: (Bun.env["LOG_LEVEL"] as LogLevel) || "info",
  format: (Bun.env["LOG_FORMAT"] as "json" | "pretty") || "pretty",
});

const logger = getComponentLogger("main");

/**
 * Main entry point for Personal Knowledge MCP Server
 *
 * Initialization order:
 * 1. Configuration loading (environment variables)
 * 2. Embedding provider (resolved from env/factory default)
 * 3. Storage client (ChromaDB) with connection
 * 4. Repository metadata service (singleton)
 * 5. Search service (wires provider + storage + metadata)
 * 6. MCP server (wires search service)
 * 7a. Start stdio transport (always, for Claude Code)
 * 7b. Start HTTP transport (if enabled, for Cursor/VS Code)
 */
async function main(): Promise<void> {
  logger.info("Initializing Personal Knowledge MCP Server");

  try {
    // Step 1: Load configuration from environment variables.
    // Provider-aware defaults (#581): when EMBEDDING_MODEL belongs to a different
    // provider than the resolved one, substitute the provider default + warn so
    // an OpenAI-shaped .env doesn't break a transformersjs/ollama runtime.
    const resolvedProvider =
      Bun.env["EMBEDDING_PROVIDER"] || embeddingProviderFactory.getDefaultProvider();
    const providerType = embeddingProviderFactory.resolveProviderType(resolvedProvider);
    const envEmbeddingDimensions = Bun.env["EMBEDDING_DIMENSIONS"]
      ? parseInt(Bun.env["EMBEDDING_DIMENSIONS"], 10)
      : undefined;
    const embeddingDefaults = resolveEmbeddingDefaults(
      providerType,
      Bun.env["EMBEDDING_MODEL"],
      envEmbeddingDimensions
    );
    if (embeddingDefaults.warning) {
      logger.warn({ resolvedProvider }, embeddingDefaults.warning);
    }

    const config = {
      chromadb: {
        host: Bun.env["CHROMADB_HOST"] || "localhost",
        port: parseInt(Bun.env["CHROMADB_PORT"] || "8000", 10),
        authToken: Bun.env["CHROMADB_AUTH_TOKEN"],
      },
      embedding: {
        provider: resolvedProvider,
        model: embeddingDefaults.model,
        dimensions: embeddingDefaults.dimensions,
        batchSize: parseInt(Bun.env["EMBEDDING_BATCH_SIZE"] || "100", 10),
        maxRetries: parseInt(Bun.env["EMBEDDING_MAX_RETRIES"] || "3", 10),
        timeoutMs: parseInt(Bun.env["EMBEDDING_TIMEOUT_MS"] || "30000", 10),
      },
      data: {
        path: Bun.env["DATA_PATH"] || "./data",
      },
    };

    // Step 1b: Load multi-instance configuration
    const instanceConfig = loadInstanceConfig();
    const enabledInstances = getEnabledInstances(instanceConfig);

    // Log safe subset explicitly (avoid accidentally logging sensitive fields)
    logger.info(
      {
        chromadb: { host: config.chromadb.host, port: config.chromadb.port },
        embedding: {
          provider: config.embedding.provider,
          model: config.embedding.model,
          dimensions: config.embedding.dimensions,
        },
        data: { path: config.data.path },
        instances: {
          enabled: enabledInstances,
          default: instanceConfig.defaultInstance,
          requireAuth: instanceConfig.requireAuthForDefaultInstance,
        },
      },
      "Configuration loaded"
    );

    // Step 2: Initialize embedding provider
    logger.info("Initializing embedding provider");
    const embeddingProvider = createEmbeddingProvider(config.embedding);
    logger.info(
      {
        provider: embeddingProvider.providerId,
        model: embeddingProvider.modelId,
        dimensions: embeddingProvider.dimensions,
      },
      "Embedding provider initialized"
    );

    // Per-repository provider resolution (#591): one shared resolver so update
    // pipelines embed with the provider each repository was indexed with
    // instead of the process-global default. Shares one provider cache.
    const providerResolver = new RepositoryEmbeddingProviderResolver(
      embeddingProviderFactory,
      embeddingProvider
    );

    // Step 3: Initialize instance router and ChromaDB storage client
    logger.info("Initializing instance router");
    const instanceRouter = createInstanceRouter(instanceConfig);

    // Get storage client for default instance (backward compatible for stdio transport)
    logger.info(
      { defaultInstance: instanceConfig.defaultInstance },
      "Connecting to default ChromaDB instance"
    );
    const chromaClient = await instanceRouter.getStorageClient();

    // Verify connection health
    const isHealthy = await chromaClient.healthCheck();
    if (!isHealthy) {
      throw new Error("ChromaDB health check failed for default instance");
    }
    logger.info(
      { instance: instanceConfig.defaultInstance },
      "ChromaDB connection established and healthy"
    );

    // Step 3b: Initialize graph adapter (optional - only if configured)
    let graphAdapter: GraphStorageAdapter | undefined;
    const falkordbPassword = Bun.env["FALKORDB_PASSWORD"];
    if (falkordbPassword) {
      try {
        logger.info("Initializing graph adapter (FalkorDB)");
        graphAdapter = createGraphAdapter("falkordb", {
          host: Bun.env["FALKORDB_HOST"] || "localhost",
          port: parseInt(Bun.env["FALKORDB_PORT"] || "6380", 10),
          username: Bun.env["FALKORDB_USER"] || "default",
          password: falkordbPassword,
          database: Bun.env["FALKORDB_DATABASE"] || "knowledge_graph",
        });
        await graphAdapter.connect();
        const graphHealthy = await graphAdapter.healthCheck();
        if (graphHealthy) {
          logger.info("Graph database connection established and healthy");
        } else {
          logger.warn("Graph database connection established but health check failed");
        }
      } catch (error) {
        // Graph database is optional - log warning but don't fail server startup
        logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          "Graph database initialization failed - graph features will be unavailable"
        );
        graphAdapter = undefined;
      }
    } else {
      logger.debug("FALKORDB_PASSWORD not set - Graph database features disabled");
    }

    // Step 3c: Initialize graph service (if adapter available)
    let graphService: GraphService | undefined;
    let graphIngestionService: GraphIngestionService | undefined;
    if (graphAdapter) {
      graphService = new GraphServiceImpl(graphAdapter);
      logger.info("Graph service initialized");

      // Hoisted out of the per-feature blocks below so every consumer
      // (incremental pipeline, register_local_folder ingestion service)
      // shares one instance and the Phase 5 graph step in `IngestionService`
      // (issue #580) actually fires when graph storage is configured.
      const entityExtractor = new EntityExtractor();
      const relationshipExtractor = new RelationshipExtractor();
      graphIngestionService = new GraphIngestionService(
        graphAdapter,
        entityExtractor,
        relationshipExtractor
      );
      logger.debug("Graph ingestion service initialized");
    }

    // Step 4: Initialize repository metadata service (singleton)
    logger.info("Initializing repository metadata service");
    const repositoryService = RepositoryMetadataStoreImpl.getInstance(config.data.path);
    logger.info("Repository metadata service initialized");

    // Step 4a: Reap orphan FileManifests left behind by crashed registrations.
    // A `local-folder` registration that crashes between manifest write and
    // metadata write would otherwise leave a manifest the metadata store has
    // no knowledge of. Best-effort, non-fatal — boot continues on failure.
    try {
      const manifestStore = FileManifestStoreImpl.getInstance(config.data.path);
      await pruneOrphanManifests(repositoryService, manifestStore);
    } catch (err) {
      logger.warn({ err }, "Orphan manifest reaper failed (continuing startup)");
    }

    // Step 4b: Check for interrupted updates from previous service crashes
    logger.debug("Checking for interrupted updates");
    const detectionResult = await detectInterruptedUpdates(repositoryService);

    if (detectionResult.interrupted.length > 0) {
      // Log each interrupted update with details and evaluated recovery strategy
      for (const interrupted of detectionResult.interrupted) {
        // Evaluate recovery strategy for this interrupted update
        const strategy = await evaluateRecoveryStrategy(interrupted);

        logger.warn(
          {
            repository: interrupted.repositoryName,
            updateStartedAt: interrupted.updateStartedAt,
            elapsed: formatElapsedTime(interrupted.elapsedMs),
            lastKnownCommit: interrupted.lastKnownCommit?.substring(0, 7),
            currentStatus: interrupted.status,
            recoveryStrategy: strategy.type,
            recoveryReason: strategy.reason,
            canAutoRecover: strategy.canAutoRecover,
          },
          "Detected interrupted update - repository index may be inconsistent"
        );
      }

      // Summary warning with recovery instructions
      logger.warn(
        {
          count: detectionResult.interrupted.length,
          repositories: detectionResult.interrupted.map((i) => i.repositoryName),
        },
        "Interrupted updates detected. Run 'pk-mcp reset-update <repo> --recover' for automatic recovery or 'pk-mcp update <repo> --force' to re-index."
      );
    } else {
      logger.debug("No interrupted updates detected");
    }

    // Step 5: Initialize search service
    logger.info("Initializing search service");
    const searchService = new SearchServiceImpl(
      embeddingProvider,
      embeddingProviderFactory,
      chromaClient,
      repositoryService
    );
    logger.info("Search service initialized");

    // Step 5a: Initialize document search service
    logger.info("Initializing document search service");
    const documentSearchService = new DocumentSearchServiceImpl(
      embeddingProvider,
      embeddingProviderFactory,
      chromaClient,
      repositoryService
    );
    logger.info("Document search service initialized");

    // Step 5a-ii: Initialize folder watcher, change detection, and document indexing services
    logger.info("Initializing folder watcher service");
    const folderWatcherService = new FolderWatcherService();
    const listWatchedFoldersService = new ListWatchedFoldersServiceImpl(folderWatcherService);

    // Initialize watched folder store for persistence
    const watchedFolderStore = WatchedFolderStoreImpl.getInstance(config.data.path);

    // Auto-start watchers from persisted store
    const storedFolders = await watchedFolderStore.listFolders();
    const enabledFolders = storedFolders.filter((f) => f.enabled);
    if (enabledFolders.length > 0) {
      logger.info({ count: enabledFolders.length }, "Restoring watched folders from store");
      for (const folder of enabledFolders) {
        try {
          await folderWatcherService.startWatching(folder);
          logger.info({ folderId: folder.id, path: folder.path }, "Restored watcher from store");
        } catch (error) {
          logger.warn(
            {
              folderId: folder.id,
              path: folder.path,
              error: error instanceof Error ? error.message : String(error),
            },
            "Failed to restore watcher - skipping"
          );
        }
      }
    } else {
      logger.debug("No watched folders to restore from store");
    }

    // Phase C (#566 / T5.3): the local-folder watcher restoration loop runs
    // AFTER the update-dependency initialization block below, so
    // `localFolderCoordinator` is finalized before any watcher attaches
    // (review H-1).

    // Create change detection service wrapping folder watcher
    const changeDetectionService = new ChangeDetectionService(folderWatcherService);

    // Create folder document indexing service to connect change detection → pipeline
    // Uses its own IncrementalUpdatePipeline instance (independent of GitHub-based updates)
    const folderFileChunker = new FileChunker();
    const folderDocTypeDetector = new DocumentTypeDetector();
    const folderDocChunker = new DocumentChunker();
    const folderUpdatePipeline = new IncrementalUpdatePipeline(
      folderFileChunker,
      embeddingProvider,
      chromaClient,
      getComponentLogger("services:folder-update-pipeline"),
      undefined, // No graph ingestion for folder watching (can be added later)
      folderDocTypeDetector,
      folderDocChunker,
      providerResolver
    );
    const folderDocumentIndexingService = new FolderDocumentIndexingService(
      folderUpdatePipeline,
      chromaClient
    );
    // TODO(#383): registerFolder() is called by the folder management MCP tools
    // (e.g., watch_folder) when users add folders. This is expected incremental delivery —
    // the service is wired up but folders are registered on-demand via MCP tool invocations.

    // TODO(#386): Pass watchedFolderStore to the watch_folder / stop_watching MCP tool handlers
    // so that folders added/removed at runtime are persisted and survive restarts.
    // Currently the store is used only for boot-time restore (read-only at runtime).

    // Wire change detection → folder document indexing
    changeDetectionService.onDetectedChange((change) => {
      try {
        folderDocumentIndexingService.handleDetectedChange(change);
      } catch (error) {
        logger.warn(
          {
            folderId: change.folderId,
            path: change.relativePath,
            error: error instanceof Error ? error.message : String(error),
          },
          "Failed to enqueue detected change for indexing"
        );
      }
    });

    logger.info("Folder watcher and document indexing services initialized");

    // Step 5b: Initialize incremental update dependencies.
    //
    // Issue #598: none of these dependencies require a GitHub PAT. The GitHub
    // client accepts an undefined token (its config schema marks `token`
    // optional), and the only PAT consumer in the coordinator
    // (`updateLocalClone`, which rewrites the authenticated origin URL) is
    // skipped entirely for local paths. Gating construction on the PAT
    // therefore disabled `trigger_incremental_update` / `get_update_status`
    // for local-git and local-folder repositories that never touch GitHub.
    // Everything below is now built unconditionally; the PAT, when present,
    // only supplies the client token and the origin-refresh credentials used
    // for GitHub-hosted remotes. The `catch` around the block is now the only
    // thing that can mark the update tools unavailable.
    let updateCoordinator: IncrementalUpdateCoordinator | undefined;
    let localFolderCoordinator: LocalFolderUpdateCoordinator | undefined;
    let rateLimiter: MCPRateLimiter | undefined;
    let jobTracker: JobTracker | undefined;
    let updateToolsUnavailableReason: string | undefined;

    // Phase C: build the local-folder watch manager + router up-front so the
    // coordinator (constructed below) can delegate watch lifecycle to it. The
    // router subscribes to `folderWatcherService.onFileEvent` alongside Phase
    // 6's `ChangeDetectionService`; each subscriber inspects `event.folderId`
    // and acts only on the namespace it owns.
    const localFolderWatchManager = new LocalFolderRepoWatchManager(folderWatcherService);

    // The router closure intentionally references `localFolderCoordinator`
    // (the let-binding, not a snapshot) because the coordinator is constructed
    // below, once the graph-aware update pipeline exists. The guard (review
    // M-2) handles the case where the initialization block's catch leaves the
    // coordinator `undefined`.
    const folderEventRouter = new FolderEventRouter(repositoryService, async (repo) => {
      if (!localFolderCoordinator) {
        logger.warn(
          { repository: repo.name },
          "Local-folder watcher dispatch fired with no coordinator wired; dropping event"
        );
        return;
      }
      try {
        await localFolderCoordinator.updateRepository(repo.name);
      } catch (error) {
        logger.error(
          {
            repository: repo.name,
            error: error instanceof Error ? error.message : String(error),
          },
          "Local-folder watcher dispatch failed"
        );
      }
    });
    folderWatcherService.onFileEvent(folderEventRouter.asEventHandler());
    logger.info("FolderEventRouter wired alongside Phase 6 ChangeDetectionService");

    const envPath = `${process.cwd()}/.env`;
    logger.info({ envPath }, "Resolving GitHub PAT");
    const resolvedPat = await resolveGitHubPAT({ envFilePath: envPath });
    const githubPat = resolvedPat?.token;
    if (resolvedPat) {
      logger.info({ source: resolvedPat.source }, "GitHub PAT resolved");
    }
    if (!githubPat) {
      logger.info(
        "GITHUB_PAT not configured - GitHub-hosted remote repositories cannot be updated; local-git and local-folder incremental updates remain available"
      );
    }

    try {
      logger.info("Initializing incremental update dependencies");

      // Create GitHub client. `token` is optional on GitHubClientImpl's config
      // schema: an unauthenticated client is only ever exercised for
      // github.com remotes, which the tool handler refuses up-front when no
      // PAT was resolved (see `githubPatConfigured` below).
      const githubClient = new GitHubClientImpl({ token: githubPat });

      // Create file chunker with default config
      const fileChunker = new FileChunker();

      // Create document processing dependencies for incremental pipeline
      const documentTypeDetector = new DocumentTypeDetector();
      const documentChunker = new DocumentChunker();

      // Create incremental update pipeline (with document support)
      const updatePipeline = new IncrementalUpdatePipeline(
        fileChunker,
        embeddingProvider,
        chromaClient,
        getComponentLogger("services:incremental-update-pipeline"),
        graphIngestionService,
        documentTypeDetector,
        documentChunker,
        providerResolver
      );

      // Create completeness checker
      const fileScanner = new FileScanner();
      const completenessChecker = new IndexCompletenessChecker(fileScanner);

      const updateHistoryLimit = parseNonNegativeIntEnv("UPDATE_HISTORY_LIMIT", 20);

      // Create coordinator. Pass the resolved PAT (and any generic git token)
      // so updateLocalClone refreshes the authenticated origin URL before
      // pulling, surviving PAT rotation even when the clone has a stale
      // embedded credential.
      updateCoordinator = new IncrementalUpdateCoordinator(
        githubClient,
        repositoryService,
        updatePipeline,
        {
          changeFileThreshold: parseNonNegativeIntEnv("CHANGE_FILE_THRESHOLD", 500),
          updateHistoryLimit,
          completenessChecker,
          githubPat,
          gitPat: Bun.env["GIT_PAT"],
        }
      );

      // Local-folder coordinator shares the metadata service + pipeline, so
      // local-folder updates triggered via `trigger_incremental_update`
      // populate the graph when a graph adapter is configured. Constructed
      // here (the single instance) because it needs the graph-aware
      // `updatePipeline` built a few lines above.
      localFolderCoordinator = new LocalFolderUpdateCoordinator(
        repositoryService,
        updatePipeline,
        undefined,
        undefined,
        { updateHistoryLimit },
        localFolderWatchManager
      );

      // Create rate limiter (2-second cooldown by default, configurable via UPDATE_RATE_LIMIT_MS)
      rateLimiter = new MCPRateLimiter();

      // Create job tracker (1-hour retention, 100 max jobs by default)
      jobTracker = new JobTracker();

      logger.info("Incremental update dependencies initialized - MCP update tools enabled");
    } catch (error) {
      // Incremental updates are optional - log warning but don't fail server startup
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.warn(
        { error: errorMsg },
        "Incremental update initialization failed - MCP update tools will be unavailable"
      );
      updateCoordinator = undefined;
      localFolderCoordinator = undefined;
      rateLimiter = undefined;
      jobTracker = undefined;
      updateToolsUnavailableReason = `Initialization failed: ${errorMsg}`;
    }

    // Phase C (#566 / T5.3): restore watchers for local-folder repos that had
    // `watchEnabled === true` when the server last ran. Runs AFTER the
    // initialization block (review H-1) so `localFolderCoordinator` is
    // finalized before any watcher attaches, preserving the invariant that the
    // graph-aware coordinator handles every restored watcher's update calls.
    // Failures are per-repo logged and skipped so a single broken path can't
    // block startup.
    if (localFolderCoordinator) {
      try {
        const allRepos = await repositoryService.listRepositories();
        const watchedLocalFolders = allRepos.filter(
          (r) => r.source === "local-folder" && r.watchEnabled === true
        );
        if (watchedLocalFolders.length > 0) {
          logger.info(
            { count: watchedLocalFolders.length },
            "Restoring local-folder watchers from metadata"
          );
          for (const repo of watchedLocalFolders) {
            try {
              await localFolderCoordinator.startWatching(repo);
              logger.info(
                { repository: repo.name, path: repo.localPath },
                "Restored local-folder watcher"
              );
            } catch (error) {
              logger.warn(
                {
                  repository: repo.name,
                  path: repo.localPath,
                  error: error instanceof Error ? error.message : String(error),
                },
                "Failed to restore local-folder watcher - skipping"
              );
            }
          }
        } else {
          logger.debug("No local-folder watchers to restore");
        }
      } catch (error) {
        logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          "Local-folder watcher restoration query failed - skipping all"
        );
      }
    } else {
      logger.warn("Local-folder coordinator unavailable - watcher restoration skipped");
    }

    // Step 5c: Build an IngestionService for the `register_local_folder` tool
    // (Phase C / #566). This is constructed up-front (independent of the
    // GITHUB_PAT branch above) because local-folder registration does not
    // require a remote and has no PAT dependency. The repositoryCloner is
    // wired in for parity with the type contract; it is never invoked for
    // local-folder paths because the local branch in `IngestionService.index`
    // skips it entirely.
    const registrationFileScanner = new FileScanner();
    const registrationFileChunker = new FileChunker();
    const registrationDocChunker = new DocumentChunker();
    const registrationDocTypeDetector = new DocumentTypeDetector();
    const registrationRepositoryCloner = new RepositoryCloner({
      clonePath: Bun.env["CLONE_PATH"] || "./data/repositories",
      githubPat: Bun.env["GITHUB_PAT"],
      gitPat: Bun.env["GIT_PAT"],
    });
    const ingestionService = new IngestionService(
      registrationRepositoryCloner,
      registrationFileScanner,
      registrationFileChunker,
      embeddingProvider,
      chromaClient,
      repositoryService,
      {
        documentChunker: registrationDocChunker,
        documentTypeDetector: registrationDocTypeDetector,
        // Issue #580 follow-up: wire the hoisted graphIngestionService so
        // `register_local_folder` (and any other consumer of this instance)
        // gets the Phase 5 code+doc graph populated automatically when graph
        // storage is configured. Undefined here means the caller didn't
        // configure FalkorDB/Neo4j — IngestionService gates the graph step
        // on this field, so ChromaDB-only behavior is preserved.
        graphIngestionService,
      }
    );
    logger.debug(
      { graphEnabled: !!graphIngestionService },
      "Ingestion service initialized for register_local_folder MCP tool"
    );

    // Step 6: Create MCP server
    logger.info("Creating MCP server");
    const mcpServer = new PersonalKnowledgeMCPServer(
      searchService,
      repositoryService,
      {
        name: "personal-knowledge-mcp",
        version: "1.0.0",
        capabilities: {
          tools: true,
        },
      },
      {
        graphService,
        updateCoordinator,
        localFolderCoordinator,
        githubPatConfigured: !!githubPat,
        rateLimiter,
        jobTracker,
        documentSearchService,
        listWatchedFoldersService,
        ingestionService,
        updateToolsUnavailableReason,
      }
    );

    // Register folder watcher shutdown hook (must run before change detection dispose).
    // Pre-shutdown hooks execute in registration order (FIFO). This hook MUST be
    // registered before the change detection hook to prevent chokidar events from
    // being emitted into a disposed ChangeDetectionService during shutdown.
    mcpServer.registerPreShutdownHook(async () => {
      logger.info("Stopping all folder watchers");
      // Cancel pending router debounce timers so we don't keep refs after the
      // watcher fleet stops — otherwise a stale debounce would fire into a
      // detached repository service.
      folderEventRouter.shutdown();
      await folderWatcherService.stopAllWatchers();
    });

    // Register folder document indexing shutdown hook
    mcpServer.registerPreShutdownHook(async () => {
      logger.info("Shutting down folder document indexing service");
      changeDetectionService.dispose();
      await folderDocumentIndexingService.shutdown();
    });

    // Register instance router shutdown hook
    mcpServer.registerPreShutdownHook(async () => {
      logger.info("Shutting down instance router");
      await instanceRouter.shutdown();
    });

    // Register graph adapter shutdown hook if initialized
    if (graphAdapter) {
      mcpServer.registerPreShutdownHook(async () => {
        logger.info("Disconnecting graph adapter");
        await graphAdapter.disconnect();
      });
    }
    logger.info("MCP server created");

    // Step 7a: Start HTTP transport (if enabled)
    // Must start before stdio to avoid blocking
    const httpConfig = loadHttpConfig();
    if (httpConfig.enabled) {
      logger.info({ host: httpConfig.host, port: httpConfig.port }, "Starting HTTP transport");

      const app = createHttpApp({
        createServerForSse: () => mcpServer.createServerForSse(),
        createServerForStreamableHttp: () => mcpServer.createServerForStreamableHttp(),
        checkChromaDb: () => chromaClient.healthCheck(),
        checkNeo4j: graphAdapter ? () => graphAdapter.healthCheck() : undefined,
      });

      const httpServer = await startHttpServer(app, httpConfig);

      // Start session cleanup timers for stale sessions
      startSessionCleanup(); // SSE transport
      startStreamableSessionCleanup(); // Streamable HTTP transport

      // Register HTTP shutdown as pre-shutdown hook for coordinated graceful shutdown
      mcpServer.registerPreShutdownHook(async () => {
        logger.info("Closing HTTP transport via pre-shutdown hook");
        await httpServer.close();
      });

      logger.info("HTTP transport started");
    } else {
      logger.debug("HTTP transport disabled");
    }

    // Step 7b: Start stdio transport (always enabled for Claude Code)
    logger.info("Starting stdio transport");
    // Bind the process lifetime to stdin only when stdio is the sole transport.
    // Container and Kubernetes runtimes start the process with a closed stdin,
    // which reaches EOF the instant the transport puts it in flowing mode; that
    // would tear down an HTTP-serving pod immediately after startup.
    await mcpServer.startStdio({ exitOnStdinClose: !httpConfig.enabled });

    // Server is now running and will block until shutdown signal
    logger.info("Personal Knowledge MCP Server is running");
  } catch (error) {
    logger.fatal({ error }, "Failed to start MCP server");
    process.exit(1);
  }
}

// Start the server
main().catch((error) => {
  console.error("Unhandled error in main():", error);
  process.exit(1);
});
