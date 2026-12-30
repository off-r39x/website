// Issue #201 (UCR-110-033, SPEC-110 §13.1, §21, §61 Acceptance 76): a canonical JSON body is decoded as UTF-8 in
// fatal mode. A body with a byte sequence that is not valid UTF-8 is 400 MALFORMED_REQUEST on every Operation that
// mounts validateJson, and is never accepted with U+FFFD in place of the bytes: nothing past the guard is called and
// nothing is written. One leading BOM is skipped (the decision of the user, 2026-12-29); a second BOM is U+FEFF, which
// is not JSON whitespace. Valid multi-byte characters, including U+FFFD itself (EF BF BD), are accepted unchanged.
// The order 413 → 415 → 400 is pinned. Synthetic data only; the doubles are the recording stores of each rig.
import { describe, expect, it } from "vitest";
import { adminEventRig } from "../harness/api/admin-event-rig.ts";
import {
  type AnnouncementPublicationCommandLike,
  announcementRig,
  announcementRow,
} from "../harness/api/announcement-rig.ts";
import {
  ORDER_REF as CHECKOUT_ORDER_REF,
  checkoutRig,
} from "../harness/api/checkout-continuation-rig.ts";
import { entrySalesRig, OFFERING_REF } from "../harness/api/entry-sales-rig.ts";
import { type FaqPublicationCommandLike, faqRecord, faqRig } from "../harness/api/faq-rig.ts";
import {
  ORDER_REF as CANCEL_ORDER_REF,
  type createRecordingCancellationStore,
  orderCancelRig,
} from "../harness/api/order-cancel-rig.ts";
import { eligibilityRig } from "../harness/api/purchase-eligibility.ts";
import { purchaseStartRig } from "../harness/api/purchase-start-rig.ts";
import { ASSIGNMENT_REF, roleAssignmentRig } from "../harness/api/role-assignment-rig.ts";
import { errorOf, SUBJECT, selfProfileRig } from "../harness/api/self-profile.ts";
import { CREATED_LOGO_REF, sponsorLogoRig } from "../harness/api/sponsor-logo-admin-rig.ts";

const encoder = new TextEncoder();

/** The bytes of `template` with `bytes` put where the marker `@@` stands (the template itself is valid UTF-8). */
function withBytes(template: string, bytes: readonly number[]): Uint8Array<ArrayBuffer> {
  const [head = "", tail = ""] = template.split("@@");
  return Uint8Array.from([...encoder.encode(head), ...bytes, ...encoder.encode(tail)]);
}

/** Byte sequences that the WHATWG UTF-8 decoder rejects in fatal mode (and that Request.text() turns into U+FFFD). */
const INVALID: readonly [label: string, bytes: readonly number[]][] = [
  ["C3 28 (a lead byte without its continuation)", [0xc3, 0x28]],
  ["E3 81 (a three-byte character cut short)", [0xe3, 0x81]],
  ["F0 9F 98 (a four-byte character cut short)", [0xf0, 0x9f, 0x98]],
  ["C0 AF (an overlong '/')", [0xc0, 0xaf]],
  ["E0 80 AF (an overlong '/' in three bytes)", [0xe0, 0x80, 0xaf]],
  ["ED A0 80 (the UTF-8 form of the surrogate U+D800)", [0xed, 0xa0, 0x80]],
  ["F4 90 80 80 (above U+10FFFF)", [0xf4, 0x90, 0x80, 0x80]],
  ["80 (a lone continuation byte)", [0x80]],
  ["FF (a byte that never occurs in UTF-8)", [0xff]],
];

/** The names the order-cancel rig puts into its shared call order for the steps after the JSON guard. */
const CANCEL_STEPS: readonly string[] = [
  "store:owner-read",
  "store:context",
  "store:read-record",
  "store:record",
  "store:release",
  "port",
];

type Probe = {
  /** Sends the body to the Operation with the headers of a valid request. */
  send(body: Uint8Array<ArrayBuffer>): Promise<Response>;
  /** Asserts that nothing past the JSON guard was called (no read, no write, no Stage 3, no Provider). */
  untouched(label: string): void;
};

