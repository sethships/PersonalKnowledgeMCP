/**
 * Dependency Initialization for CLI
 *
 * Mirrors the initialization pattern from src/index.ts to set up all
 * required dependencies for CLI commands.
 */

import type { Logger } from "pino";
import type { EmbeddingProvider } from "../../providers/types.js";
import type { ChromaStorageClient } from "../../storage/types.js";
import type { RepositoryMetadataService } from "../../repositories/types.js";
import type { SearchService } from "../../services/types.js";
import type { IngestionService } from "../../services/ingestion-service.js";
import type { GitHubClient } from "../../services/github-client-types.js";
import type { TokenService } from "../../auth/types.js";
import type { GraphStorageAdapter } from "../../graph/adapters/types.js";
import { SearchServiceImpl } from "../../services/search-service.js";
import { IngestionService as IngestionServiceImpl } from "../../services/ingestion-service.js";
import { ChromaStorageClientImpl } from "../../storage/chroma-client.js";
import { createEmbeddingProvider } from "../../providers/factory.js";
import { embeddingProviderFactory } from "../../providers/EmbeddingProviderFactory.js";
import { RepositoryEmbeddingProviderResolver } from "../../providers/repository-provider-resolver.js";
import { resolveEmbeddingDefaults } from "../../providers/provider-defaults.js";
import { RepositoryMetadataStoreImpl } from "../../repositories/metadata-store.js";
import { RepositoryCloner } from "../../ingestion/repository-cloner.js";
import { FileScanner } from "../../ingestion/file-scanner.js";
import { FileChunker } from "../../ingestion/file-chunker.js";
import { GitHubClientImpl } from "../../services/github-client.js";
import { IncrementalUpdatePipeline } from "../../services/incremental-update-pipeline.js";
import { IncrementalUpdateCoordinator } from "../../services/incremental-update-coordinator.js";
import { LocalFolderUpdateCoordinator } from "../../services/local-folder-update-coordinator.js";
import { IndexCompletenessChecker } from "../../services/index-completeness-checker.js";
import { TokenServiceImpl } from "../../auth/token-service.js";
import { TokenStoreImpl } from "../../auth/token-store.js";
import { initializeLogger, getComponentLogger, type LogLevel } from "../../logging/index.js";
import { createGraphAdapter } from "../../graph/adapters/index.js";
import { getDefaultAdapterType, getAdapterConfig, getAdapterDisplayName } from "./graph-config.js";
import { GraphIngestionService } from "../../graph/ingestion/GraphIngestionService.js";
import { EntityExtractor } from "../../graph/extraction/EntityExtractor.js";
import { RelationshipExtractor } from "../../graph/extraction/RelationshipExtractor.js";
import { DocumentChunker } from "../../documents/DocumentChunker.js";
import { DocumentTypeDetector } from "../../documents/DocumentTypeDetector.js";
import { WatchedFolderStoreImpl } from "../../services/watched-folder-store.js";
import type { WatchedFolderStoreService } from "../../services/watched-folder-store.js";
import { FileManifestStoreImpl } from "../../services/file-manifest-store.js";
import { pruneOrphanManifests } from "../../services/orphan-manifest-reaper.js";

/**
 * Parse integer from environment variable with validation
 *
 * @param key - Environment variable name
 * @param defaultValue - Default value if not set
 * @returns Parsed integer value
 * @throws {Error} If value is not a valid number
 */
function parseIntEnv(key: string, defaultValue: number): number {
  const value = Bun.env[key];
  if (!value) return defaultValue;
  const parsed = parseInt(value, 10);
  if (isNaN(parsed)) {
    throw new Error(`Invalid value for ${key}: expected a number, got '${value}'`);
  }
  return parsed;
}
/**
 * Parse non-negative integer from environment variable with validation
 *
 * @param key - Environment variable name
 * @param defaultValue - Default value if not set
 * @returns Parsed non-negative integer value
 * @throws {Error} If value is not a valid number or is negative
 */
function parseNonNegativeIntEnv(key: string, defaultValue: number): number {
  const value = parseIntEnv(key, defaultValue);
  if (value < 0) {
    throw new Error(`Invalid value for ${key}: expected a non-negative number, got '${value}'`);
  }
  return value;
}

