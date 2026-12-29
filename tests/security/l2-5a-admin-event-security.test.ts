import { describe, expect, it } from "vitest";
import { adminEventRig, adminEventRow, KEY } from "../harness/api/admin-event-rig.ts";

// PR-L2-5a C1 (TC-API-ADM-CNT-002-008, G5): the security properties of API-ADM-CNT-002 (PATCH /api/v1/admin/event): the client
// is no authority (AR-AZ-002, TST-API-002), an error tells nothing of the database (SEC-API-020), the body and the raw
// Idempotency-Key never reach the log (OBS-AUD-006, TST-OBS-002) and markup is data, not sanitized by the API (SEC-WEB-018).
// createApp with a recording Event store; no database. Written before the route exists: each case fails until PR-L2-5a C4.
// Synthetic data only.

const MARKER = "synthetic-event-marker-body";
/** A time that nothing else in a request or a log line holds. */
const EXPECTED = "2031-07-08T09:10:11.987Z";

describe("TC-API-ADM-CNT-002-008 the Event PATCH trusts nothing from the client, leaks nothing and keeps markup as data (AR-AZ-002, TST-API-002, SEC-API-020, OBS-AUD-006, TST-OBS-002, SEC-WEB-018)", () => {
  it("TC-API-ADM-CNT-002-008 (a) an authority or identity field in the body is 400 and the store is never called", async () => {
    for (const field of [
      "profile_id",
      "role",
      "capability",
      "event_ref",
      "business_timezone",
      "state",
    ]) {
      const r = adminEventRig();
      const res = await r.patchEvent({ name: MARKER, [field]: "ADMINISTRATOR" });
      expect(res.status, field).toBe(400);
      expect(await res.text(), field).not.toContain(MARKER);
      expect(r.events.updateCalls, field).toEqual([]);
      expect(r.lines.join("\n"), field).not.toContain(MARKER);
    }
  });

  it("TC-API-ADM-CNT-002-008 (b) a failing store is 500 without SQLSTATE, SQL, Internal ID or stack, and the body and the raw key are not logged", async () => {
    const r = adminEventRig();
    r.events.setUpdate(() => {
      throw Object.assign(new Error(`UPDATE app.events failed: ${MARKER}`), {
        code: "23514",
        detail: "Failing row contains (41, synthetic)",
      });
    });
    const res = await r.patchEvent({ name: MARKER, expected_updated_at: EXPECTED });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toContain("INTERNAL_ERROR");
    for (const leak of ["23514", "app.events", "UPDATE ", "Failing row", "stack", MARKER])
      expect(text, leak).not.toContain(leak);
    const logs = r.lines.join("\n");
    expect(r.lines.length).toBeGreaterThan(0);
    expect(logs).not.toContain(MARKER);
    expect(logs).not.toContain(KEY);
    expect(logs).not.toContain("Failing row");
    expect(logs).not.toContain(EXPECTED);
  });

  it("TC-API-ADM-CNT-002-008 (c) markup reaches the store unchanged and comes back as a JSON string; a successful request logs neither the body nor the raw key", async () => {
    const markup = `<script>alert(1)</script> ${MARKER}`;
    const r = adminEventRig();
    r.events.setUpdate((input) => ({
      status: "updated",
      event: adminEventRow({ summary: input.changes.summary ?? null }),
    }));
    const res = await r.patchEvent({ summary: markup, expected_updated_at: EXPECTED });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toMatch(/^application\/json/);
    expect(r.events.updateCalls[0]?.changes).toEqual({ summary: markup });
    expect(((await res.json()) as { data: { summary: string } }).data.summary).toBe(markup);
    const logs = r.lines.join("\n");
    expect(logs).not.toContain(MARKER);
    expect(logs).not.toContain(KEY);
    expect(r.events.updateCalls[0]?.expectedUpdatedAt).toBe(EXPECTED);
    expect(logs).not.toContain(EXPECTED);
  });
});