/** API-ADM-CNT-007 / 008 / 015 (PR-L2-5b-3): a U+FFFD replacement would give an unknown key, 400 VALIDATION_FAILED. */
async function faqCommandProbe(command: FaqPublicationCommandLike): Promise<Probe> {
  const r = faqRig();
  return {
    send: (body) => r.publicationRaw(command, faqRecord(1).faq_ref, body),
    untouched: (label) => {
      expect(r.faqs.publicationCalls, `${label} command`).toEqual([]);
      expect(r.faqs.createCalls, `${label} create`).toEqual([]);
      expect(r.faqs.updateCalls, `${label} update`).toEqual([]);
      expect(r.faqs.readCalls, `${label} read`).toEqual([]);
      expect(r.stage3Keys(), `${label} stage 3`).toEqual([]);
    },
  };
}

/** API-ADM-CNT-013 / 014 / 016 (PR-L2-5c-3): a U+FFFD replacement would give an unknown key, 400 VALIDATION_FAILED. */
async function announcementCommandProbe(
  command: AnnouncementPublicationCommandLike,
): Promise<Probe> {
  const r = announcementRig();
  return {
    send: (body) => r.publicationRaw(command, announcementRow(1).announcementRef, body),
    untouched: (label) => {
      expect(r.announcements.publicationCalls, `${label} command`).toEqual([]);
      expect(r.announcements.getCalls, `${label} read`).toEqual([]);
      expect(r.stage3Keys(), `${label} stage 3`).toEqual([]);
    },
  };
}

/**
 * Every Operation that mounts validateJson, with a body template whose `@@` lands either in a string value the schema
 * accepts (so that a U+FFFD replacement would have been stored) or, for a strict `{}` / typed body, in a key.
 */
