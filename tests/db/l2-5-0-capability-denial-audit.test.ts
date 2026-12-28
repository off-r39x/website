import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as dbPackage from "../../packages/db/src/index.ts";
import { startCommitAcknowledgementDropProxy } from "../harness/db/commit-proxy.ts";
import { prepareFoundationDatabase } from "../harness/db/foundation.ts";
import { roleAuditRows } from "../harness/db/role-assignment-fixtures.ts";

// PR-L2-5-0 C1 (TC-SPEC-160-36-3-001, G3 on a real PostgreSQL 17): the Capability denial Audit Event of the public content
// administration (H3-db, SPEC-160 §36.3 / §37 / §34, OBS-AUD-004 / OBS-AUD-006, SPEC-140 SEC-AZ-009; SPEC-110 §46.1 の 10):
// `createCapabilityDenialRepository(pool).recordCapabilityDenial(input)` run as app_api_runtime (verified TLS) writes one
// PRIVILEGED_OPERATION_DENIED row in its own short transaction: the Actor, the Operation and the Capability of the input, no effective
// role (no Role authorized anything), the target type PUBLIC_CONTENT and a target reference only when one is given, precondition
// FAILED, result REJECTED, failure class SECURITY_FAILURE, reason CAPABILITY_DENIED, no before / after state, no changed field, an
// empty summary and no transport fingerprint: no body, text or Email can be in the row. A failure is a result, never a throw:
// `unexpected` when the writer refuses the input or the database refuses the INSERT (42501), `temporary` when the database is
// unreachable or the answer of the COMMIT is lost; no failed attempt leaves a row (a lost COMMIT answer was committed).
// The faults are injected on the database side only (a REVOKE, a closed port, the commit-acknowledgement proxy); production has no
// hook. Needs TEST_DATABASE_URL and TEST_DATABASE_CA; it fails (it does not skip) without them. Synthetic data only.
// Written before packages/db/src/transactions/capability-denials.ts exists, so each case fails until PR-L2-5-0 C3.

const url = process.env.TEST_DATABASE_URL;
const caPath = process.env.TEST_DATABASE_CA;
if (!url || !caPath) throw new Error("Real PG17 requires TEST_DATABASE_URL and TEST_DATABASE_CA");

vi.setConfig({ testTimeout: 60000 });

const ACTOR_REF = "00000000-0000-4000-8000-0000000005d1";
const TARGET_REF = "00000000-0000-4000-8000-0000000005f1";

let admin: Client;
let runtime: ReturnType<typeof dbPackage.createDatabase>;

beforeAll(async () => {
  admin = new Client({ connectionString: url });
  await admin.connect();
  await prepareFoundationDatabase(admin);
  const ca = await readFile(caPath as string, "utf8");
  const runtimeUrl = new URL(url as string);
  runtimeUrl.username = "app_api_runtime";
  runtimeUrl.password = "";
  runtimeUrl.search = "";
  runtime = dbPackage.createDatabase({
    connectionString: runtimeUrl.href,
    environment: "test",
    service: "api",
    ca,
  });
});
afterAll(async () => {
  await runtime?.close();
  await admin?.end();
});
beforeEach(async () => {
  await admin.query("DELETE FROM app.audit_events");
});

const input = (overrides: Record<string, unknown> = {}) => ({
  operationId: "API-ADM-CNT-007",
  capability: "public_content.manage",
  requestId: randomUUID(),
  operationExecutionId: randomUUID(),
  actorType: "STAFF" as const,
  actorProfileRef: ACTOR_REF,
  targetType: "PUBLIC_CONTENT" as const,
  targetRef: null as string | null,
  ...overrides,
});
const auditCount = async (): Promise<number> =>
  (await admin.query("SELECT count(*)::int AS n FROM app.audit_events")).rows[0].n as number;
const repositoryOn = (pool: Pool) => dbPackage.createCapabilityDenialRepository(pool);
const privilegeBack = async (): Promise<boolean> =>
  (
    await admin.query(
      "SELECT has_table_privilege('app_api_runtime', 'app.audit_events', 'INSERT') AS allowed",
    )
  ).rows[0].allowed as boolean;

