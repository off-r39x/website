import {
  decodeSecretKey,
  parseQrKeyring,
  parseRateLimitConfig,
  parseRateLimitHmac,
  parseTrustedProxyHops,
} from "@off-r39x/security";
import { getDomain } from "tldts";
import { z } from "zod";

export { getBuildMigrationSetHash } from "./build.ts";

const text = z.string().min(1).max(4096);
const positive = z
  .string()
  .regex(/^[1-9]\d*$/)
  .transform(Number)
  .pipe(z.number().int().max(2147483647));
const https = text.refine((value) => {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.username && !u.password && !u.hash;
  } catch {
    return false;
  }
});
const common = z.object({
  PORT: positive.pipe(z.number().max(65535)),
  DATABASE_ENV_MARKER_SETTING: z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/),
  NEON_PROJECT_ID_SETTING: z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/),
  NEON_BRANCH_ID_SETTING: z.string().regex(/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/),
  APP_ENV: z.enum(["production", "staging", "development", "test"]),
  DATABASE_URL: text,
  EXPECTED_NEON_PROJECT_ID: text,
  EXPECTED_NEON_BRANCH_ID: text,
  EXPECTED_NEON_DATABASE_NAME: text,
  EXPECTED_STRIPE_MODE: z.enum(["live", "test"]),
  EXPECTED_RESEND_ENV_ID: text,
  EXPECTED_OBSERVABILITY_ENV: z.enum(["production", "staging", "development", "test"]),
  EXPECTED_DATABASE_ENV_MARKER: text,
  OBS_CORRELATION_HMAC_KEY: text,
  OBS_CORRELATION_HMAC_KEY_VERSION: positive,
});
const identifier = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/);
const directoryMappingSchema = z
  .object({
    deploymentConfirmed: z.literal(true),
    providerSchemaVersion: z.string().trim().min(1).max(128),
    schema: identifier,
    table: identifier,
    subjectColumn: identifier,
    emailColumn: identifier,
    verifiedColumn: identifier,
  })
  .strict()
  .refine(
    (value) => new Set([value.subjectColumn, value.emailColumn, value.verifiedColumn]).size === 3,
  );
/** Deployment assertion only; readiness must verify provider types, cardinality and grants. */
export type DirectorySourceMapping = z.infer<typeof directoryMappingSchema>;
const auth = z.object({
  AUTH_ISSUER: https,
  AUTH_AUDIENCE: text,
  AUTH_JWKS_URL: https,
  NEON_AUTH_BASE_URL: https.optional(),
});
const origin = https.refine(
  (value) => new URL(value).origin === value && !new URL(value).hostname.includes("*"),
);
const host = text.refine((value) => {
  try {
    const parsed = new URL(`https://${value}`);
    return (
      parsed.host === value &&
      !parsed.hostname.includes("*") &&
      parsed.pathname === "/" &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash
    );
  } catch {
    return false;
  }
});
const origins = text
  .transform((value) => value.split(","))
  .pipe(z.array(origin).min(1))
  .refine((values) => new Set(values).size === values.length);
const hosts = text
  .transform((value) => value.split(","))
  .pipe(z.array(host).min(1))
  .refine((values) => new Set(values).size === values.length);