/**
 * Options for dependency initialization
 */
export interface DependencyOptions {
  /** Optional provider override from CLI flag */
  provider?: string;
  /**
   * Disconnect the graph adapter and exit on SIGINT/SIGTERM (default: true).
   * Long-running commands that finish their work before exiting set this to
   * false and disconnect the adapter themselves.
   */
  exitOnSignal?: boolean;
  /**
   * Fail when a graph database is configured but not available (default: false).
   * A long-running command would otherwise update without the graph until it is
   * restarted, and those commits would stay missing from the graph.
   */
  requireGraph?: boolean;
}

/**
 * All dependencies required by CLI commands
 */
export interface CliDependencies {
  embeddingProvider: EmbeddingProvider;
  chromaClient: ChromaStorageClient;
  repositoryService: RepositoryMetadataService;
  searchService: SearchService;
  ingestionService: IngestionService;
  githubClient: GitHubClient;
  updatePipeline: IncrementalUpdatePipeline;
  updateCoordinator: IncrementalUpdateCoordinator;
  /** Coordinator for `local-folder` source repos (used by trigger_incremental_update). */
  localFolderCoordinator: LocalFolderUpdateCoordinator;
  tokenService: TokenService;
  /** Optional graph adapter for graph database operations (only if configured) */
  graphAdapter?: GraphStorageAdapter;
  /** Optional graph ingestion service for incremental graph updates (only if graph adapter is configured) */
  graphIngestionService?: GraphIngestionService;
  /** Watched folder store for managing document folder registrations */
  folderStore: WatchedFolderStoreService;
  /** File scanner for directory traversal (used by documents index command) */
  fileScanner: FileScanner;
  /** Data directory holding repositories.json and other state files */
  dataPath: string;
  logger: Logger;
}

/**
 * Creates a reusable beforeExit/signal shutdown handler for a graph adapter.
 * The returned function is idempotent — calling it multiple times disconnects only once.
 * Exported for testability.
 *
 * @param adapter - The graph adapter to disconnect on shutdown
 * @returns Async shutdown function suitable for use as a process event handler
 */
export function createGraphShutdownHandler(adapter: GraphStorageAdapter): () => Promise<void> {
  let cleanupDone = false;
  return async (): Promise<void> => {
    if (!cleanupDone) {
      cleanupDone = true;
      try {
        await adapter.disconnect();
      } catch {
        // Suppress cleanup errors — don't let disconnect failure mask a successful command
      }
    }
  };
}

/**
 * Initialize all dependencies for CLI commands
 *
 * This mirrors the initialization pattern from src/index.ts but with
 * CLI-appropriate logging configuration.
 *
 * Provider resolution priority:
 * 1. CLI flag (options.provider)
 * 2. Environment variable (EMBEDDING_PROVIDER)
 * 3. Factory default (transformersjs; OpenAI is never auto-selected, #595)
 *
 * @param options - Optional configuration including provider override
 * @throws {Error} If required environment variables are missing
 * @throws {Error} If ChromaDB connection fails
 * @throws {Error} If specified provider is not available
 */