const OPERATIONS: readonly [operation: string, template: string, probe: () => Promise<Probe>][] = [
  [
    "API-AUTH-004 PATCH /self/profile",
    '{"display_name":"a@@b"}',
    async () => {
      const r = selfProfileRig();
      return {
        send: (body) => r.patchRaw(body),
        untouched: (label) => {
          expect(r.store.reads, `${label} read`).toEqual([]);
          expect(r.store.updates, `${label} update`).toEqual([]);
        },
      };
    },
  ],
  [
    "API-AUTH-003 POST /self/profile/provision",
    '{"@@":1}',
    async () => {
      const r = selfProfileRig();
      return {
        send: (body) => r.provision(body),
        untouched: (label) => {
          expect(r.store.reads, `${label} read`).toEqual([]);
          expect(r.store.provisions, `${label} provision`).toEqual([]);
        },
      };
    },
  ],
  [
    "API-PUR-ELG-001 POST /self/purchases/eligibility",
    '{"items":[],"@@":1}',
    async () => {
      const r = eligibilityRig();
      return {
        send: (body) => r.postRaw(body),
        untouched: (label) => expect(r.store.calls, label).toEqual([]),
      };
    },
  ],
  [
    "API-PUR-ENTRY-001 POST /self/purchases/entry",
    '{"offering_ref":"00000000-0000-4000-8000-000000000011","quantity":1,"@@":1}',
    async () => {
      const r = purchaseStartRig();
      return {
        send: (body) => r.postRaw(body),
        untouched: (label) => {
          expect(r.eligibility.calls, `${label} pre-check`).toEqual([]);
          expect(r.resourceCalls(), `${label} stage 3`).toEqual([]);
          expect(r.entryStore.calls, `${label} repository`).toEqual([]);
          expect(r.checkout.calls, `${label} port`).toEqual([]);
        },
      };
    },
  ],
  [
    "API-PUR-CART-001 POST /self/purchases/cart",
    '{"items":[],"@@":1}',
    async () => {
      const r = purchaseStartRig();
      return {
        send: (body) => r.postCartRaw(body),
        untouched: (label) => {
          expect(r.eligibility.calls, `${label} pre-check`).toEqual([]);
          expect(r.resourceCalls(), `${label} stage 3`).toEqual([]);
          expect(r.cartStore.calls, `${label} cart repository`).toEqual([]);
          expect(r.entryStore.calls, `${label} entry repository`).toEqual([]);
          expect(r.checkout.calls, `${label} port`).toEqual([]);
        },
      };
    },
  ],
  [
    "API-ORD-002 POST /self/orders/{order_ref}/cancel",
    '{"@@":1}',
    async () => {
      const r = orderCancelRig();
      const store = r.store as ReturnType<typeof createRecordingCancellationStore>;
      return {
        send: (body) => r.cancelRaw(CANCEL_ORDER_REF, body),
        untouched: (label) => {
          // The shared call order holds the owner read, every cancellation store call and the port (and the rate limit).
          expect(
            r.order.filter((name) => CANCEL_STEPS.includes(name)),
            `${label} owner read, store and port`,
          ).toEqual([]);
          expect(store.sequence, `${label} store`).toEqual([]);
          expect(r.closer.calls, `${label} port`).toEqual([]);
          expect(r.resourceCalls(), `${label} stage 3`).toEqual([]);
        },
      };
    },
  ],
  [
    "API-CHK-001 POST /self/orders/{order_ref}/checkout",
    '{"@@":1}',
    async () => {
      const r = await checkoutRig();
      return {
        send: (body) => r.postRaw(CHECKOUT_ORDER_REF, body),
        untouched: (label) => {
          expect(r.attempts.prepare.calls, `${label} prepare`).toHaveLength(0);
          expect(r.attempts.record.calls, `${label} record`).toHaveLength(0);
          expect(r.attempts.bind.calls, `${label} bind`).toHaveLength(0);
          expect(r.noop.record.calls, `${label} noop`).toHaveLength(0);
          expect(r.creator.create.calls, `${label} creator`).toHaveLength(0);
          expect(r.lookup.lookups.calls, `${label} lookup`).toHaveLength(0);
          expect(r.trace, `${label} owner read`).not.toContain("owner-read");
          expect(r.resourceCalls(), `${label} stage 3`).toEqual([]);
        },
      };
    },
  ],
  [
    "API-ADM-ROL-002 POST /admin/role-assignments",
    '{"target_profile_ref":"00000000-0000-4000-8000-0000000008f1","role":"STAFF","@@":1}',
    async () => {
      const r = roleAssignmentRig();
      return {
        send: (body) => r.grantRaw(body),
        untouched: (label) => {
          expect(r.roles.sequence, `${label} store`).toEqual([]);
          expect(r.stage3Keys(), `${label} stage 3`).toEqual([]);
        },
      };
    },
  ],
  [
    "API-ADM-ROL-003 POST /admin/role-assignments/{ref}/deactivate",
    '{"@@":1}',
    async () => {
      const r = roleAssignmentRig();
      return {
        send: (body) => r.deactivateRaw(ASSIGNMENT_REF, body),
        untouched: (label) => {
          expect(r.roles.sequence, `${label} store`).toEqual([]);
          expect(r.stage3Keys(), `${label} stage 3`).toEqual([]);
        },
      };
    },
  ],
  [
    "API-ADM-CNT-002 PATCH /admin/event",
    '{"name":"a@@b"}',
    async () => {
      const r = adminEventRig();
      return {
        send: (body) => r.patchRaw(body),
        untouched: (label) => {
          expect(r.events.readCalls, `${label} read`).toEqual([]);
          expect(r.events.updateCalls, `${label} update`).toEqual([]);
          expect(r.eventStage3Count(), `${label} stage 3`).toBe(0);
        },
      };
    },
  ],
  [
    "API-ADM-CNT-005 POST /admin/faqs",
    '{"question":"a@@b","answer":"synthetic-faq-answer"}',
    async () => {
      const r = faqRig();
      return {
        send: (body) => r.createRaw(body),
        untouched: (label) => {
          expect(r.faqs.createCalls, `${label} create`).toEqual([]);
          expect(r.faqs.updateCalls, `${label} update`).toEqual([]);
          expect(r.faqs.readCalls, `${label} read`).toEqual([]);
          expect(r.stage3Keys(), `${label} stage 3`).toEqual([]);
        },
      };
    },
  ],
  [
    "API-ADM-CNT-006 PATCH /admin/faqs/{ref}",
    '{"question":"a@@b","expected_updated_at":"2026-12-04T00:00:00.001Z"}',
    async () => {
      const r = faqRig();
      return {
        send: (body) => r.updateRaw(faqRecord(1).faq_ref, body),
        untouched: (label) => {
          expect(r.faqs.createCalls, `${label} create`).toEqual([]);
          expect(r.faqs.updateCalls, `${label} update`).toEqual([]);
          expect(r.faqs.readCalls, `${label} read`).toEqual([]);
          expect(r.stage3Keys(), `${label} stage 3`).toEqual([]);
        },
      };
    },
  ],
  [
    "API-ADM-CNT-007 POST /admin/faqs/{ref}/publish",
    '{"expected_updated_at":"2026-12-04T00:00:00.001Z","a@@b":1}',
    () => faqCommandProbe("publish"),
  ],
  [
    "API-ADM-CNT-008 POST /admin/faqs/{ref}/archive",
    '{"expected_updated_at":"2026-12-04T00:00:00.001Z","a@@b":1}',
    () => faqCommandProbe("archive"),
  ],
  [
    "API-ADM-CNT-015 POST /admin/faqs/{ref}/restore-draft",
    '{"expected_updated_at":"2026-12-04T00:00:00.001Z","a@@b":1}',
    () => faqCommandProbe("restore-draft"),
  ],
  [
    "API-ADM-CNT-011 POST /admin/announcements",
    '{"title":"a@@b","body":"synthetic-announcement-body"}',
    async () => {
      const r = announcementRig();
      return {
        send: (body) => r.createRaw(body),
        untouched: (label) => {
          expect(r.announcements.createCalls, `${label} create`).toEqual([]);
          expect(r.announcements.updateCalls, `${label} update`).toEqual([]);
          expect(r.announcements.getCalls, `${label} read`).toEqual([]);
          expect(r.stage3Keys(), `${label} stage 3`).toEqual([]);
        },
      };
    },
  ],
  [
    "API-ADM-CNT-012 PATCH /admin/announcements/{ref}",
    '{"title":"a@@b","expected_updated_at":"2026-12-04T00:00:00.001Z"}',
    async () => {
      const r = announcementRig();
      return {
        send: (body) => r.updateRaw(announcementRow(1).announcementRef, body),
        untouched: (label) => {
          expect(r.announcements.createCalls, `${label} create`).toEqual([]);
          expect(r.announcements.updateCalls, `${label} update`).toEqual([]);
          expect(r.announcements.getCalls, `${label} read`).toEqual([]);
          expect(r.stage3Keys(), `${label} stage 3`).toEqual([]);
        },
      };
    },
  ],
  [
    "API-ADM-CNT-013 POST /admin/announcements/{ref}/publish",
    '{"expected_updated_at":"2026-12-04T00:00:00.001Z","a@@b":1}',
    () => announcementCommandProbe("publish"),
  ],
  [
    "API-ADM-CNT-014 POST /admin/announcements/{ref}/archive",
    '{"expected_updated_at":"2026-12-04T00:00:00.001Z","a@@b":1}',
    () => announcementCommandProbe("archive"),
  ],
  [
    "API-ADM-CNT-016 POST /admin/announcements/{ref}/restore-draft",
    '{"expected_updated_at":"2026-12-04T00:00:00.001Z","a@@b":1}',
    () => announcementCommandProbe("restore-draft"),
  ],
  [
    "API-ADM-CNT-019 POST /admin/sponsor-logos",
    '{"display_name":"a@@b","image_url":"https://logos.example.com/logo.png"}',
    async () => {
      const r = sponsorLogoRig();
      return {
        send: (body) => r.createLogo(body),
        untouched: (label) => {
          expect(r.logos.sequence, `${label} store`).toEqual([]);
          expect(r.stage3Keys(), `${label} stage 3`).toEqual([]);
        },
      };
    },
  ],
  [
    "API-ADM-CNT-020 PATCH /admin/sponsor-logos/{ref}",
    '{"display_name":"a@@b","expected_updated_at":"2026-12-04T00:00:00.001Z"}',
    async () => {
      const r = sponsorLogoRig();
      return {
        send: (body) => r.patchLogo(CREATED_LOGO_REF, body),
        untouched: (label) => {
          expect(r.logos.sequence, `${label} store`).toEqual([]);
          expect(r.stage3Keys(), `${label} stage 3`).toEqual([]);
        },
      };
    },
  ],
  [
    "API-ADM-ENT-SALES-003 PATCH /admin/entry-offerings/{offering_ref}",
    '{"name":"a@@b","expected_updated_at":"2026-12-04T00:00:00.001Z"}',
    async () => {
      const r = entrySalesRig();
      return {
        send: (body) => r.updateRaw(OFFERING_REF, body),
        untouched: (label) => {
          // Every store call (list, read, update with its claim and Audit, denial Audit) is in the sequence.
          expect(r.sales.sequence, `${label} store`).toEqual([]);
          expect(r.stage3Keys(), `${label} stage 3`).toEqual([]);
        },
      };
    },
  ],
  [
    "API-ADM-CNT-021 POST /admin/sponsor-logos/{ref}/publication",
    '{"action":"PUBLISH","expected_updated_at":"2026-12-04T00:00:00.001Z","a@@b":1}',
    async () => {
      const r = sponsorLogoRig();
      return {
        send: (body) => r.changeLogoPublication(CREATED_LOGO_REF, body),
        untouched: (label) => {
          expect(r.logos.sequence, `${label} store`).toEqual([]);
          expect(r.stage3Keys(), `${label} stage 3`).toEqual([]);
        },
      };
    },
  ],
];