describe("TC-SPEC-160-36-3-001 the Capability denial of the public content administration is written as one PRIVILEGED_OPERATION_DENIED Audit Event that carries no content (SPEC-160 §36.3, §37, §34, OBS-AUD-004, OBS-AUD-006, SEC-AZ-009)", () => {
  it("TC-SPEC-160-36-3-001 (a) a denial of a Staff Actor with no target is written: every column of the row is the value the contract fixes, and the Actor, Operation, Capability, request and execution are the input's", async () => {
    const given = input();
    await expect(repositoryOn(runtime.pool).recordCapabilityDenial(given)).resolves.toEqual({
      status: "written",
    });
    const rows = await roleAuditRows(admin, ["API-ADM-CNT-007"]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      audit_event_type: "PRIVILEGED_OPERATION_DENIED",
      audit_result: "REJECTED",
      precondition_result: "FAILED",
      actor_type: "STAFF",
      actor_ref: ACTOR_REF,
      effective_role: null,
      capability: "public_content.manage",
      operation_id: "API-ADM-CNT-007",
      operation_execution_id: given.operationExecutionId,
      request_id: given.requestId,
      target_type: "PUBLIC_CONTENT",
      target_ref: null,
      reason_code: "CAPABILITY_DENIED",
      failure_class: "SECURITY_FAILURE",
      before_state: null,
      after_state: null,
      changed_fields: [],
      safe_change_summary: {},
      transport_idempotency_fp: null,
      times_equal: true,
    });
    expect(await auditCount()).toBe(1);
  });

  it("TC-SPEC-160-36-3-001 (b) a Principal with no Role is recorded as AUTHENTICATED_USER, and a target reference the route supplied is the row's target_ref; the Operation of each of the guarded routes is accepted", async () => {
    const repository = repositoryOn(runtime.pool);
    const plain = input({ actorType: "AUTHENTICATED_USER", targetRef: TARGET_REF });
    await expect(repository.recordCapabilityDenial(plain)).resolves.toEqual({ status: "written" });
    for (const operationId of [
      "API-ADM-CNT-002",
      "API-ADM-CNT-003",
      "API-ADM-CNT-016",
      "API-ADM-CNT-021",
    ])
      await expect(repository.recordCapabilityDenial(input({ operationId }))).resolves.toEqual({
        status: "written",
      });
    const rows = await roleAuditRows(admin, [
      "API-ADM-CNT-002",
      "API-ADM-CNT-003",
      "API-ADM-CNT-007",
      "API-ADM-CNT-016",
      "API-ADM-CNT-021",
    ]);
    expect(rows).toHaveLength(5);
    const first = rows.find((row) => row.operation_id === "API-ADM-CNT-007");
    expect(first).toMatchObject({
      actor_type: "AUTHENTICATED_USER",
      actor_ref: ACTOR_REF,
      target_type: "PUBLIC_CONTENT",
      target_ref: TARGET_REF,
      audit_result: "REJECTED",
    });
    for (const row of rows) {
      expect(row.audit_event_type).toBe("PRIVILEGED_OPERATION_DENIED");
      expect(row.capability).toBe("public_content.manage");
    }
  });

  it("TC-SPEC-160-36-3-001 (c) no content is in the row: the JSON of every written row holds no e-mail address and none of the text a request could carry, and the row has no before / after state, no changed field and an empty summary", async () => {
    await repositoryOn(runtime.pool).recordCapabilityDenial(input({ targetRef: TARGET_REF }));
    await repositoryOn(runtime.pool).recordCapabilityDenial(
      input({ actorType: "AUTHENTICATED_USER" }),
    );
    const text = (
      await admin.query("SELECT string_agg(to_jsonb(a)::text, ' ') AS t FROM app.audit_events a")
    ).rows[0].t as string;
    expect(text).not.toContain("@");
    for (const marker of [
      "synthetic-question",
      "synthetic-answer",
      "expected_updated_at",
      "Idempotency",
    ])
      expect(text).not.toContain(marker);
    const rows = await roleAuditRows(admin, ["API-ADM-CNT-007"]);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.before_state).toBeNull();
      expect(row.after_state).toBeNull();
      expect(row.changed_fields).toEqual([]);
      expect(row.safe_change_summary).toEqual({});
      expect(row.transport_idempotency_fp).toBeNull();
    }
  });

  it("TC-SPEC-160-36-3-001 (d) an input the writer refuses (an Operation ID that is not in the form of an Operation ID, a request or execution id that is not a UUID, an Actor reference that is empty or an e-mail address, a Capability outside the Capability form) answers failed / unexpected, throws nothing and leaves no row", async () => {
    const repository = repositoryOn(runtime.pool);
    for (const bad of [
      { operationId: "not-an-operation" },
      { operationId: "api-adm-cnt-007" },
      { operationId: "API-ADM-CNT-007 " },
      { operationId: "" },
      { requestId: "not-a-uuid" },
      { operationExecutionId: "not-a-uuid" },
      { actorProfileRef: "" },
      { actorProfileRef: "profile@example.test" },
      { capability: "Public Content" },
    ]) {
      await expect(
        repository.recordCapabilityDenial(input(bad)),
        JSON.stringify(bad),
      ).resolves.toEqual({
        status: "failed",
        failure: "unexpected",
      });
    }
    expect(await auditCount()).toBe(0);
  });

  it("TC-SPEC-160-36-3-001 (e) with INSERT on app.audit_events taken from the runtime role the database refuses with 42501: failed / unexpected, no row; once the privilege is back the same denial is written", async () => {
    await admin.query("REVOKE INSERT ON app.audit_events FROM app_api_runtime");
    try {
      expect(await privilegeBack()).toBe(false);
      await expect(repositoryOn(runtime.pool).recordCapabilityDenial(input())).resolves.toEqual({
        status: "failed",
        failure: "unexpected",
      });
      expect(await auditCount()).toBe(0);
    } finally {
      await admin.query("GRANT INSERT ON app.audit_events TO app_api_runtime");
    }
    expect(await privilegeBack()).toBe(true);
    await expect(repositoryOn(runtime.pool).recordCapabilityDenial(input())).resolves.toEqual({
      status: "written",
    });
    expect(await auditCount()).toBe(1);
  });

  it("TC-SPEC-160-36-3-001 (f) a database that cannot be reached (a pool on a closed loopback port; no SQLSTATE) is failed / temporary, throws nothing and leaves no row", async () => {
    const port = await new Promise<number>((resolve) => {
      const server = createServer();
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const free = typeof address === "object" && address ? address.port : 0;
        server.close(() => resolve(free));
      });
    });
    const closed = new Pool({
      host: "127.0.0.1",
      port,
      user: "app_api_runtime",
      database: "synthetic",
      connectionTimeoutMillis: 500,
    });
    closed.on("error", () => undefined);
    try {
      await expect(repositoryOn(closed).recordCapabilityDenial(input())).resolves.toEqual({
        status: "failed",
        failure: "temporary",
      });
    } finally {
      await closed.end();
    }
    expect(await auditCount()).toBe(0);
  });

  it("TC-SPEC-160-36-3-001 (g) a lost COMMIT answer (the commit-acknowledgement proxy) is failed / temporary and not a throw; the row was committed before the answer was lost", async () => {
    const target = new URL(url as string);
    target.username = "app_api_runtime";
    target.password = "";
    const proxy = await startCommitAcknowledgementDropProxy(target, { mode: "drop_ack" });
    const lossy = new Pool({ connectionString: proxy.url, ssl: false, max: 1 });
    lossy.on("error", () => undefined);
    try {
      await expect(repositoryOn(lossy).recordCapabilityDenial(input())).resolves.toEqual({
        status: "failed",
        failure: "temporary",
      });
      expect(proxy.didDrop()).toBe(true);
    } finally {
      await lossy.end();
      await proxy.close();
    }
    expect(await auditCount()).toBe(1);
  });
});