export async function initializeDependencies(
  options?: DependencyOptions
): Promise<CliDependencies> {
  // Initialize logger for CLI (less verbose by default)
  initializeLogger({
    level: (Bun.env["LOG_LEVEL"] as LogLevel) || "warn",
    format: (Bun.env["LOG_FORMAT"] as "json" | "pretty") || "pretty",
  });

  const logger = getComponentLogger("cli");

  try {
    // Step 1: Resolve embedding provider
    // Priority: CLI flag > environment variable > factory default
    // Uses singleton factory instance for performance
    const resolvedProvider =
      options?.provider ||
      Bun.env["EMBEDDING_PROVIDER"] ||
      embeddingProviderFactory.getDefaultProvider();

    // Validate provider is available (has required credentials/configuration)
    if (!embeddingProviderFactory.isProviderAvailable(resolvedProvider)) {
      const providerInfo = embeddingProviderFactory
        .listAvailableProviders()
        .find(
          (p) =>
            p.id === resolvedProvider.toLowerCase() ||
            p.aliases.includes(resolvedProvider.toLowerCase())
        );

      if (providerInfo && providerInfo.requiredEnvVars.length > 0) {
        throw new Error(
          `Provider '${resolvedProvider}' is not available.\n` +
            `Required environment variables: ${providerInfo.requiredEnvVars.join(", ")}\n` +
            `Please set these in your .env file or environment.`
        );
      } else {
        const validProviders = embeddingProviderFactory
          .listAvailableProviders()
          .map((p) => p.id)
          .join(", ");
        throw new Error(
          `Unknown provider: '${resolvedProvider}'.\n` + `Valid providers: ${validProviders}`
        );
      }
    }

    // Step 2: Load configuration from environment variables.
    // Provider-aware defaults (#581): when EMBEDDING_MODEL belongs to a different
    // provider than the resolved one, substitute the provider default + warn so
    // an OpenAI-shaped .env doesn't break --provider transformersjs/ollama.
    // `providerType` should be defined here since `isProviderAvailable` above
    // already gated the resolved provider through alias resolution; the helper
    // handles `undefined` gracefully regardless.
    const providerType = embeddingProviderFactory.resolveProviderType(resolvedProvider);
    const envEmbeddingDimensions = Bun.env["EMBEDDING_DIMENSIONS"]
      ? parseIntEnv("EMBEDDING_DIMENSIONS", 0)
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
        port: parseIntEnv("CHROMADB_PORT", 8000),
        authToken: Bun.env["CHROMADB_AUTH_TOKEN"],
      },
      embedding: {
        provider: resolvedProvider,
        model: embeddingDefaults.model,
        dimensions: embeddingDefaults.dimensions,
        batchSize: parseIntEnv("EMBEDDING_BATCH_SIZE", 100),
        maxRetries: parseIntEnv("EMBEDDING_MAX_RETRIES", 3),
        timeoutMs: parseIntEnv("EMBEDDING_TIMEOUT_MS", 30000),
      },
      data: {
        path: Bun.env["DATA_PATH"] || "./data",
      },
      ingestion: {
        clonePath: Bun.env["CLONE_PATH"] || "./data/repositories",
      },
    };

    // Step 3: Initialize embedding provider
    const embeddingProvider = createEmbeddingProvider(config.embedding);

    logger.debug(
      {
        provider: embeddingProvider.providerId,
        model: embeddingProvider.modelId,
        dimensions: embeddingProvider.dimensions,
      },
      "Embedding provider initialized"
    );

    // Per-repository provider resolution (#591): updates embed with the
    // provider each repository was indexed with, not the CLI-resolved default.
    const providerResolver = new RepositoryEmbeddingProviderResolver(
      embeddingProviderFactory,
      embeddingProvider
    );

    // Step 4: Initialize ChromaDB storage client
    const chromaClient = new ChromaStorageClientImpl({
      host: config.chromadb.host,
      port: config.chromadb.port,
      authToken: config.chromadb.authToken,
    });

    // Connect to ChromaDB
    logger.debug(
      { host: config.chromadb.host, port: config.chromadb.port },
      "Connecting to ChromaDB"
    );

    try {
      await chromaClient.connect();
    } catch (error) {
      throw new Error(
        `Failed to connect to ChromaDB at ${config.chromadb.host}:${config.chromadb.port}.\n` +
          "Please ensure ChromaDB is running (docker-compose up -d) and the connection details are correct.\n" +
          `Original error: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    // Verify connection health
    const isHealthy = await chromaClient.healthCheck();
    if (!isHealthy) {
      throw new Error(
        "ChromaDB health check failed.\n" +
          "The connection was established but the service is not responding properly.\n" +
          "Please check ChromaDB logs: docker-compose logs chromadb"
      );
    }

    logger.debug("ChromaDB connection established and healthy");

    // Step 5: Initialize repository metadata service (singleton)
    const repositoryService = RepositoryMetadataStoreImpl.getInstance(config.data.path);
    logger.debug("Repository metadata service initialized");

    // Step 5a: Reap orphan FileManifests (PR #573 review M-2). Best-effort —
    // a failure here doesn't block CLI bootstrap. Mirrors the wiring in
    // src/index.ts so MCP boot and CLI boot share the same hygiene.
    try {
      const manifestStore = FileManifestStoreImpl.getInstance(config.data.path);
      await pruneOrphanManifests(repositoryService, manifestStore);
    } catch (err) {
      logger.warn({ err }, "Orphan manifest reaper failed (continuing CLI bootstrap)");
    }

    // Step 6: Initialize search service
    const searchService = new SearchServiceImpl(
      embeddingProvider,
      embeddingProviderFactory,
      chromaClient,
      repositoryService
    );
    logger.debug("Search service initialized");

    // Step 7: Initialize ingestion service components
    const repositoryCloner = new RepositoryCloner({
      clonePath: config.ingestion.clonePath,
      githubPat: Bun.env["GITHUB_PAT"],
      gitPat: Bun.env["GIT_PAT"],
    });
    const fileScanner = new FileScanner();
    const fileChunker = new FileChunker();

    // Step 8: Initialize document processing dependencies
    const documentChunker = new DocumentChunker();
    const documentTypeDetector = new DocumentTypeDetector();

    // Step 9 (deferred): The ingestion service is constructed AFTER the
    // graph adapter is initialized below, so the optional
    // `graphIngestionService` dependency can be threaded through. With the
    // previous ordering, the Phase 5 wiring added in PR #583 (issue #580)
    // silently no-op'd because `graphIngestionService` was always undefined
    // at construction time.

    // Step 10: Initialize GitHub client
    const githubClient = new GitHubClientImpl({
      token: Bun.env["GITHUB_PAT"],
    });
    logger.debug("GitHub client initialized");

    // Step 11: Initialize token service for authentication
    const tokenStore = TokenStoreImpl.getInstance(config.data.path);
    const tokenService = new TokenServiceImpl(tokenStore);
    logger.debug("Token service initialized");

    // Step 12: Initialize graph adapter (optional - only if configured)
    // Must be initialized before IncrementalUpdatePipeline so GraphIngestionService can be passed
    let graphAdapter: GraphStorageAdapter | undefined;
    let graphIngestionService: GraphIngestionService | undefined;
    const adapterType = getDefaultAdapterType();
    const adapterDisplayName = getAdapterDisplayName(adapterType);

    // Check if the selected adapter has configuration available
    // Note: FalkorDB allows empty password (passwordless mode), so we check !== undefined
    // Neo4j requires a password, so we use truthy check
    const falkordbPassword = Bun.env["FALKORDB_PASSWORD"];
    const neo4jPassword = Bun.env["NEO4J_PASSWORD"];
    const hasAdapterConfig =
      (adapterType === "falkordb" && falkordbPassword !== undefined) ||
      (adapterType === "neo4j" && neo4jPassword);

    if (hasAdapterConfig) {
      try {
        const graphConfig = getAdapterConfig(adapterType);
        graphAdapter = createGraphAdapter(adapterType, graphConfig);
        await graphAdapter.connect();
        const isHealthy = await graphAdapter.healthCheck();
        if (isHealthy) {
          logger.debug(
            { adapter: adapterType },
            `${adapterDisplayName} adapter initialized and healthy`
          );

          // Create graph ingestion service for incremental updates
          const entityExtractor = new EntityExtractor();
          const relationshipExtractor = new RelationshipExtractor();
          graphIngestionService = new GraphIngestionService(
            graphAdapter,
            entityExtractor,
            relationshipExtractor
          );
          logger.debug("Graph ingestion service initialized");
        } else if (options?.requireGraph) {
          throw new Error("health check failed");
        } else {
          logger.warn(
            { adapter: adapterType },
            `${adapterDisplayName} adapter initialized but health check failed`
          );
        }
      } catch (error) {
        if (options?.requireGraph) {
          throw new Error(
            `${adapterDisplayName} is configured but not available: ` +
              (error instanceof Error ? error.message : String(error))
          );
        }
        // Graph database is optional - log warning but don't fail CLI startup
        logger.warn(
          { adapter: adapterType, error: error instanceof Error ? error.message : String(error) },
          `${adapterDisplayName} initialization failed - graph features will be unavailable`
        );
        graphAdapter = undefined;
      }
    } else {
      const envVar = adapterType === "falkordb" ? "FALKORDB_PASSWORD" : "NEO4J_PASSWORD";
      logger.debug(
        { adapter: adapterType },
        `${envVar} not set - Graph database features disabled`
      );
    }

    // Register graceful shutdown handler for graph adapter
    // FalkorDB/ioredis holds an open TCP socket; without explicit close the socket
    // is forcefully torn down on process exit, causing ioredis to emit an error
    // that becomes exit code 1 or 9. `beforeExit` supports async callbacks, so
    // the disconnect promise completes before the process fully exits.
    // SIGINT/SIGTERM handlers cover Ctrl+C and kill signals, which do NOT trigger
    // beforeExit. After cleanup, the signal is re-raised so the process exits with
    // the correct signal-based exit code.
    if (graphAdapter) {
      const shutdown = createGraphShutdownHandler(graphAdapter);
      process.on("beforeExit", () => void shutdown());

      const signalHandler = (signal: string): void => {
        void shutdown().finally(() => {
          process.removeListener(signal, signalHandler);
          process.kill(process.pid, signal);
        });
      };
      if (options?.exitOnSignal !== false) {
        process.once("SIGINT", () => signalHandler("SIGINT"));
        process.once("SIGTERM", () => signalHandler("SIGTERM"));
      }
    }

    // Step 9 (now): Initialize ingestion service with document AND graph
    // support. This MUST run after the graph adapter init above so the
    // optional `graphIngestionService` is threaded through; `cli index`
    // depends on this to run the Phase 5 graph step (PR #583, issue #580).
    const ingestionService = new IngestionServiceImpl(
      repositoryCloner,
      fileScanner,
      fileChunker,
      embeddingProvider,
      chromaClient,
      repositoryService,
      { documentChunker, documentTypeDetector, graphIngestionService }
    );
    logger.debug(
      { graphEnabled: !!graphIngestionService },
      "Ingestion service initialized (with document + graph support)"
    );

    // Step 13: Initialize incremental update pipeline (with optional graph ingestion service)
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
    logger.debug(
      { graphEnabled: !!graphIngestionService },
      "Incremental update pipeline initialized"
    );

    // Step 14: Initialize watched folder store (singleton)
    const folderStore = WatchedFolderStoreImpl.getInstance(config.data.path);
    logger.debug("Watched folder store initialized");

    // Step 15: Initialize completeness checker (uses existing FileScanner)
    const completenessChecker = new IndexCompletenessChecker(fileScanner);

    // Step 16: Initialize incremental update coordinator
    const updateHistoryLimit = parseNonNegativeIntEnv("UPDATE_HISTORY_LIMIT", 20);
    const changeFileThreshold = parseNonNegativeIntEnv("CHANGE_FILE_THRESHOLD", 500);

    const updateCoordinator = new IncrementalUpdateCoordinator(
      githubClient,
      repositoryService,
      updatePipeline,
      {
        changeFileThreshold,
        updateHistoryLimit,
        completenessChecker,
        // Same as the MCP server: pull with the current token, not the one
        // stored in the clone when it was created
        githubPat: Bun.env["GITHUB_PAT"],
        gitPat: Bun.env["GIT_PAT"],
      }
    );
    logger.debug(
      { changeFileThreshold, updateHistoryLimit },
      "Incremental update coordinator initialized"
    );

    // Local-folder coordinator shares the metadata service + pipeline; it owns
    // its own change detector and uses the FileManifestStore singleton.
    const localFolderCoordinator = new LocalFolderUpdateCoordinator(
      repositoryService,
      updatePipeline,
      undefined,
      undefined,
      { updateHistoryLimit }
    );
    logger.debug("Local folder update coordinator initialized");

    return {
      embeddingProvider,
      chromaClient,
      repositoryService,
      searchService,
      ingestionService,
      githubClient,
      updatePipeline,
      updateCoordinator,
      localFolderCoordinator,
      tokenService,
      graphAdapter,
      graphIngestionService,
      folderStore,
      fileScanner,
      dataPath: config.data.path,
      logger,
    };
  } catch (error) {
    // Log initialization failure
    logger.error({ error }, "Failed to initialize CLI dependencies");
    throw error;
  }
}