describe("TC-SEC-API-015-001 a JSON body that is not valid UTF-8 is 400 MALFORMED_REQUEST on every canonical JSON Operation and nothing is written (UCR-110-033, SPEC-110 §13.1, §21, Acceptance 76, SEC-API-015, SEC-API-022)", () => {
  for (const [operation, template, probe] of OPERATIONS) {
    it(`TC-SEC-API-015-001 ${operation}: every invalid byte sequence is 400 MALFORMED_REQUEST (details null, no data), never U+FFFD; nothing past the guard is called`, async () => {
      for (const [label, bytes] of INVALID) {
        const p = await probe();
        const res = await p.send(withBytes(template, bytes));
        expect(res.status, label).toBe(400);
        const body = (await res.json()) as { error: { code: string; details: unknown } };
        expect(body.error, label).toMatchObject({ code: "MALFORMED_REQUEST", details: null });
        expect(body, label).not.toHaveProperty("data");
        p.untouched(label);
      }
    });
  }
});

describe("TC-SEC-API-015-002 valid UTF-8 is accepted unchanged, one leading BOM is skipped, and the order 413 → 415 → 400 holds (UCR-110-033, SPEC-110 §13 / §13.1, Acceptance 76)", () => {
  const BOM = [0xef, 0xbb, 0xbf];
  const patch = async (bytes: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) => {
    const r = selfProfileRig();
    const res = await r.patchRaw(bytes, headers);
    return { r, res };
  };

  it("TC-SEC-API-015-002 Japanese text, an emoji (a four-byte character), U+FFFD sent as EF BF BD and U+FEFF inside a string (not a BOM) are stored exactly as sent", async () => {
    for (const name of ["日本語の表示名", "a😀b", "a\uFFFDb", "a\uFEFFb"]) {
      const { r, res } = await patch(encoder.encode(JSON.stringify({ display_name: name })));
      expect(res.status, name).toBe(200);
      expect(r.store.updates, name).toEqual([[SUBJECT, name]]);
    }
  });

  it("TC-SEC-API-015-002 one leading BOM is skipped and the value is stored without U+FEFF; a second BOM is 400 MALFORMED_REQUEST with nothing written", async () => {
    const json = encoder.encode('{"display_name":"表示名"}');
    const once = await patch(Uint8Array.from([...BOM, ...json]));
    expect(once.res.status).toBe(200);
    expect(once.r.store.updates).toEqual([[SUBJECT, "表示名"]]);

    const twice = await patch(Uint8Array.from([...BOM, ...BOM, ...json]));
    expect(twice.res.status).toBe(400);
    expect((await errorOf(twice.res)).code).toBe("MALFORMED_REQUEST");
    expect(twice.r.store.updates).toEqual([]);
  });

  it("TC-SEC-API-015-002 application/json; charset=utf-8 decodes the same way: invalid bytes are 400 MALFORMED_REQUEST", async () => {
    const { r, res } = await patch(withBytes('{"display_name":"a@@b"}', [0xc3, 0x28]), {
      "Content-Type": "application/json; charset=utf-8",
    });
    expect(res.status).toBe(400);
    expect((await errorOf(res)).code).toBe("MALFORMED_REQUEST");
    expect(r.store.updates).toEqual([]);
  });

  it("TC-SEC-API-015-002 invalid bytes do not change the earlier answers: over 64 KiB is 413 and text/plain is 415", async () => {
    const big = withBytes(`{"display_name":"@@${"a".repeat(65536)}"}`, [0xff]);
    const tooLarge = await patch(big);
    expect(tooLarge.res.status).toBe(413);
    expect((await errorOf(tooLarge.res)).code).toBe("PAYLOAD_TOO_LARGE");
    expect(tooLarge.r.store.updates).toEqual([]);

    const plain = await patch(withBytes('{"display_name":"a@@b"}', [0xff]), {
      "Content-Type": "text/plain",
    });
    expect(plain.res.status).toBe(415);
    expect((await errorOf(plain.res)).code).toBe("UNSUPPORTED_MEDIA_TYPE");
    expect(plain.r.store.updates).toEqual([]);
  });
});
