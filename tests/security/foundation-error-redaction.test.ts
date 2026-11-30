import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "../../apps/api/src/api/app.ts";
import { createLogger } from "../../packages/observability/src/index.ts";

// PR-S0-3a C1 (G5 security): whatever an unclassified exception carries, the public error body is the
// fixed INTERNAL_ERROR envelope and neither the response nor the log shows the cause (SPEC-110 §20,
// SPEC-140 SEC-ERR-001 / SEC-ERR-003 / SEC-API-020, SPEC-160 OBS-LOG-005, SPEC-190 DEV-API-011).
// Synthetic markers only. Harness-only routes on a test app (nothing is added to the production
// route table). TC-DEV-API-011-001 covers thrown Error objects. Hono 4.13.14 rethrows a thrown
// non-Error value (a string, a plain object, a bigint) past app.onError, so the application
// replaces it with a fixed Error (Issue #63); TC-SEC-ERR-003-001 / -002 pin that the same envelope,
// headers and completion log result, from a route and from a middleware.

const WEB = "https://web.example.test";
const NL = String.fromCharCode(10);
const FORBIDDEN = [
  "synthetic-private-marker",
  "uq_synthetic_private",
  "23505",
  "9007199254740993",
  "synthetic_table",
  "synthetic-zod-value",
  "ZodError",
  "    at ",
  "apps/api",
  "node_modules",
];

const throwers: Record<string, () => never> = {
  error: () => {
    throw new Error("synthetic-private-marker");
  },
  pg: () => {
    throw Object.assign(new Error("synthetic-private-marker"), {
      code: "23505",
      constraint: "uq_synthetic_private",
      detail: "Key (id)=(9007199254740993) already exists.",
      table: "synthetic_table",
      schema: "app",
    });
  },
  bigint: () => {
    // An internal bigint id on the exception object (SPEC-110 section 9: never public).
    throw Object.assign(new Error("synthetic-private-marker"), { id: 9007199254740993n });
  },
  zod: () => {
    z.strictObject({ name: z.number() }).parse({ name: "synthetic-zod-value" });
    throw new Error("unreachable");
  },
  cause: () => {
    throw new Error("synthetic-private-marker", { cause: { code: "23505" } });
  },
};

describe("TC-DEV-API-011-001 an unclassified exception never reaches the response or the log", () => {
  it.each(Object.keys(throwers))("%s", async (kind) => {
    const lines: string[] = [];
    const logger = createLogger(
      { service: "API", environment: "test", actor_type: "GUEST" },
      (line) => {
        lines.push(line);
      },
    );
    const app = createApp({ webOrigin: WEB, ready: async () => true, logger });
    app.get("/api/v1/test/throw/:kind", (c) => {
      const run = throwers[c.req.param("kind")];
      if (!run) return c.json({ ok: true });
      return run();
    });
    const response = await app.request(`/api/v1/test/throw/${kind}`);
    expect(response.status).toBe(500);
    const text = await response.text();
    const requestId = response.headers.get("X-Request-Id");
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(text)).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        message: "Request could not be completed.",
        request_id: requestId,
        retryable: false,
        details: null,
      },
    });
    const headerLines: string[] = [];
    response.headers.forEach((value, name) => {
      headerLines.push(`${name}: ${value}`);
    });
    const headers = headerLines.join(NL);
    const logged = lines.join("\n");
    for (const marker of FORBIDDEN) {
      expect(text, `body ${marker}`).not.toContain(marker);
      expect(headers, `headers ${marker}`).not.toContain(marker);
      expect(logged, `log ${marker}`).not.toContain(marker);
    }
    const completions = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((record) => record.event_name === "http.request.completed");
    expect(completions).toHaveLength(1);
    expect(Object.keys(completions[0] ?? {}).sort()).toEqual([
      "actor_type",
      "duration_ms",
      "environment",
      "event_name",
      "http_method",
      "http_route",
      "http_status",
      "is_retry",
      "level",
      "request_id",
      "result",
      "schema_version",
      "service",
      "timestamp",
    ]);
    expect(completions[0]).toMatchObject({ http_status: 500, request_id: requestId });
  });

  it("a success-envelope validation failure (data that does not match) leaks no value either", async () => {
    // Covers the ZodError raised by the success envelope check in respond.ts (case (d) of the plan):
    // the data value is never in the body or the log.
    const { successResponse } = await import("../../apps/api/src/api/respond.ts");
    const lines: string[] = [];
    const logger = createLogger(
      { service: "API", environment: "test", actor_type: "GUEST" },
      (line) => {
        lines.push(line);
      },
    );
    const app = createApp({ webOrigin: WEB, ready: async () => true, logger });
    app.get("/api/v1/test/mismatch", (c) =>
      successResponse(c, z.strictObject({ name: z.number() }), {
        name: "synthetic-zod-value",
      } as never),
    );
    const response = await app.request("/api/v1/test/mismatch");
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(JSON.parse(text).error).toMatchObject({
      code: "INTERNAL_ERROR",
      retryable: false,
      details: null,
    });
    for (const marker of FORBIDDEN) {
      expect(text, `body ${marker}`).not.toContain(marker);
      expect(lines.join("\n"), `log ${marker}`).not.toContain(marker);
    }
  });
});