const http = z.object({
  PORT: positive.pipe(z.number().max(65535)),
  APP_BASE_URL: origin,
  PUBLIC_WEB_ORIGIN: origin,
  PUBLIC_API_ORIGIN: origin,
  PUBLIC_AUTH_ORIGIN: origin,
  ALLOWED_HOSTS: hosts,
  ALLOWED_ORIGINS: origins,
});
const email = z.object({
  EMAIL_FROM: z.email(),
  EMAIL_REPLY_TO: z.email().optional(),
  APP_BASE_URL: origin,
});
const qr = z.object({
  QR_PROTECTION_CURRENT_VERSION: text,
  QR_ALLOWED_READ_VERSIONS: text,
  QR_KEYRING: text,
});
const rateLimitStore = text.refine((value) => {
  try {
    const u = new URL(value);
    return (u.protocol === "redis:" || u.protocol === "rediss:") && u.hostname !== "";
  } catch {
    return false;
  }
});
const provider = z.object({ RESEND_API_KEY: text });
const stripe = z.object({ STRIPE_SECRET_KEY: text });
export type Service = "api" | "email-worker" | "reconciliation-worker";
const roles = {
  api: "app_api_runtime",
  "email-worker": "app_email_runtime",
  "reconciliation-worker": "app_reconciliation_runtime",
} as const;
// SEC-WEB-026 / SPEC-180 §13.2: the same normalisation as scripts/generate-web-headers.mts, so the API's
// Logo URL check and the Pages `img-src` come from one setting.
function normalizeSponsorImageOrigin(value: string): string | undefined {
  // Characters that would let a value carry more than an origin, or that URL parsing silently repairs.
  if (/[\s\\?#@\p{Cc}]/u.test(value)) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  if (url.port !== "") return undefined; // ":443" is normalised away by the parser.
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return undefined;
  const hostname = url.hostname;
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(hostname)) return undefined;
  if (/^\d+(?:\.\d+){3}$/.test(hostname)) return undefined;
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local"))
    return undefined;
  return url.origin;
}
/**
 * `SPONSOR_IMAGE_ALLOWED_ORIGINS` (a JSON array of exact HTTPS origins; unset or empty is `[]`). An invalid
 * value is `undefined`, never a throw and never echoed: only what checks the origin fails, the public Sponsor Logo read and the
 * Sponsor Logo create and the update of its image (SPEC-180 §13.2, SPEC-110 §47.1).
 */
export function parseSponsorImageOrigins(raw: string | undefined): readonly string[] | undefined {
  if (raw === undefined || raw === "") return Object.freeze([]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const origins: string[] = [];
  for (const element of parsed as unknown[]) {
    const normalized =
      typeof element === "string" ? normalizeSponsorImageOrigin(element) : undefined;
    if (normalized === undefined) return undefined;
    if (!origins.includes(normalized)) origins.push(normalized);
  }
  return Object.freeze(origins);
}
// SPEC-180 §30.1: lower-case ASCII letters, digits and `-` in labels joined by `.`; no empty label, no trailing dot.
const CANONICAL_HOST_NAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
// The WHATWG URL parser tries an IPv4 address only for a host that "ends in a number" (the last label is decimal
// digits or 0x-hex); such a host that it parses is an IPv4 literal (192.0.2.1, and also 127.1 and 0x7f.1). A name that
// ends in a number but does not parse (receipt.example.123) is not an IP literal, so it is not refused for that reason.
const ENDS_IN_A_NUMBER = /(?:^|\.)(?:\d+|0x[0-9a-f]*)$/;
function isIpv4Literal(value: string): boolean {
  if (!ENDS_IN_A_NUMBER.test(value)) return false;
  try {
    new URL(`https://${value}/`);
    return true;
  } catch {
    return false;
  }
}
function isCanonicalReceiptHost(value: unknown): value is string {
  if (typeof value !== "string" || !CANONICAL_HOST_NAME.test(value)) return false;
  if (isIpv4Literal(value)) return false;
  return !(value === "localhost" || value.endsWith(".localhost") || value.endsWith(".local"));
}
/**
 * `STRIPE_RECEIPT_ALLOWED_HOSTS` (SPEC-180 §30.1, INF-PRV-004): a JSON array of canonical host names. Unset or empty is
 * the empty set (no Receipt is shown). Any other invalid value throws, so the API does not start (no Ready); it is never
 * echoed and never read as a smaller set. Duplicates are merged.
 */
export function parseStripeReceiptAllowedHosts(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw === "") return Object.freeze([]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid STRIPE_RECEIPT_ALLOWED_HOSTS");
  }
  if (!Array.isArray(parsed)) throw new Error("Invalid STRIPE_RECEIPT_ALLOWED_HOSTS");
  const hosts: string[] = [];
  for (const element of parsed as unknown[]) {
    if (!isCanonicalReceiptHost(element)) throw new Error("Invalid STRIPE_RECEIPT_ALLOWED_HOSTS");
    if (!hosts.includes(element)) hosts.push(element);
  }
  return Object.freeze(hosts);
}
/** INF-SEC-003: only the API service reads the rate limit Secrets. */
const rateLimitSecrets = ["RATE_LIMIT_REDIS_URL", "RATE_LIMIT_HMAC_KEY"];
/** INF-SEC-003 / SPEC-180 §26: only the API service reads the list cursor key (INF-SEC-007). */
const listCursorSecrets = ["LIST_CURSOR_HMAC_KEY"];
const forbiddenAll = [
  "MIGRATION_DATABASE_URL",
  "BACKUP_DATABASE_URL",
  "EMERGENCY_DATABASE_URL",
  "NEON_API_KEY",
  "GOOGLE_CLIENT_SECRET",
  "AUTH_SMTP_PASSWORD",
  "R2_SECRET_ACCESS_KEY",
];
function parse(service: Service, env: Readonly<Record<string, string | undefined>>) {
  const base = common.parse(env);
  if (
    new Set([
      base.DATABASE_ENV_MARKER_SETTING,
      base.NEON_PROJECT_ID_SETTING,
      base.NEON_BRANCH_ID_SETTING,
    ]).size !== 3
  )
    throw new Error();
  const directoryMapping =
    env.AUTH_DIRECTORY_SOURCE_MAPPING === undefined
      ? undefined
      : Object.freeze(directoryMappingSchema.parse(JSON.parse(env.AUTH_DIRECTORY_SOURCE_MAPPING)));
  if (
    base.EXPECTED_OBSERVABILITY_ENV !== base.APP_ENV ||
    (base.APP_ENV === "production"
      ? base.EXPECTED_STRIPE_MODE !== "live"
      : base.EXPECTED_STRIPE_MODE !== "test")
  )
    throw new Error();
  const forbidden = [
    ...forbiddenAll,
    ...(service === "api" ? [] : [...rateLimitSecrets, ...listCursorSecrets]),
    ...(service === "email-worker"
      ? [
          "STRIPE_SECRET_KEY",
          "STRIPE_WEBHOOK_SECRET",
          "STRIPE_WEBHOOK_SECRET_PREVIOUS",
          "RESEND_WEBHOOK_SECRET",
          "QR_KEYRING",
          "QR_PROTECTION_CURRENT_VERSION",
          "QR_ALLOWED_READ_VERSIONS",
        ]
      : service === "reconciliation-worker"
        ? ["STRIPE_WEBHOOK_SECRET", "STRIPE_WEBHOOK_SECRET_PREVIOUS", "RESEND_WEBHOOK_SECRET"]
        : []),
  ];
  if (forbidden.some((key) => env[key] !== undefined)) throw new Error();
  const url = new URL(base.DATABASE_URL);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    (url.port && url.port !== "5432") ||
    url.hostname.includes("-pooler") ||
    url.searchParams.get("sslmode") !== "verify-full" ||
    decodeURIComponent(url.username) !== roles[service] ||
    decodeURIComponent(url.pathname.slice(1)) !== base.EXPECTED_NEON_DATABASE_NAME ||
    !url.password
  )
    throw new Error();
  const credentials = provider.parse(env);
  const correlationKey = decodeSecretKey(base.OBS_CORRELATION_HMAC_KEY);
  const shared = {
    environment: base.APP_ENV,
    http: Object.freeze({ port: base.PORT }),
    database: Object.freeze({
      ...(directoryMapping ? { directoryMapping } : {}),
      environmentMarkerSetting: base.DATABASE_ENV_MARKER_SETTING,
      metadata: Object.freeze([
        Object.freeze({
          setting: base.NEON_PROJECT_ID_SETTING,
          expected: base.EXPECTED_NEON_PROJECT_ID,
        }),
        Object.freeze({
          setting: base.NEON_BRANCH_ID_SETTING,
          expected: base.EXPECTED_NEON_BRANCH_ID,
        }),
      ]),
      connectionString: base.DATABASE_URL,
      role: roles[service],
      tls: Object.freeze({ rejectUnauthorized: true as const, servername: url.hostname }),
      applicationName: `r39x/${base.APP_ENV}/${service}`,
      expectedProjectId: base.EXPECTED_NEON_PROJECT_ID,
      expectedBranchId: base.EXPECTED_NEON_BRANCH_ID,
      expectedDatabaseName: base.EXPECTED_NEON_DATABASE_NAME,
      expectedEnvironmentMarker: base.EXPECTED_DATABASE_ENV_MARKER,
    }),
    observability: Object.freeze({
      environment: base.EXPECTED_OBSERVABILITY_ENV,
      correlationKeyVersion: base.OBS_CORRELATION_HMAC_KEY_VERSION,
      correlationKey: () => correlationKey.slice(),
    }),
    resend: Object.freeze({
      apiKey: credentials.RESEND_API_KEY,
      expectedEnvironmentId: base.EXPECTED_RESEND_ENV_ID,
    }),
  };
  if (service === "email-worker") {
    const input = email.parse(env);
    return Object.freeze({
      service,
      ...shared,
      email: Object.freeze({
        from: input.EMAIL_FROM,
        ...(input.EMAIL_REPLY_TO ? { replyTo: input.EMAIL_REPLY_TO } : {}),
        appBaseUrl: input.APP_BASE_URL,
      }),
    });
  }
  const qrInput = qr.parse(env);
  const keyring = parseQrKeyring(
    qrInput.QR_KEYRING,
    qrInput.QR_PROTECTION_CURRENT_VERSION,
    qrInput.QR_ALLOWED_READ_VERSIONS,
  );
  const stripeInput = stripe.parse(env);
  if (
    !stripeInput.STRIPE_SECRET_KEY.startsWith(
      base.EXPECTED_STRIPE_MODE === "live" ? "sk_live_" : "sk_test_",
    )
  )
    throw new Error();
  const protectedConfig = {
    ...shared,
    qrKeyring: keyring,
    stripe: Object.freeze({
      secretKey: stripeInput.STRIPE_SECRET_KEY,
      expectedMode: base.EXPECTED_STRIPE_MODE,
    }),
  };
  if (service === "reconciliation-worker") return Object.freeze({ service, ...protectedConfig });
  const authInput = auth.parse(env);
  const httpInput = http.parse(env);
  if (
    httpInput.PUBLIC_AUTH_ORIGIN !== httpInput.PUBLIC_API_ORIGIN ||
    httpInput.APP_BASE_URL !== httpInput.PUBLIC_WEB_ORIGIN ||
    !httpInput.ALLOWED_HOSTS.includes(new URL(httpInput.PUBLIC_API_ORIGIN).host) ||
    !httpInput.ALLOWED_ORIGINS.includes(httpInput.PUBLIC_WEB_ORIGIN)
  )
    throw new Error();
  if (base.APP_ENV === "production") {
    const webHost = new URL(httpInput.PUBLIC_WEB_ORIGIN).hostname;
    const apiHost = new URL(httpInput.PUBLIC_API_ORIGIN).hostname;
    const webDomain = getDomain(webHost, { allowPrivateDomains: true }),
      apiDomain = getDomain(apiHost, { allowPrivateDomains: true });
    if (!webDomain || webDomain !== apiDomain) throw new Error();
  }
  // SEC-ABU-010 / SEC-API-030 / INF-HLT-004: no fallback when any of these is missing or invalid.
  const rateLimitSecret = parseRateLimitHmac(
    env.RATE_LIMIT_HMAC_KEY,
    env.RATE_LIMIT_HMAC_KEY_VERSION,
    decodeSecretKey,
  );
  const rateLimit = Object.freeze({
    storeUrl: rateLimitStore.parse(env.RATE_LIMIT_REDIS_URL),
    hmacKey: () => rateLimitSecret.hmacKey.slice(),
    hmacKeyVersion: rateLimitSecret.hmacKeyVersion,
    config: parseRateLimitConfig(env.RATE_LIMIT_CONFIG),
    trustedProxyHops: parseTrustedProxyHops(env.TRUSTED_PROXY_HOPS),
  });
  // INF-SEC-007 / SEC-KEY-006: missing or malformed key or version is a startup failure; no unsigned
  // cursor, default key or other Secret as a fallback.
  const listCursorKey = decodeSecretKey(text.parse(env.LIST_CURSOR_HMAC_KEY));
  const listCursorVersion = positive.parse(env.LIST_CURSOR_HMAC_KEY_VERSION);
  const webhooks = z
    .object({ STRIPE_WEBHOOK_SECRET: text, RESEND_WEBHOOK_SECRET: text })
    .parse(env);
  // INF-PRV-005: the retiring secret of a rotation overlap. Unset or empty is no overlap; the same value as the current
  // secret, or a malformed one, is a startup failure.
  const stripePrevious = env.STRIPE_WEBHOOK_SECRET_PREVIOUS
    ? text.parse(env.STRIPE_WEBHOOK_SECRET_PREVIOUS)
    : undefined;
  if (stripePrevious === webhooks.STRIPE_WEBHOOK_SECRET) throw new Error();
  return Object.freeze({
    service,
    ...protectedConfig,
    http: Object.freeze({
      port: httpInput.PORT,
      appBaseUrl: httpInput.APP_BASE_URL,
      publicWebOrigin: httpInput.PUBLIC_WEB_ORIGIN,
      publicApiOrigin: httpInput.PUBLIC_API_ORIGIN,
      publicAuthOrigin: httpInput.PUBLIC_AUTH_ORIGIN,
      allowedHosts: Object.freeze(httpInput.ALLOWED_HOSTS),
      allowedOrigins: Object.freeze(httpInput.ALLOWED_ORIGINS),
    }),
    rateLimit,
    sponsorImageOrigins: parseSponsorImageOrigins(env.SPONSOR_IMAGE_ALLOWED_ORIGINS),
    // INF-PRV-004: API only; an invalid value makes parseServerConfig throw (startup failure, no Ready).
    stripeReceiptAllowedHosts: parseStripeReceiptAllowedHosts(env.STRIPE_RECEIPT_ALLOWED_HOSTS),
    listCursor: Object.freeze({
      hmacKey: () => listCursorKey.slice(),
      hmacKeyVersion: listCursorVersion,
    }),
    auth: Object.freeze({
      issuer: authInput.AUTH_ISSUER,
      audience: authInput.AUTH_AUDIENCE,
      jwksUrl: authInput.AUTH_JWKS_URL,
      ...(authInput.NEON_AUTH_BASE_URL ? { baseUrl: authInput.NEON_AUTH_BASE_URL } : {}),
    }),
    webhooks: Object.freeze({
      stripe: webhooks.STRIPE_WEBHOOK_SECRET,
      ...(stripePrevious === undefined ? {} : { stripePrevious }),
      resend: webhooks.RESEND_WEBHOOK_SECRET,
    }),
  });
}
export type ServerConfig = ReturnType<typeof parse>;
/** The configuration of one service (so `parseServerConfig("api")` carries the API-only settings). */
export type ServerConfigFor<S extends Service> = Extract<ServerConfig, { service: S }>;
/**
 * A startup failure that comes from the configuration (SPEC-160 §22.2 STARTUP.SECURITY_CONFIGURATION). The message is
 * fixed and there is no cause or own property: the input values never leave the process through it.
 */
