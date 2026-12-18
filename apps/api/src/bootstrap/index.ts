import { serve } from "@hono/node-server";
import { createTokenVerifier } from "@off-r39x/auth";
import {
  asSecurityConfiguration,
  getBuildMigrationSetHash,
  parseServerConfig,
  SecurityConfigurationError,
} from "@off-r39x/config";
import {
  checkReadiness,
  createCheckoutAttemptRepository,
  createCheckoutContinuationRepository,
  createCurrentProfileRepository,
  createDatabase,
  createEntryPurchaseRepository,
  createOwnerOrderReadRepository,
  createPrincipalRepository,
  createPublicContentRepository,
  createPurchaseEligibilityRepository,
} from "@off-r39x/db";
import {
  createLogger,
  createRateLimitMetrics,
  type LogEvent,
  type LogSink,
  readinessFailureRecord,
} from "@off-r39x/observability";
import { createStripeCheckoutCreator, createStripeLookup } from "@off-r39x/provider-stripe";
import { createRedisRateLimitStore } from "@off-r39x/rate-limit-redis";
import {
  createRateLimiter,
  fingerprint,
  RATE_LIMIT_CLASS_IDS,
  type RateLimitStore,
} from "@off-r39x/security";
import { createApp } from "../api/app.ts";
import { createAuthProxy } from "../api/auth-proxy.ts";
import { createRateLimitMetricsObserver } from "../api/rate-limit.ts";
import { startReadinessProbe } from "../api/readiness-probe.ts";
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
  const database = asSecurityConfiguration(() =>
    createDatabase({
      connectionString: databaseUrl.href,
      environment: config.environment,
      service: "api",
      logger,
    }),
  );
  // parseServerConfig already applies the same JWKS URL check, so a throw here is a defect, not configuration (D-1).
  const verifier = createTokenVerifier(config.auth);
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
  const rateLimitStore =
    // parseServerConfig already checks the store URL, so a throw here is a defect (D-1).
    overrides.rateLimitStore ?? createRedisRateLimitStore({ url: config.rateLimit.storeUrl });
  const limiter = createRateLimiter({
    store: rateLimitStore,
    config: config.rateLimit.config,
    hmacKey: config.rateLimit.hmacKey(),
    hmacKeyVersion: config.rateLimit.hmacKeyVersion,
    observer: createRateLimitMetricsObserver(rateLimitMetrics),
  });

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
  const app = createApp({
    webOrigin,
    allowedHosts: config.http.allowedHosts,
    logger,
    auth: { verifier, store: principals },
    profiles: createCurrentProfileRepository(database.pool),
    publicContent: createPublicContentRepository(database.pool),
    purchaseEligibility: createPurchaseEligibilityRepository(database.pool),
    ownerOrders: createOwnerOrderReadRepository(database.pool),
    // API-PUR-ENTRY-001, API-PUR-CART-001 and API-CHK-001: the Checkout is started by the same service in both ways.
    purchaseStart: {
      entryPurchases: purchases,
      cartPurchases: purchases,
      eligibility: createPurchaseEligibilityRepository(database.pool),
      checkout,
      checkoutContinuation: checkout,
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
  });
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
  const readinessProbe = startReadinessProbe({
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
  });
  const server = serve({ fetch: app.fetch, port, hostname: "0.0.0.0" });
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
    readinessProbe,
  };
}
