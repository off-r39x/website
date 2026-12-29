// PR-L2-5c-2 C1 (TC-API-ADM-CNT-012-201 and 012-202, G5): what the two Announcement mutations (API-ADM-CNT-011, POST
// /api/v1/admin/announcements, and API-ADM-CNT-012, PATCH .../{announcement_ref}) accept and show, SPEC-110 §46, §46.1, §54,
// SPEC-140 SEC-API-012, SEC-WEB-017 / 018, SPEC-160 OBS-AUD-006, on createApp with a stub Principal source, a recording
// Announcement store and the in-memory rate limit (no database: this file also runs in the unit security project). The same
// cases against a real PostgreSQL (the stored row and the Audit Event) are in tests/db/l2-5c-admin-announcement-mutation-api
// .test.ts under the same Test Case IDs. Synthetic data only.

import { describe, expect, it } from "vitest";
import {
  announcementRig,
  createRecordingAnnouncementStore,
  detailData,
  KEY,
  ref,
} from "../harness/api/announcement-rig.ts";

const AT = "2026-12-02T00:00:01.456Z";
const TARGET = ref(0xc01);
const MARKUP = [
  '<script>alert("synthetic")</script>',
  "<img src=x onerror=alert(1)>",
  "[synthetic link](https://example.com/a)",
  "**bold** &amp; {{template}} <%= interpolation %>",
];
const TITLE = "<b>synthetic-markup-title</b> & more";
const BODY = MARKUP.join("\n");

describe("TC-API-ADM-CNT-012-201 markup and Markdown are stored and returned as the same JSON strings, and no title or body reaches a log (SEC-WEB-017, SEC-WEB-018, OBS-AUD-006)", () => {
  it("TC-API-ADM-CNT-012-201 a create and an update hand the store the text unchanged, answer it as a JSON string and log no part of it", async () => {
    const store = createRecordingAnnouncementStore();
    const r = announcementRig({ store });
    const created = await r.createRequest({ title: TITLE, body: BODY });
    expect(created.status).toBe(201);
    expect(created.headers.get("Content-Type")).toContain("application/json");
    const data = ((await created.json()) as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({ title: TITLE, body: BODY });
    expect(store.createCalls[0]).toMatchObject({ title: TITLE, body: BODY });

    const updated = await r.updateRequest(
      TARGET,
      { title: TITLE, body: BODY, expected_updated_at: AT },
      `${KEY}-update`,
    );
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as { data: unknown }).data).toMatchObject({
      title: TITLE,
      body: BODY,
    });
    expect(store.updateCalls[0]?.changes).toEqual({ title: TITLE, body: BODY });

    const logged = JSON.stringify(r.records);
    for (const value of [TITLE, ...MARKUP, "synthetic-markup-title"])
      expect(logged, value).not.toContain(value);
  });

  it("TC-API-ADM-CNT-012-201 a failed create or update answers without the title and the body it was sent", async () => {
    for (const status of ["stored_value_invalid", "unavailable"] as const) {
      const r = announcementRig();
      r.announcements.setCreate({ status });
      r.announcements.setUpdate({ status });
      for (const res of [
        await r.createRequest({ title: TITLE, body: BODY }),
        await r.updateRequest(TARGET, { title: TITLE, body: BODY, expected_updated_at: AT }),
      ]) {
        const text = await res.text();
        for (const value of [TITLE, ...MARKUP]) expect(text, status).not.toContain(value);
      }
      const logged = JSON.stringify(r.records);
      for (const value of [TITLE, ...MARKUP]) expect(logged, status).not.toContain(value);
    }
  });
});

describe("TC-API-ADM-CNT-012-202 a field the administrator may not set is refused and nothing reaches the store (SEC-API-012)", () => {
  const FORBIDDEN: [string, unknown][] = [
    ["state", "PUBLISHED"],
    ["published_at", AT],
    ["event_id", "1"],
    ["announcement_ref", ref(0xc02)],
    ["updated_at", AT],
    ["created_at", AT],
    ["id", 1],
  ];

  it("TC-API-ADM-CNT-012-202 state, published_at, event_id and the other server fields are 400 VALIDATION_FAILED in a create and in an update; the store is not called and no Stage 3 counter is written", async () => {
    for (const [field, value] of FORBIDDEN) {
      const r = announcementRig();
      for (const res of [
        await r.createRequest({ title: "synthetic-title", body: "synthetic-body", [field]: value }),
        await r.updateRequest(TARGET, {
          title: "synthetic-title",
          expected_updated_at: AT,
          [field]: value,
        }),
      ]) {
        expect(res.status, field).toBe(400);
        const body = (await res.json()) as { error: Record<string, unknown>; data?: unknown };
        expect(body.error, field).toMatchObject({ code: "VALIDATION_FAILED", details: null });
        expect(body, field).not.toHaveProperty("data");
      }
      expect(r.announcements.createCalls, field).toEqual([]);
      expect(r.announcements.updateCalls, field).toEqual([]);
      expect(r.stage3Keys(), field).toEqual([]);
    }
  });

  it("TC-API-ADM-CNT-012-202 the answer of a success has the six keys only, never a server identifier", async () => {
    const r = announcementRig();
    const res = await r.updateRequest(TARGET, {
      title: "synthetic-title",
      expected_updated_at: AT,
    });
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: Record<string, unknown> }).data;
    expect(Object.keys(data).sort()).toEqual(
      Object.keys(
        detailData({
          announcementRef: TARGET,
          title: "",
          body: "",
          state: "DRAFT",
          publishedAt: null,
          updatedAt: AT,
        }),
      ).sort(),
    );
  });
});
