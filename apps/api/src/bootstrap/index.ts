import { serve } from "@hono/node-server";
import { createTokenVerifier } from "@off-r39x/auth";
import {
  asSecurityConfiguration,
  getBuildMigrationSetHash,
  parseServerConfig,
  SecurityConfigurationError,
  type ServerConfig,
  StartupFailure,
  startupStep,
} from "@off-r39x/config";
import {
  checkReadiness,
  createAnnouncementAdminRepository,
  createCapabilityDenialRepository,
  createCheckoutAttemptRepository,
  createCheckoutContinuationRepository,
  createCurrentProfileRepository,
  createDatabase,
  createEntryOfferingAdminRepository,
  createEntryPurchaseRepository,
  createEventRepository,
  createFaqItemRepository,
  createOrderCancellationRepository,
  createOwnerOrderReadRepository,
  createOwnerTicketQrRepository,
  createOwnerTicketReadRepository,
  createPrincipalRepository,
  createPublicContentRepository,
  createPurchaseEligibilityRepository,
  createRoleAssignmentRepository,
  createSponsorLogoAdminRepository,
  type DatabaseOptions,
  validateDatabaseOptions,
} from "@off-r39x/db";
import {
  createAuditWriteFailureMetrics,
  createLogger,
  createRateLimitMetrics,
  type LogEvent,
  type LogSink,
  readinessFailureRecord,
} from "@off-r39x/observability";
import {
  createStripeCheckoutCloser,
  createStripeCheckoutCreator,
  createStripeLookup,
} from "@off-r39x/provider-stripe";
import { createRedisRateLimitStore } from "@off-r39x/rate-limit-redis";
import {
  createRateLimiter,
  fingerprint,
  OPERATION_CLASS_ASSIGNMENT,
  RATE_LIMIT_CLASS_IDS,
  type RateLimitStore,
} from "@off-r39x/security";
import { type AppDependencies, createApp } from "../api/app.ts";
import { createAuthProxy } from "../api/auth-proxy.ts";
import { createRateLimitMetricsObserver } from "../api/rate-limit.ts";
import { type ReadinessProbeOptions, startReadinessProbe } from "../api/readiness-probe.ts";
import { createCheckoutActivationService } from "../api/services/index.ts";

export interface BootstrapOverrides {
  /** Test seam (DI only): replaces the Redis store adapter. Never reads configuration. */
  readonly rateLimitStore?: RateLimitStore;
  /** Test seam (DI only): receives the log lines instead of stdout. Never reads configuration. */
  readonly logSink?: LogSink;
}

export function bootstrap(
  env: Readonly<Record<string, string | undefined>>,
  overrides: BootstrapOverrides = {},
) {
  const config = parseServerConfig("api", env);
  // OBS-REC-011: after the configuration is validated, any other throw is a startup failure (a classified step or unexpected).
  return startupStep(config.environment, "UNEXPECTED_INTERNAL_ERROR", () =>
    assemble(config, overrides),
  );
}