// Issue #63: non-Error values. Each factory builds a fresh value; the markers must never surface.
const nonErrorValues: Record<string, () => unknown> = {
  string: () => "synthetic-private-marker",
  object: () => ({
    message: "synthetic-private-marker",
    // A pg-style unavailable SQLSTATE must not make the value a retryable 503.
    code: "57P01",
    constraint: "uq_synthetic_private",
  }),
  bigint: () => 9007199254740993n,
  bigintObject: () => ({ id: 9007199254740993n, note: "synthetic-private-marker" }),
  null: () => null,
  undefined: () => undefined,
};

function throwValue(value: unknown): never {
  throw value;
}

function nonErrorApp() {
  const lines: string[] = [];
  const logger = createLogger(
    { service: "API", environment: "test", actor_type: "GUEST" },
    (line) => {
      lines.push(line);
    },
  );
  const app = createApp({ webOrigin: WEB, ready: async () => true, logger });
  app.get("/api/v1/test/throw-value/:kind", (c) => {
    const make = nonErrorValues[c.req.param("kind")];
    if (!make) return c.json({ ok: true });
    return throwValue(make());
  });
  app.use("/api/v1/test/mw-throw/:kind", async (c, next) => {
    const make = nonErrorValues[c.req.param("kind")];
    if (make) throwValue(make());
    await next();
  });
  app.get("/api/v1/test/mw-throw/:kind", (c) => c.json({ ok: true }));
  return { app, lines };
}

async function expectInternalErrorEnvelope(path: string) {
  const { app, lines } = nonErrorApp();
  const response = await app.request(path, { headers: { Origin: WEB } });
  expect(response.status).toBe(500);
  const text = await response.text();
  const requestId = response.headers.get("X-Request-Id");
  expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
  expect(JSON.parse(text)).toEqual({
    error: {
      code: "INTERNAL_ERROR",
      message: "Request could not be completed.",
      request_id: requestId,
      retryable: false,
      details: null,
    },
  });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Strict-Transport-Security")).toBe(
    "max-age=63072000; includeSubDomains",
  );
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe(WEB);
  const headerLines: string[] = [];
  response.headers.forEach((value, name) => {
    headerLines.push(`${name}: ${value}`);
  });
  const headers = headerLines.join(NL);
  const logged = lines.join("\n");
  for (const marker of [...FORBIDDEN, "57P01"]) {
    expect(text, `body ${marker}`).not.toContain(marker);
    expect(headers, `headers ${marker}`).not.toContain(marker);
    expect(logged, `log ${marker}`).not.toContain(marker);
  }
  const completions = lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((record) => record.event_name === "http.request.completed");
  expect(completions).toHaveLength(1);
  expect(Object.keys(completions[0] ?? {}).sort()).toEqual([
    "actor_type",
    "duration_ms",
    "environment",
    "event_name",
    "http_method",
    "http_route",
    "http_status",
    "is_retry",
    "level",
    "request_id",
    "result",
    "schema_version",
    "service",
    "timestamp",
  ]);
  expect(completions[0]).toMatchObject({
    http_status: 500,
    level: "ERROR",
    result: "FAILED",
    request_id: requestId,
  });
}

describe("TC-SEC-ERR-003-001 a non-Error value thrown by a route answers the INTERNAL_ERROR envelope", () => {
  it.each(Object.keys(nonErrorValues))("%s", async (kind) => {
    await expectInternalErrorEnvelope(`/api/v1/test/throw-value/${kind}`);
  });
});

describe("TC-SEC-ERR-003-002 a non-Error value thrown by a middleware answers the INTERNAL_ERROR envelope", () => {
  it.each(Object.keys(nonErrorValues))("%s", async (kind) => {
    await expectInternalErrorEnvelope(`/api/v1/test/mw-throw/${kind}`);
  });
});
