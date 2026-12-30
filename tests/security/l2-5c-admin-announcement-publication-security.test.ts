// PR-L2-5c-3 C1a (TC-API-ADM-CNT-013-201 and 013-202, G5): what the three Announcement publication commands (API-ADM-CNT-013
// publish, 014 archive, 016 restore-draft, POST /api/v1/admin/announcements/{announcement_ref}/{command}) accept and show,
// SPEC-110 §46, §46.1, §54, SPEC-140 SEC-API-012, SEC-AZ-009, SPEC-160 §36.3 / OBS-AUD-006, on createApp with a stub Principal
// source, a recording Announcement store and the in-memory rate limit (no database: this file also runs in the unit security
// project). The unchanged row on a real PostgreSQL is proved in tests/db/l2-5c-admin-announcement-publication-api.test.ts
// (013-101 (c) and 013-106). Written before the routes exist. Synthetic data only.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  type AnnouncementRig,
  type AnnouncementRowLike,
  announcementPath,
  announcementRig,
  announcementRow,
  KEY,
  mutationHeaders,
  PUBLICATION_COMMAND_CASES,
  publicationPath,
  ref,
  rolePrincipal,
} from "../harness/api/announcement-rig.ts";

const AT = "2026-12-02T00:00:01.456Z";
const TARGET = ref(0xc01);
const BODY = { expected_updated_at: AT };
const SECRET_TITLE = "synthetic-secret-title";
const SECRET_BODY = "synthetic-secret-body";

const errorOf = async (res: Response) =>
  ((await res.json()) as { error: { code: string; details: unknown } }).error;
const untouched = (r: AnnouncementRig, label: string) => {
  expect(r.announcements.publicationCalls, label).toEqual([]);
  expect(r.announcements.createCalls, label).toEqual([]);
  expect(r.announcements.updateCalls, label).toEqual([]);
  expect(r.stage3Keys(), label).toEqual([]);
};

describe("TC-API-ADM-CNT-013-201 the commands take expected_updated_at only, and no path deletes or goes from ARCHIVED to PUBLISHED directly (SEC-API-012, DB-FK-004, SPEC-110 §46.1 の1, §54)", () => {
  it("TC-API-ADM-CNT-013-201 state, target_state, published_at, updated_at, event_id and announcement_ref in a command body are 400 VALIDATION_FAILED; nothing is reached", async () => {
    for (const { command } of PUBLICATION_COMMAND_CASES)
      for (const [field, value] of [
        ["state", "PUBLISHED"],
        ["target_state", "PUBLISHED"],
        ["published_at", AT],
        ["updated_at", AT],
        ["event_id", "1"],
        ["announcement_ref", ref(0xc02)],
      ] as const) {
        const r = announcementRig();
        const label = `${command} ${field}`;
        const res = await r.publicationRequest(command, TARGET, { ...BODY, [field]: value });
        expect(res.status, label).toBe(400);
        expect(await errorOf(res), label).toMatchObject({
          code: "VALIDATION_FAILED",
          details: null,
        });
        untouched(r, label);
      }
  });

  it("TC-API-ADM-CNT-013-201 DELETE and PUT on the Announcement and command paths, and PATCH on a command path, are 405 METHOD_NOT_ALLOWED and reach nothing", async () => {
    const paths: [string, string[]][] = [
      [announcementPath(TARGET), ["DELETE", "PUT"]],
      ...PUBLICATION_COMMAND_CASES.map(({ command }): [string, string[]] => [
        publicationPath(command, TARGET),
        ["DELETE", "PUT", "PATCH"],
      ]),
    ];
    for (const [path, methods] of paths)
      for (const method of methods) {
        const r = announcementRig();
        const label = `${method} ${path}`;
        const res = await r.send(path, {
          method,
          headers: mutationHeaders(KEY),
          body: JSON.stringify(BODY),
        });
        expect(res.status, label).toBe(405);
        expect((await errorOf(res)).code, label).toBe("METHOD_NOT_ALLOWED");
        untouched(r, label);
      }
  });

  it("TC-API-ADM-CNT-013-201 there is no path that publishes an ARCHIVED Announcement directly, and the repository holds no DELETE statement", async () => {
    for (const name of ["unarchive", "republish", "restore", "restore-published", "delete"]) {
      const r = announcementRig();
      const res = await r.send(`${announcementPath(TARGET)}/${name}`, {
        method: "POST",
        headers: mutationHeaders(KEY),
        body: JSON.stringify(BODY),
      });
      expect(res.status, name).toBe(404);
      untouched(r, name);
    }
    const source = await readFile(
      new URL("../../packages/db/src/transactions/announcements.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/\bDELETE\s+FROM\b/i);
    // The statements above are only meaningful once the commands are mounted.
    const mounted = announcementRig();
    expect((await mounted.publicationRequest("publish", TARGET, BODY)).status).toBe(200);
  });
});

describe("TC-API-ADM-CNT-013-202 the Role is judged on every request, and no refusal or log shows a value of the row or the request (INV-010-08, SEC-AZ-009, SPEC-160 §36.3, SPEC-110 §46.1 の10, OBS-AUD-006)", () => {
  it("TC-API-ADM-CNT-013-202 the same token is 200 while its Principal is an Administrator and 403 on the next request after the Role is gone; the store is called once", async () => {
    for (const { command } of PUBLICATION_COMMAND_CASES) {
      let kind: "admin" | "no_role" = "admin";
      const r = announcementRig({ principal: () => rolePrincipal(kind) });
      expect((await r.publicationRequest(command, TARGET, BODY, `${KEY}-1`)).status, command).toBe(
        200,
      );
      kind = "no_role";
      const res = await r.publicationRequest(command, TARGET, BODY, `${KEY}-2`);
      expect(res.status, command).toBe(403);
      expect(r.announcements.publicationCalls, command).toHaveLength(1);
    }
  });

  it("TC-API-ADM-CNT-013-202 the answers 403, 404, 409 and 500 and the Application Log hold no title, body, expected_updated_at, Idempotency-Key or reference; 404 and 409 record no denial", async () => {
    const hidden = (): AnnouncementRowLike => {
      const { sortKey: _sortKey, ...row } = announcementRow(1, {
        announcementRef: TARGET,
        title: SECRET_TITLE,
        body: SECRET_BODY,
        updatedAt: "out-of-range",
      });
      return row;
    };
    const values = [SECRET_TITLE, SECRET_BODY, AT, KEY, TARGET];
    for (const { command } of PUBLICATION_COMMAND_CASES) {
      const outcomes = [
        ["403", () => announcementRig({ principal: () => rolePrincipal("staff_only") }), 403],
        ["404", () => announcementRig(), 404],
        ["409", () => announcementRig(), 409],
        ["500", () => announcementRig(), 500],
      ] as const;
      for (const [name, rig, status] of outcomes) {
        const r = rig();
        if (name === "404") r.announcements.setPublication({ status: "not_found" });
        if (name === "409") r.announcements.setPublication({ status: "state_conflict" });
        if (name === "500")
          r.announcements.setPublication({ status: "transitioned", announcement: hidden() });
        const label = `${command} ${name}`;
        const res = await r.publicationRequest(command, TARGET, BODY);
        expect(res.status, label).toBe(status);
        const text = await res.text();
        const logged = r.lines.join("\n");
        for (const value of values) {
          expect(text, `${label} ${value}`).not.toContain(value);
          expect(logged, `${label} ${value}`).not.toContain(value);
        }
        if (name !== "403") expect(r.denials.calls, label).toEqual([]);
      }
    }
  });
});