function assemble(config: ServerConfig, overrides: BootstrapOverrides) {
  if (config.service !== "api") throw new Error("Invalid API service configuration");
  const { publicWebOrigin: webOrigin, port } = config.http;
  const logger = createLogger(
    {
      service: "API",
      environment: config.environment,
      actor_type: "GUEST",
    },
    overrides.logSink,
  );
  const databaseUrl = new URL(config.database.connectionString);
  if (
    [...databaseUrl.searchParams].some(
      ([name, value]) => name !== "sslmode" || value !== "verify-full",
    )
  )
    throw new SecurityConfigurationError();
  // pg receives verified TLS as explicit connection options, never URL overrides.
  databaseUrl.search = "";
  // OBS-SEC-011 3: the URL and role checks are the configuration; building the pool and the client is a startup step.
  const databaseOptions: DatabaseOptions = {
    connectionString: databaseUrl.href,
    environment: config.environment,
    service: "api",
    logger,
  };
  asSecurityConfiguration(() => validateDatabaseOptions(databaseOptions));
  const database = startupStep(config.environment, "STARTUP_DATABASE_CLIENT", () =>
    createDatabase(databaseOptions),
  );
  // parseServerConfig already applies the same JWKS URL check, so this is not a configuration failure; a throw here is STARTUP_TOKEN_VERIFIER.
  const verifier = startupStep(config.environment, "STARTUP_TOKEN_VERIFIER", () =>
    createTokenVerifier(config.auth),
  );
  const migrationSetHash = getBuildMigrationSetHash();
  const principals = createPrincipalRepository(database.pool);
  const authBaseUrl = config.auth.baseUrl;
  const authProxy = authBaseUrl
    ? asSecurityConfiguration(() =>
        createAuthProxy({
          baseUrl: authBaseUrl,
          publicAuthOrigin: config.http.publicAuthOrigin,
          webOrigin,
        }),
      )
    : undefined;
  // UCR-140-003: the shared rate limit is mandatory. Invalid configuration already failed in
  // parseServerConfig; a store outage is reported by readiness (INF-HLT-004) and fails requests closed.
  const rateLimitMetrics = createRateLimitMetrics({
    environment: config.environment,
    classIds: RATE_LIMIT_CLASS_IDS,
  });
  // SPEC-160 §36.3 / §42: the operation label is bounded to the Operation IDs of the release (OBS-MET-001).
  const auditWriteFailures = createAuditWriteFailureMetrics({
    environment: config.environment,
    operations: [...OPERATION_CLASS_ASSIGNMENT.keys()],
  });
  const rateLimitStore =
    // parseServerConfig already checks the store URL, so a throw here is STARTUP_RATE_LIMIT_STORE_ADAPTER.
    overrides.rateLimitStore ??
    startupStep(config.environment, "STARTUP_RATE_LIMIT_STORE_ADAPTER", () =>
      createRedisRateLimitStore({ url: config.rateLimit.storeUrl }),
    );
  const limiter = startupStep(config.environment, "STARTUP_RATE_LIMITER", () =>
    createRateLimiter({
      store: rateLimitStore,
      config: config.rateLimit.config,
      hmacKey: config.rateLimit.hmacKey(),
      hmacKeyVersion: config.rateLimit.hmacKeyVersion,
      observer: createRateLimitMetricsObserver(rateLimitMetrics),
    }),
  );

  // SPEC-110 §29: one monotonic clock for the Attempt repository (the 30 second call deadline and the URL return deadline), the
  // Stripe creator (each call's deadline) and the service (the checks before a call and before a URL is returned).
  const monotonicNow = () => performance.now();
  const purchases = createEntryPurchaseRepository(database.pool);
  const checkout = createCheckoutActivationService({
    attempts: createCheckoutAttemptRepository(database.pool, { monotonicNow }),
    noop: createCheckoutContinuationRepository(database.pool),
    creator: createStripeCheckoutCreator(
      config.stripe.secretKey,
      config.stripe.expectedMode,
      logger,
      undefined,
      { now: monotonicNow },
    ),
    lookup: createStripeLookup(config.stripe.secretKey, logger),
    webOrigin,
    monotonicNow,
    logger,
  });

  let draining = false;
  const appDependencies: AppDependencies = {
    webOrigin,
    allowedHosts: config.http.allowedHosts,
    logger,
    auth: { verifier, store: principals },
    profiles: createCurrentProfileRepository(database.pool),
    publicContent: createPublicContentRepository(database.pool),
    purchaseEligibility: createPurchaseEligibilityRepository(database.pool),
    ownerOrders: createOwnerOrderReadRepository(database.pool),
    ownerTickets: createOwnerTicketReadRepository(database.pool),
    // API-TKT-003: the keyring is the parsed Secret configuration (SPEC-180 §26); nothing else reads it.
    ownerTicketQr: {
      store: createOwnerTicketQrRepository(database.pool),
      keyring: config.qrKeyring,
    },
    roleAssignments: createRoleAssignmentRepository(database.pool),
    entryOfferingsAdmin: createEntryOfferingAdminRepository(database.pool),
    faqItems: createFaqItemRepository(database.pool),
    announcementAdmin: createAnnouncementAdminRepository(database.pool),
    capabilityDenials: createCapabilityDenialRepository(database.pool),
    events: createEventRepository(database.pool),
    auditWriteFailures,
    sponsorLogos: createSponsorLogoAdminRepository(database.pool),
    // API-PUR-ENTRY-001, API-PUR-CART-001 and API-CHK-001: the Checkout is started by the same service in both ways.
    purchaseStart: {
      entryPurchases: purchases,
      cartPurchases: purchases,
      eligibility: createPurchaseEligibilityRepository(database.pool),
      checkout,
      checkoutContinuation: checkout,
    },
    // SPEC-110 §30 step 3 / SPEC-150 REL-PAY-016: the owner's cancellation of an AWAITING_PAYMENT Order ends the Session with Stripe.
    orderCancellation: {
      store: createOrderCancellationRepository(database.pool),
      closer: createStripeCheckoutCloser(
        config.stripe.secretKey,
        createStripeLookup(config.stripe.secretKey, logger),
        logger,
        undefined,
        { now: monotonicNow },
      ),
    },
    sponsorImageOrigins: config.sponsorImageOrigins,
    stripeReceiptAllowedHosts: config.stripeReceiptAllowedHosts,
    ...(authProxy ? { authProxy } : {}),
    rateLimit: {
      limiter,
      trustedProxyHops: config.rateLimit.trustedProxyHops,
      // SPEC-160 §24.1: the Stage 2 decision actor is the auth-subject fingerprint (OBS key).
      authSubjectRef: (subject) =>
        fingerprint("auth-subject", subject, config.observability.correlationKey()),
    },
    listCursorKey: Object.freeze({
      version: config.listCursor.hmacKeyVersion,
      key: config.listCursor.hmacKey(),
    }),
    draining: () => draining,
    // INF-HLT-005: the readiness answer is the snapshot of the background probe; it runs no check.
    ready: () => !draining && readinessProbe.isReady(),
  };
  const app = startupStep(config.environment, "STARTUP_HTTP_APP", () => createApp(appDependencies));
  // INF-HLT-005 / INF-HLT-004 / OBS-ALT-042: one background probe (at most every 30 s, one run at a
  // time) runs the readiness checks; its store item feeds r39x_rate_limit_store_ready.
  // A log failure never changes a readiness answer (the logger refuses a malformed record by throwing).
  const emit = (record: LogEvent) => {
    try {
      logger.log(record);
    } catch {
      /* Logging is not readiness authority. */
    }
  };
  const readinessOptions: ReadinessProbeOptions = {
    // OBS-SEC-013: one record per failed item. The database items are recorded by checkReadiness itself.
    check: async () => {
      try {
        const storeReady = await limiter.assertReady().then(
          () => true,
          () => false,
        );
        if (!storeReady)
          emit(
            readinessFailureRecord({
              event: "security",
              control: "rate_limit",
              errorCode: "READINESS_RATE_LIMIT_STORE",
            }),
          );
        if (authProxy === undefined)
          emit(
            readinessFailureRecord({
              event: "security",
              control: "security_configuration",
              errorCode: "READINESS_NEON_AUTH_CONFIGURATION",
            }),
          );
        let ready = false;
        try {
          const observed = await checkReadiness(database.pool, {
            environment: config.environment,
            expectedEnvironmentMarker: config.database.expectedEnvironmentMarker,
            environmentMarkerSetting: config.database.environmentMarkerSetting,
            metadata: config.database.metadata,
            ...(migrationSetHash ? { migrationSetHash } : {}),
            ...(config.database.directoryMapping
              ? { directoryMapping: config.database.directoryMapping }
              : {}),
          });
          ready = observed.ready && authProxy !== undefined && storeReady;
        } catch {
          emit(readinessFailureRecord({ event: "other", errorCode: "UNEXPECTED_INTERNAL_ERROR" }));
        }
        return { ready, storeReady };
      } catch {
        emit(readinessFailureRecord({ event: "other", errorCode: "UNEXPECTED_INTERNAL_ERROR" }));
        return { ready: false, storeReady: false };
      }
    },
    metrics: rateLimitMetrics,
  };
  const readinessProbe = startupStep(config.environment, "STARTUP_READINESS_PROBE", () =>
    startReadinessProbe(readinessOptions),
  );
  const server = startupStep(config.environment, "STARTUP_HTTP_LISTEN", () =>
    serve({ fetch: app.fetch, port, hostname: "0.0.0.0" }),
  );
  // OBS-REC-011 6: a listen failure arrives as an error event before listening. The listener keeps Node's default
  // handler (a stack on stderr) out of it; it is removed once listening so later errors are not ours (OBS-REC-011 9).
  const listening = server.listening
    ? Promise.resolve()
    : new Promise<void>((resolve, reject) => {
        const failed = () => reject(new StartupFailure(config.environment, "STARTUP_HTTP_LISTEN"));
        server.once("error", failed);
        server.once("listening", () => {
          server.off("error", failed);
          resolve();
        });
      });
  listening.catch(() => {});
  const close = async () => {
    readinessProbe.stop();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await limiter.close();
    await database.close();
  };
  const beginDrain = () => {
    draining = true;
  };
  // The readiness probe is exposed for tests and operators; the health answer itself is the snapshot.
  return {
    app,
    server,
    close,
    beginDrain,
    verifier,
    principals,
    rateLimitMetrics,
    // SPEC-160 §36.3, §42: r39x_audit_write_failures_total, read like rateLimitMetrics (no exporter is wired yet).
    auditWriteFailureMetrics: auditWriteFailures,
    readinessProbe,
    listening,
  };
}