export class SecurityConfigurationError extends Error {
  constructor() {
    super("Invalid server configuration");
  }
}
/** Runs a factory that validates configuration-derived input and replaces any throw with the configuration error. */
export function asSecurityConfiguration<T>(build: () => T): T {
  try {
    return build();
  } catch {
    throw new SecurityConfigurationError();
  }
}
/** The steps after configuration validation that can fail at startup (SPEC-160 §22.5 OBS-REC-011). */
export const STARTUP_ERROR_CODES = Object.freeze([
  "STARTUP_DATABASE_CLIENT",
  "STARTUP_TOKEN_VERIFIER",
  "STARTUP_RATE_LIMIT_STORE_ADAPTER",
  "STARTUP_RATE_LIMITER",
  "STARTUP_HTTP_APP",
  "STARTUP_READINESS_PROBE",
  "STARTUP_HTTP_LISTEN",
  "STARTUP_PROVIDER_ADAPTER",
  "STARTUP_WORKER_JOBS",
  "STARTUP_WORKER_HOST",
] as const);
export type StartupErrorCode = (typeof STARTUP_ERROR_CODES)[number] | "UNEXPECTED_INTERNAL_ERROR";
/**
 * A startup failure after the configuration was validated. It carries only the validated environment and the failed
 * step: no message, cause or input value, so nothing about the original exception leaves the process through it.
 */
export class StartupFailure extends Error {
  readonly environment: ServerConfig["environment"];
  readonly errorCode: StartupErrorCode;
  constructor(environment: ServerConfig["environment"], errorCode: StartupErrorCode) {
    super();
    this.environment = environment;
    this.errorCode = errorCode;
  }
}
/** Runs one startup step. A configuration failure or an already classified step passes through unchanged. */
export function startupStep<T>(
  environment: ServerConfig["environment"],
  errorCode: StartupErrorCode,
  build: () => T,
): T {
  try {
    return build();
  } catch (error) {
    if (error instanceof SecurityConfigurationError || error instanceof StartupFailure) throw error;
    throw new StartupFailure(environment, errorCode);
  }
}
/** Syntactic startup validation only. DB/provider identity must be checked before readiness. */
export function parseServerConfig<S extends Service>(
  service: S,
  env: Readonly<Record<string, string | undefined>>,
): ServerConfigFor<S> {
  try {
    if (!Object.hasOwn(roles, service)) throw new Error();
    return parse(service, env) as ServerConfigFor<S>;
  } catch {
    throw new SecurityConfigurationError();
  }
}
