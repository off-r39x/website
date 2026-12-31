import * as reviewCasePort from "@off-r39x/application/review-case";
import {
  type KaraokeReservationId,
  type OrderId,
  type PaymentBindingId,
  REVIEW_REASON_CODES,
  type ReviewCaseDetails,
  type ReviewCaseOpenInput,
  reviewCaseOpenInputSchema,
} from "@off-r39x/application/review-case";
import { describe, expect, expectTypeOf, it } from "vitest";
import { openConsistencyReviewCase } from "../../../packages/db/src/consistency-review-cases.ts";

// PR-S0-5 C1: port contract tests for the Consistency Review open input (SPEC-150 §43-§44,
// SPEC-100 §43, SPEC-120 §43.1). They prove the shape of the input type only. They do NOT prove
// the CHECK / UNIQUE constraints, the INSERT, or deduplication on a real PostgreSQL (TST-UNT-001;
// PR-L1-1c).
//
// Scope decision D-4 (approved 2026-11-18): the dedupe_key derivation and its parts are NOT part
// of this PR (SPEC-150 REL-REC-007 leaves primary_entity_type and cause_discriminator undefined).
// The open input is { reasonCode, targets, details }; a dedupe key must not be accepted from
// callers here. PR-L1-1c (plan U-2, UCR-100-004) adds the AUTH_PROFILE_RELATION_INCONSISTENT shape
// { reasonCode, authSubject, epoch }: REL-REC-016 fixes its dedupe key from those two values, so the
// caller still supplies no key.
//
// All values are synthetic. Email-looking strings use the reserved example.com domain and appear
// only as inputs that must be rejected (TST-EML-001).

// SPEC-150 §43 canonical reason codes.
const SPEC_150_REASON_CODES = [
  "AUTH_PROFILE_RELATION_INCONSISTENT",
  "ROLE_ADMIN_SET_INCONSISTENT",
  "PAY_CHECKOUT_RESULT_UNRESOLVED",
  "PAY_BINDING_INCONSISTENT",
  "PAY_CONFIRMATION_INCONSISTENT",
  "PAY_LATE_SUCCESS_RESOURCE_REUSED",
  "REFUND_RESULT_UNRESOLVED",
  "REFUND_DOMAIN_CANCELLATION_INCOMPLETE",
  "WEBHOOK_CORRELATION_UNRESOLVED",
  "ENT_OFFERING_COUNTER_INCONSISTENT",
  "TQR_TOKEN_CORRELATION_INCONSISTENT",
  "TQR_KEY_MIGRATION_FAILED",
  "TQR_CHECKIN_STATE_INCONSISTENT",
  "KRK_HOLD_SLOT_INCONSISTENT",
  "KRK_RESERVATION_TICKET_INCONSISTENT",
  "GDS_INVENTORY_COUNTER_INCONSISTENT",
  "GDS_HANDOFF_STATE_INCONSISTENT",
  "EML_NOTIFICATION_CAUSE_INCONSISTENT",
  "EML_PROVIDER_RESULT_UNRESOLVED",
  "EML_RECIPIENT_RELATION_INCONSISTENT",
  "EML_RENDER_CONTEXT_INVALID",
  "EML_WEBHOOK_UNMATCHED",
  "SECURITY_KEY_VERSION_INCONSISTENT",
] as const;

// SPEC-110 §48.3.8 reason_category enum, written out separately from the list above so that a
// drift between the two owners is visible.
const SPEC_110_REASON_CATEGORIES = [
  "AUTH_PROFILE_RELATION_INCONSISTENT",
  "ROLE_ADMIN_SET_INCONSISTENT",
  "PAY_CHECKOUT_RESULT_UNRESOLVED",
  "PAY_BINDING_INCONSISTENT",
  "PAY_CONFIRMATION_INCONSISTENT",
  "PAY_LATE_SUCCESS_RESOURCE_REUSED",
  "REFUND_RESULT_UNRESOLVED",
  "REFUND_DOMAIN_CANCELLATION_INCOMPLETE",
  "WEBHOOK_CORRELATION_UNRESOLVED",
  "ENT_OFFERING_COUNTER_INCONSISTENT",
  "TQR_TOKEN_CORRELATION_INCONSISTENT",
  "TQR_KEY_MIGRATION_FAILED",
  "TQR_CHECKIN_STATE_INCONSISTENT",
  "KRK_HOLD_SLOT_INCONSISTENT",
  "KRK_RESERVATION_TICKET_INCONSISTENT",
  "GDS_INVENTORY_COUNTER_INCONSISTENT",
  "GDS_HANDOFF_STATE_INCONSISTENT",
  "EML_NOTIFICATION_CAUSE_INCONSISTENT",
  "EML_PROVIDER_RESULT_UNRESOLVED",
  "EML_RECIPIENT_RELATION_INCONSISTENT",
  "EML_RENDER_CONTEXT_INVALID",
  "EML_WEBHOOK_UNMATCHED",
  "SECURITY_KEY_VERSION_INCONSISTENT",
] as const;

// SPEC-100 §43: the ten target FK columns, in camelCase as the port property names.
const TARGET_KEYS = [
  "orderId",
  "checkoutAttemptId",
  "paymentBindingId",
  "refundRecordId",
  "karaokeSlotId",
  "karaokeHoldId",
  "karaokeReservationId",
  "entryTicketId",
  "karaokeTicketId",
  "goodsOrderItemId",
] as const;

// SPEC-120 §43.1: Email consistency reasons use source_order_id / source_reservation_id only.
const EML_REASON_CODES = SPEC_150_REASON_CODES.filter((code) => code.startsWith("EML_"));
const NON_EML_REASON_CODES = SPEC_150_REASON_CODES.filter((code) => !code.startsWith("EML_"));

const SYNTHETIC_UUID = "00000000-0000-4000-8000-000000000001";
const UPPER_UUID = "0000000A-0000-4000-8000-00000000000B";
const SYNTHETIC_QR = `r39x1.ent.${"A".repeat(43)}`;

function openInput(overrides: Record<string, unknown> = {}) {
  return {
    reasonCode: "PAY_BINDING_INCONSISTENT",
    targets: { orderId: 1n },
    details: {},
    ...overrides,
  };
}

// UCR-100-004 (SPEC-100 §43, SPEC-150 REL-AUTH-009 / REL-REC-016): the Case of a broken Business Profile
// relation names the Auth Subject, which has no Business Profile row to refer to.
const AUTH_REASON = "AUTH_PROFILE_RELATION_INCONSISTENT";
const FK_REASON_CODES = SPEC_150_REASON_CODES.filter((code) => code !== AUTH_REASON);

function authInput(overrides: Record<string, unknown> = {}) {
  return { reasonCode: AUTH_REASON, authSubject: SYNTHETIC_UUID, epoch: 1, ...overrides };
}

function accepts(input: unknown): boolean {
  return reviewCaseOpenInputSchema.safeParse(input).success;
}

function acceptsTargets(reasonCode: string, targets: unknown): boolean {
  return accepts(openInput({ reasonCode, targets }));
}

function acceptsDetails(details: unknown): boolean {
  return accepts(openInput({ details }));
}

describe("TC-REVIEW-PORT-001 reason codes equal the SPEC-150 §43 canonical set [REL-REC-006]", () => {
  it("the canonical lists of SPEC-150 §43 and SPEC-110 §48.3.8 agree", () => {
    expect(SPEC_150_REASON_CODES).toHaveLength(23);
    expect([...SPEC_110_REASON_CATEGORIES].sort()).toEqual([...SPEC_150_REASON_CODES].sort());
  });

  it("REVIEW_REASON_CODES is exactly the 23 canonical codes without duplicates", () => {
    expect(new Set(REVIEW_REASON_CODES).size).toBe(REVIEW_REASON_CODES.length);
    expect([...REVIEW_REASON_CODES].sort()).toEqual([...SPEC_150_REASON_CODES].sort());
    expect([...REVIEW_REASON_CODES].sort()).toEqual([...SPEC_110_REASON_CATEGORIES].sort());
  });

  // UCR-100-004 / SPEC-100 §43: AUTH_PROFILE_RELATION_INCONSISTENT takes auth_subject, not a target FK
  // (TC-REVIEW-PORT-005), so it is the one canonical code that has no { targets } shape.
  for (const code of FK_REASON_CODES) {
    it(`accepts ${code} with a valid target`, () => {
      expect(accepts(openInput({ reasonCode: code, targets: { orderId: 1n } }))).toBe(true);
    });
  }

  it(`accepts ${AUTH_REASON} in its auth subject shape`, () => {
    expect(accepts(authInput())).toBe(true);
  });

  for (const code of [
    "EMAIL_PROVIDER_RESULT_UNRESOLVED",
    "pay_binding_inconsistent",
    "PAY_BINDING_INCONSISTENT ",
    "UNKNOWN_REASON",
    "",
  ]) {
    it(`rejects the non-canonical reason code ${JSON.stringify(code)}`, () => {
      expect(accepts(openInput({ reasonCode: code }))).toBe(false);
    });
  }

  it("rejects a non-string reason code and a missing reasonCode", () => {
    for (const reasonCode of [1, null, undefined, ["PAY_BINDING_INCONSISTENT"]]) {
      expect(accepts(openInput({ reasonCode }))).toBe(false);
    }
    const { reasonCode: _omitted, ...rest } = openInput();
    expect(accepts(rest)).toBe(false);
  });
});

describe("TC-REVIEW-PORT-002 targets follow SPEC-100 §43 and SPEC-120 §43.1", () => {
  it("lists exactly the ten SPEC-100 §43 target columns", () => {
    expect(TARGET_KEYS).toHaveLength(10);
    expect(EML_REASON_CODES).toHaveLength(5);
    expect(NON_EML_REASON_CODES).toHaveLength(18);
  });

  for (const key of TARGET_KEYS) {
    it(`accepts a non-EML reason with only ${key}`, () => {
      expect(acceptsTargets("PAY_BINDING_INCONSISTENT", { [key]: 7n })).toBe(true);
    });
  }

  it("accepts several targets at once for a non-EML reason", () => {
    expect(
      acceptsTargets("PAY_BINDING_INCONSISTENT", {
        orderId: 1n,
        checkoutAttemptId: 2n,
        paymentBindingId: 3n,
        refundRecordId: 4n,
        karaokeSlotId: 5n,
        karaokeHoldId: 6n,
        karaokeReservationId: 7n,
        entryTicketId: 8n,
        karaokeTicketId: 9n,
        goodsOrderItemId: 10n,
      }),
    ).toBe(true);
  });

  for (const code of SPEC_150_REASON_CODES) {
    it(`${code} rejects an empty targets object (at least one FK, SPEC-100 §43 CHECK)`, () => {
      expect(acceptsTargets(code, {})).toBe(false);
    });
  }

  it("rejects targets whose every value is undefined or null", () => {
    expect(acceptsTargets("PAY_BINDING_INCONSISTENT", { orderId: undefined })).toBe(false);
    expect(acceptsTargets("PAY_BINDING_INCONSISTENT", { orderId: null })).toBe(false);
  });

  it("rejects a missing targets item", () => {
    const { targets: _omitted, ...rest } = openInput();
    expect(accepts(rest)).toBe(false);
  });

  it("rejects unknown target keys, including a Notification Request (SPEC-120 §43.1)", () => {
    for (const extra of [
      { notificationRequestId: 1n },
      { emailDeliveryJobId: 1n },
      { order_id: 1n },
      { businessProfileId: 1n },
      { customerEmail: "user@example.com" },
    ]) {
      expect(acceptsTargets("PAY_BINDING_INCONSISTENT", { orderId: 1n, ...extra })).toBe(false);
      expect(acceptsTargets("PAY_BINDING_INCONSISTENT", extra)).toBe(false);
    }
  });

  // Every one of the ten SPEC-100 §43 columns is a positive bigint: a number, zero, a negative
  // value and a numeric string are each rejected for a non-EML reason code.
  for (const key of TARGET_KEYS) {
    for (const bad of [1, 0n, -1n, "1"]) {
      it(`${key} rejects ${String(bad)} (${typeof bad}) for a non-EML reason`, () => {
        expect(acceptsTargets("PAY_BINDING_INCONSISTENT", { [key]: bad })).toBe(false);
        expect(acceptsTargets("PAY_BINDING_INCONSISTENT", { orderId: 1n, [key]: bad })).toBe(false);
      });
    }
    it(`${key} accepts a positive bigint for a non-EML reason`, () => {
      expect(acceptsTargets("PAY_BINDING_INCONSISTENT", { [key]: 1n })).toBe(true);
    });
  }

  for (const key of ["orderId", "karaokeReservationId"]) {
    for (const bad of [1, 0n, -1n, "1", 1.5, SYNTHETIC_UUID]) {
      it(`rejects ${key}=${String(bad)} (${typeof bad}); internal ids are positive bigint only`, () => {
        expect(acceptsTargets("PAY_BINDING_INCONSISTENT", { [key]: bad })).toBe(false);
      });
    }
  }

  // PostgreSQL bigint is signed 64-bit (SPEC-100 §7.1): the upper bound is accepted and the next
  // value is rejected for every one of the ten target columns.
  for (const key of TARGET_KEYS) {
    it(`${key} accepts the bigint upper bound and rejects the value above it`, () => {
      expect(acceptsTargets("PAY_BINDING_INCONSISTENT", { [key]: 9223372036854775807n })).toBe(
        true,
      );
      expect(acceptsTargets("PAY_BINDING_INCONSISTENT", { [key]: 9223372036854775808n })).toBe(
        false,
      );
    });
  }

  // An explicit undefined means "no target". The parsed output must not keep the key, so a caller
  // that inspects Object.keys or `in` sees only real targets (and the EML_* public type, which
  // forbids the other keys, stays true of the output).
  describe("an explicitly undefined target is dropped from the parsed output", () => {
    const keysOf = (reasonCode: string, targets: unknown) => {
      const parsed = reviewCaseOpenInputSchema.safeParse(openInput({ reasonCode, targets }));
      return parsed.success && "targets" in parsed.data
        ? Object.keys(parsed.data.targets).sort()
        : null;
    };
    for (const code of ["EML_RENDER_CONTEXT_INVALID", "PAY_BINDING_INCONSISTENT"]) {
      it(`${code} keeps only the real targets`, () => {
        expect(keysOf(code, { orderId: 1n, paymentBindingId: undefined })).toEqual(["orderId"]);
        expect(keysOf(code, { orderId: undefined, karaokeReservationId: 2n })).toEqual([
          "karaokeReservationId",
        ]);
      });
    }
  });

  for (const code of EML_REASON_CODES) {
    describe(code, () => {
      it("accepts orderId only, karaokeReservationId only, and both", () => {
        expect(acceptsTargets(code, { orderId: 1n })).toBe(true);
        expect(acceptsTargets(code, { karaokeReservationId: 2n })).toBe(true);
        expect(acceptsTargets(code, { orderId: 1n, karaokeReservationId: 2n })).toBe(true);
      });

      for (const key of TARGET_KEYS.filter(
        (name) => name !== "orderId" && name !== "karaokeReservationId",
      )) {
        it(`rejects ${key} alone`, () => {
          expect(acceptsTargets(code, { [key]: 3n })).toBe(false);
        });
        it(`rejects ${key} next to orderId`, () => {
          expect(acceptsTargets(code, { orderId: 1n, [key]: 3n })).toBe(false);
        });
      }
    });
  }

  for (const code of NON_EML_REASON_CODES.filter((c) => c !== AUTH_REASON)) {
    it(`${code} is not restricted to Order / Reservation targets`, () => {
      expect(acceptsTargets(code, { orderId: 1n })).toBe(true);
      expect(acceptsTargets(code, { paymentBindingId: 3n })).toBe(true);
    });
  }
});

describe("TC-REVIEW-PORT-003 details and top-level items follow the REL-REC-008 allowlist [REL-REC-008]", () => {
  const VALID_DETAILS: Record<string, unknown> = {
    public_ref: { kind: "public_ref", value: SYNTHETIC_UUID },
    money: { kind: "money", amount: "3500", currency: "JPY" },
    timestamp: { kind: "timestamp", value: "2027-01-02T03:04:05.006Z" },
  };

  it("accepts an empty details object (DB default '{}')", () => {
    expect(acceptsDetails({})).toBe(true);
  });

  for (const [kind, value] of Object.entries(VALID_DETAILS)) {
    it(`accepts a ${kind} entry`, () => {
      expect(acceptsDetails({ sample: value })).toBe(true);
    });
  }

  it("accepts all accepted kinds together", () => {
    expect(acceptsDetails({ ...VALID_DETAILS })).toBe(true);
  });

  describe("rejects values outside the accepted REL-REC-008 kinds", () => {
    const outsiders: Array<[string, unknown]> = [
      ["a bare string", "CONFIRMED"],
      ["a bare free-text string", "free text note"],
      ["a number (internal id shape)", 123],
      ["a bigint (internal id shape)", 123n],
      ["a boolean", true],
      ["null", null],
      ["an array", [{ kind: "public_ref", value: SYNTHETIC_UUID }]],
      ["an object without kind", { value: "CONFIRMED" }],
      ["an unknown kind", { kind: "raw_body", value: "CONFIRMED" }],
      ["a free-text kind", { kind: "note", value: "CONFIRMED" }],
      ["a public_ref with an extra item", { kind: "public_ref", value: SYNTHETIC_UUID, note: "x" }],
      ["a nested object", { kind: "public_ref", value: { nested: SYNTHETIC_UUID } }],
      ["a money with an extra item", { kind: "money", amount: "1", currency: "JPY", note: "x" }],
      ["a kind with a missing value", { kind: "public_ref" }],
    ];
    for (const [label, value] of outsiders) {
      it(`rejects ${label}`, () => {
        expect(acceptsDetails({ sample: value })).toBe(false);
      });
    }
  });

  // SPEC-150 REL-REC-008 names "allowlisted state" and "provider status category", but no owner
  // defines the vocabulary (UCR U-6). A token shape check cannot tell an allowlisted value from an
  // unknown one or from a secret made of upper-case letters, digits and "_", so both kinds are
  // refused whatever the value, until a specification fixes the vocabulary.
  describe("refuses the state and provider_status_category kinds until a vocabulary is specified", () => {
    for (const kind of ["state", "provider_status_category"]) {
      for (const [label, value] of [
        ["a well-formed token", "CONFIRMED"],
        ["an undefined state-shaped token", "UNRECOGNIZED_STATE"],
        ["a secret-shaped upper-case token", "SK_TEST_SYNTHETIC_0123456789"],
        ["an email address", "user@example.com"],
        ["a raw QR payload", SYNTHETIC_QR],
        ["a lowercase token", "confirmed"],
        ["an empty string", ""],
      ] as const) {
        it(`${kind} rejects ${label}`, () => {
          expect(acceptsDetails({ sample: { kind, value } })).toBe(false);
        });
      }
    }
  });

  describe("value shapes of public_ref, money and timestamp", () => {
    it("public_ref accepts only a lowercase canonical UUID", () => {
      for (const value of ["123", 123, UPPER_UUID, "user@example.com", ""]) {
        expect(acceptsDetails({ sample: { kind: "public_ref", value } })).toBe(false);
      }
    });
    it("money accepts only a decimal string amount and a 3-letter uppercase currency", () => {
      for (const bad of [
        { amount: 3500, currency: "JPY" },
        { amount: "35.00", currency: "JPY" },
        { amount: "-1", currency: "JPY" },
        { amount: "9223372036854775808", currency: "JPY" },
        { amount: "3500", currency: "jpy" },
      ]) {
        expect(acceptsDetails({ sample: { kind: "money", ...bad } })).toBe(false);
      }
      expect(
        acceptsDetails({
          sample: { kind: "money", amount: "9223372036854775807", currency: "JPY" },
        }),
      ).toBe(true);
    });
    it("timestamp accepts only the canonical UTC ISO form", () => {
      for (const value of [
        "2027-01-02T03:04:05.006+09:00",
        "2027-01-02T03:04:05Z",
        "2027-02-30T00:00:00.000Z",
        1798859045006,
      ]) {
        expect(acceptsDetails({ sample: { kind: "timestamp", value } })).toBe(false);
      }
    });
  });

  describe("details keys", () => {
    it("accepts snake_case lowercase keys up to 64 characters", () => {
      for (const key of ["a", "order_state", "provider_status_2", `a${"b".repeat(63)}`]) {
        expect(acceptsDetails({ [key]: VALID_DETAILS.public_ref })).toBe(true);
      }
    });
    it("rejects uppercase, hyphenated, digit-leading, empty and over-long keys", () => {
      for (const key of [
        "State",
        "order-state",
        "1state",
        "",
        "a b",
        "a.b",
        `a${"b".repeat(64)}`,
      ]) {
        expect(acceptsDetails({ [key]: VALID_DETAILS.public_ref })).toBe(false);
      }
    });
  });

  describe("top-level items", () => {
    it("accepts exactly { reasonCode, targets, details }", () => {
      expect(accepts(openInput())).toBe(true);
    });
    // Generated or later-owned columns and the dedupe key (D-4: out of this PR) have no slot.
    for (const [key, value] of [
      ["publicRef", SYNTHETIC_UUID],
      ["openedAt", "2027-01-02T03:04:05.006Z"],
      ["resolvedAt", "2027-01-02T03:04:05.006Z"],
      ["resolutionNote", "synthetic note"],
      ["dedupeKey", "r150:PAY_BINDING_INCONSISTENT:ORDER:synthetic:synthetic"],
      ["dedupe", { primaryEntityType: "ORDER" }],
      ["reason_code", "PAY_BINDING_INCONSISTENT"],
    ] as const) {
      it(`rejects the top-level item ${key}`, () => {
        expect(accepts(openInput({ [key]: value }))).toBe(false);
      });
    }
  });
});

// The public input type carries the target constraints, so a caller that holds a
// ReviewCaseOpenInput has already satisfied them at compile time. These assertions are checked by
// `pnpm typecheck`; vitest does not evaluate them.
describe("TC-REVIEW-PORT-004 ReviewCaseOpenInput expresses the target constraints in its type [REL-REC-006]", () => {
  const details: ReviewCaseDetails = {};

  it("accepts an input with at least one target", () => {
    const input: ReviewCaseOpenInput = {
      reasonCode: "PAY_BINDING_INCONSISTENT",
      targets: { paymentBindingId: 3n as PaymentBindingId },
      details,
    };
    expect(input.reasonCode).toBe("PAY_BINDING_INCONSISTENT");
  });

  it("rejects empty targets and targets that hold only undefined at compile time", () => {
    const empty: ReviewCaseOpenInput = {
      reasonCode: "PAY_BINDING_INCONSISTENT",
      // @ts-expect-error SPEC-100 §43 CHECK: at least one target is required
      targets: {},
      details,
    };
    const undef: ReviewCaseOpenInput = {
      reasonCode: "PAY_BINDING_INCONSISTENT",
      // @ts-expect-error an explicitly undefined target is not a target
      targets: { orderId: undefined },
      details,
    };
    expect([empty, undef]).toHaveLength(2);
  });

  it("limits an EML_* reason to order / reservation targets at compile time", () => {
    const ok: ReviewCaseOpenInput = {
      reasonCode: "EML_RENDER_CONTEXT_INVALID",
      targets: { orderId: 1n as OrderId, karaokeReservationId: 2n as KaraokeReservationId },
      details,
    };
    // A variable, so that the error is the assignment itself on one line (the AUTH shape of
    // UCR-100-004 makes the union three-way, and TypeScript would report a literal inside it).
    const emailPayment = {
      reasonCode: "EML_RENDER_CONTEXT_INVALID",
      targets: { paymentBindingId: 3n as PaymentBindingId },
      details,
    } as const;
    // @ts-expect-error SPEC-120 §43.1: an email reason cannot target a payment binding
    const bad: ReviewCaseOpenInput = emailPayment;
    expect([ok, bad]).toHaveLength(2);
  });

  it("rejects an EML_* target variable that mixes an allowed and a forbidden key", () => {
    // A variable, not a literal: excess property checks do not apply, so the type itself must
    // forbid the other target keys.
    const mixed = { orderId: 1n as OrderId, paymentBindingId: 3n as PaymentBindingId };
    const emailMixed = {
      reasonCode: "EML_RENDER_CONTEXT_INVALID",
      targets: mixed,
      details,
    } as const;
    // @ts-expect-error SPEC-120 §43.1: a forbidden target next to an allowed one is still refused
    const input: ReviewCaseOpenInput = emailMixed;
    expect(input.reasonCode).toBe("EML_RENDER_CONTEXT_INVALID");
  });

  it("keeps the schema output assignable to the public type", () => {
    const parsed = reviewCaseOpenInputSchema.parse(openInput());
    expectTypeOf(parsed).toEqualTypeOf<ReviewCaseOpenInput>();
  });
});

// PR-L1-1c (plan U-2): UCR-100-004 added auth_subject to the Case table after PR-S0-5. A Case of
// AUTH_PROFILE_RELATION_INCONSISTENT names the Auth Subject only (SPEC-100 §43 CHECK: auth_subject is set exactly
// for this reason), its details are {} (REL-AUTH-009) and its dedupe key is fixed by REL-REC-016 from the Auth
// Subject and the epoch <n>, which the caller counts in the same statement as the 0-row reselect.
describe("TC-REVIEW-PORT-005 the AUTH_PROFILE_RELATION_INCONSISTENT input names the Auth Subject and the epoch only [REL-REC-016, DB-XFN-004]", () => {
  it("accepts { reasonCode, authSubject, epoch } with a canonical lowercase UUID of any version", () => {
    expect(accepts(authInput())).toBe(true);
    // The Auth Subject comes from Neon Auth: any canonical lowercase UUID, not only the versions a Public
    // Reference uses.
    for (const authSubject of [
      "00000000-0000-0000-0000-000000000000",
      "0190a5f2-7c3e-7000-8000-000000000001",
      "ffffffff-ffff-ffff-ffff-ffffffffffff",
    ])
      expect(accepts(authInput({ authSubject })), authSubject).toBe(true);
  });

  it("parses to the same three items", () => {
    expect(reviewCaseOpenInputSchema.parse(authInput({ epoch: 3 }))).toEqual({
      reasonCode: AUTH_REASON,
      authSubject: SYNTHETIC_UUID,
      epoch: 3,
    });
  });

  for (const [label, authSubject] of [
    ["an upper-case UUID", UPPER_UUID],
    ["a braced UUID", `{${SYNTHETIC_UUID}}`],
    ["a UUID without hyphens", SYNTHETIC_UUID.replaceAll("-", "")],
    ["an email address", "user@example.com"],
    ["an empty string", ""],
    ["a number", 1],
    ["null", null],
  ] as const) {
    it(`rejects ${label} as the Auth Subject`, () => {
      expect(accepts(authInput({ authSubject }))).toBe(false);
    });
  }

  it("requires the Auth Subject and the epoch", () => {
    const { authSubject: _subject, ...withoutSubject } = authInput();
    const { epoch: _epoch, ...withoutEpoch } = authInput();
    expect(accepts(withoutSubject)).toBe(false);
    expect(accepts(withoutEpoch)).toBe(false);
  });

  // REL-REC-016: <n> is the resolved Case count + 1, in decimal without leading zeros.
  for (const epoch of [0, -1, 1.5, "1", "01", 1n, null, Number.NaN, Number.POSITIVE_INFINITY]) {
    it(`rejects the epoch ${String(epoch)} (${typeof epoch})`, () => {
      expect(accepts(authInput({ epoch }))).toBe(false);
    });
  }

  it("accepts the epoch up to Number.MAX_SAFE_INTEGER only", () => {
    expect(accepts(authInput({ epoch: Number.MAX_SAFE_INTEGER }))).toBe(true);
    expect(accepts(authInput({ epoch: Number.MAX_SAFE_INTEGER + 1 }))).toBe(false);
  });

  // The Case names no target FK (SPEC-150 REL-AUTH-009: the target is auth_subject), and details stay {}.
  for (const [key, value] of [
    ["targets", { orderId: 1n }],
    ["targets", {}],
    ["details", {}],
    ["details", { order_ref: { kind: "public_ref", value: SYNTHETIC_UUID } }],
    ["dedupeKey", `r150:${AUTH_REASON}:auth_subject:${SYNTHETIC_UUID}:epoch-1`],
    ["auth_subject", SYNTHETIC_UUID],
  ] as const) {
    it(`rejects the extra item ${key}=${JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? `${v}n` : v))}`, () => {
      expect(accepts(authInput({ [key]: value }))).toBe(false);
    });
  }

  it("rejects the reason in the target shape, and the Auth Subject with any other reason", () => {
    expect(accepts(openInput({ reasonCode: AUTH_REASON, targets: { orderId: 1n } }))).toBe(false);
    for (const code of FK_REASON_CODES)
      expect(accepts(authInput({ reasonCode: code })), code).toBe(false);
    expect(accepts(openInput({ authSubject: SYNTHETIC_UUID }))).toBe(false);
  });

  it("types the AUTH shape apart from the target shape at compile time", () => {
    const details: ReviewCaseDetails = {};
    const ok: ReviewCaseOpenInput = {
      reasonCode: "AUTH_PROFILE_RELATION_INCONSISTENT",
      authSubject: SYNTHETIC_UUID,
      epoch: 1,
    };
    // Variables, not literals, so that the error is the assignment itself on one line.
    const authWithTarget = {
      reasonCode: "AUTH_PROFILE_RELATION_INCONSISTENT",
      targets: { orderId: 1n as OrderId },
      details,
    } as const;
    const payWithSubject = {
      reasonCode: "PAY_BINDING_INCONSISTENT",
      authSubject: SYNTHETIC_UUID,
      epoch: 1,
    } as const;
    // @ts-expect-error UCR-100-004: the AUTH reason has no target FK shape
    const withTarget: ReviewCaseOpenInput = authWithTarget;
    // @ts-expect-error SPEC-100 §43 CHECK: only the AUTH reason carries the Auth Subject
    const otherReason: ReviewCaseOpenInput = payWithSubject;
    expect([ok, withTarget, otherReason]).toHaveLength(3);
  });

  // PR #100 review: a variable that holds every required item of one shape plus an item of the other is
  // structurally assignable unless each shape forbids the other's items; the runtime strictObject refuses it, so the
  // type must refuse it too.
  it("refuses at compile time a complete input of one shape that also carries the other shape's items", () => {
    const details: ReviewCaseDetails = {};
    const authWithTargets = {
      reasonCode: "AUTH_PROFILE_RELATION_INCONSISTENT",
      authSubject: SYNTHETIC_UUID,
      epoch: 1,
      targets: { orderId: 1n as OrderId },
    } as const;
    const authWithDetails = {
      reasonCode: "AUTH_PROFILE_RELATION_INCONSISTENT",
      authSubject: SYNTHETIC_UUID,
      epoch: 1,
      details,
    } as const;
    const payWithSubject = {
      reasonCode: "PAY_BINDING_INCONSISTENT",
      targets: { paymentBindingId: 3n as PaymentBindingId },
      details,
      authSubject: SYNTHETIC_UUID,
    } as const;
    const emailWithEpoch = {
      reasonCode: "EML_RENDER_CONTEXT_INVALID",
      targets: { orderId: 1n as OrderId },
      details,
      epoch: 1,
    } as const;
    // @ts-expect-error UCR-100-004: the AUTH shape has no targets
    const a: ReviewCaseOpenInput = authWithTargets;
    // @ts-expect-error REL-AUTH-009: the AUTH shape has no details (the column default {} is written)
    const b: ReviewCaseOpenInput = authWithDetails;
    // @ts-expect-error SPEC-100 §43 CHECK: only the AUTH reason carries the Auth Subject
    const c: ReviewCaseOpenInput = payWithSubject;
    // @ts-expect-error REL-REC-016: only the AUTH reason carries the epoch
    const d: ReviewCaseOpenInput = emailWithEpoch;
    for (const input of [authWithTargets, authWithDetails, payWithSubject, emailWithEpoch])
      expect(accepts(input)).toBe(false);
    expect([a, b, c, d]).toHaveLength(4);
  });
});

// PR-L1-2e-2 (REL-REC-018, REL-REC-019, UCR-150-006; plan B-5 Q12-A): the Case a release opens on a counter shortage has
// its own input, apart from the generic one, because its dedupe key is built by the adapter from the Order and the epoch
// (the caller supplies no key, DB-XFN-004) and its target FK is order_id with details {"target_refs": [...]}. The schema is
// read through the module namespace so that this file type-checks before the export exists (C1, DEV-TST-010): until then
// every case below fails because the export is missing. These cases prove the shape of the input only; the INSERT, the
// epoch count and the convergence are TC-REL-REC-019-001 on a real PostgreSQL.
type ParseOutcome = { success: boolean; data?: unknown };
type OrderReleaseSchema = { safeParse(input: unknown): ParseOutcome };
const orderReleaseSchema = (): OrderReleaseSchema => {
  const schema = (reviewCasePort as Record<string, unknown>).orderReleaseCounterCaseInputSchema;
  expect(schema, "orderReleaseCounterCaseInputSchema is exported by review-case.ts").toBeDefined();
  return schema as OrderReleaseSchema;
};
const ORDER_REASONS = [
  "ENT_OFFERING_COUNTER_INCONSISTENT",
  "GDS_INVENTORY_COUNTER_INCONSISTENT",
] as const;
const REF_A = "00000000-0000-4000-8000-0000000000a1";
const REF_B = "00000000-0000-4000-8000-0000000000a2";
const REF_C = "00000000-0000-4000-8000-0000000000a3";
function releaseCaseInput(overrides: Record<string, unknown> = {}) {
  return {
    reasonCode: "ENT_OFFERING_COUNTER_INCONSISTENT",
    orderId: 7n,
    orderRef: SYNTHETIC_UUID,
    epoch: 1,
    targetRefs: [REF_A],
    ...overrides,
  };
}
const acceptsRelease = (input: unknown): boolean => orderReleaseSchema().safeParse(input).success;

describe("TC-REVIEW-PORT-006 the Order release counter Case input names the Order, the epoch and the target references only [REL-REC-018, REL-REC-019, DB-XFN-004, REL-REC-008]", () => {
  it("accepts each of the two reasons with an Order, an epoch and one to several sorted target references", () => {
    for (const reasonCode of ORDER_REASONS) {
      expect(acceptsRelease(releaseCaseInput({ reasonCode })), reasonCode).toBe(true);
    }
    expect(acceptsRelease(releaseCaseInput({ targetRefs: [REF_A, REF_B, REF_C] }))).toBe(true);
  });

  it("parses to the same five items", () => {
    const parsed = orderReleaseSchema().safeParse(releaseCaseInput({ epoch: 3 }));
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual(releaseCaseInput({ epoch: 3 }));
  });

  it("accepts only these two reasons: the generic ones, the AUTH reason and an unknown one are rejected", () => {
    for (const code of REVIEW_REASON_CODES.filter((c) => !ORDER_REASONS.some((r) => r === c)))
      expect(acceptsRelease(releaseCaseInput({ reasonCode: code })), code).toBe(false);
    for (const reasonCode of ["UNKNOWN_REASON", "", 1, null, undefined])
      expect(acceptsRelease(releaseCaseInput({ reasonCode })), String(reasonCode)).toBe(false);
  });

  for (const [label, orderRef] of [
    ["an upper-case UUID", UPPER_UUID],
    ["a UUID without hyphens", SYNTHETIC_UUID.replaceAll("-", "")],
    ["an empty string", ""],
    ["a number", 1],
    ["null", null],
  ] as const) {
    it(`rejects ${label} as the Order reference`, () => {
      expect(acceptsRelease(releaseCaseInput({ orderRef }))).toBe(false);
    });
  }

  for (const epoch of [0, -1, 1.5, "1", "01", 1n, null, Number.NaN, Number.POSITIVE_INFINITY]) {
    it(`rejects the epoch ${String(epoch)} (${typeof epoch})`, () => {
      expect(acceptsRelease(releaseCaseInput({ epoch }))).toBe(false);
    });
  }

  it("accepts the epoch up to Number.MAX_SAFE_INTEGER only", () => {
    expect(acceptsRelease(releaseCaseInput({ epoch: Number.MAX_SAFE_INTEGER }))).toBe(true);
    expect(acceptsRelease(releaseCaseInput({ epoch: Number.MAX_SAFE_INTEGER + 1 }))).toBe(false);
  });

  for (const [label, orderId] of [
    ["zero", 0n],
    ["a negative id", -1n],
    ["an id above bigint", 9223372036854775808n],
    ["a number", 7],
    ["a string", "7"],
    ["null", null],
  ] as const) {
    it(`rejects ${label} as the Order's internal id`, () => {
      expect(acceptsRelease(releaseCaseInput({ orderId }))).toBe(false);
    });
  }

  for (const [label, targetRefs] of [
    ["an empty list", []],
    ["a list that is not sorted ascending", [REF_B, REF_A]],
    ["a list with a repeat", [REF_A, REF_A]],
    ["an upper-case reference", [UPPER_UUID]],
    ["a reference that is not a UUID", ["not-a-uuid"]],
    ["a quantity instead of a reference", [3]],
    ["a string instead of a list", REF_A],
    ["null", null],
  ] as const) {
    it(`rejects ${label} as the target references (REL-REC-019: ascending, no repeat, lower-case canonical UUIDs)`, () => {
      expect(acceptsRelease(releaseCaseInput({ targetRefs }))).toBe(false);
    });
  }

  it("requires every one of the five items", () => {
    for (const key of ["reasonCode", "orderId", "orderRef", "epoch", "targetRefs"]) {
      const rest: Record<string, unknown> = { ...releaseCaseInput() };
      delete rest[key];
      expect(acceptsRelease(rest), `without ${key}`).toBe(false);
    }
  });

  // The caller names no dedupe key, no counter value and no other target (REL-REC-008, REL-REC-019, DB-XFN-004).
  for (const [key, value] of [
    ["dedupeKey", `r150:ENT_OFFERING_COUNTER_INCONSISTENT:order:${SYNTHETIC_UUID}:epoch-1`],
    ["dedupe_key", "r150:x"],
    ["details", { target_refs: [REF_A] }],
    ["targets", { orderId: 7n }],
    ["authSubject", SYNTHETIC_UUID],
    ["heldQuantity", 1],
    ["quantity", 2],
  ] as const) {
    it(`rejects the extra item ${key}`, () => {
      expect(acceptsRelease(releaseCaseInput({ [key]: value }))).toBe(false);
    });
  }

  it("keeps the generic opener closed to these two reasons: it throws before any query (REL-REC-018, UCR-150-004)", async () => {
    for (const reasonCode of ORDER_REASONS) {
      const queries: unknown[] = [];
      const client = {
        query: (...args: unknown[]) => {
          queries.push(args);
          throw new Error("must not be reached");
        },
      };
      await expect(
        openConsistencyReviewCase(
          client as never,
          { reasonCode, targets: { orderId: 7n }, details: {} } as never,
        ),
        reasonCode,
      ).rejects.toThrow(
        "Consistency review dedupe key is not specified for this reason (UCR-150-004)",
      );
      expect(queries, reasonCode).toEqual([]);
    }
  });
});

// PR-L1-5c (REL-REC-023, UCR-110-035): the Case of a Token that cannot be restored has its own input. The adapter builds
// the dedupe key from the Ticket reference and the epoch (the caller supplies no key, DB-XFN-004), the only target is
// entry_ticket_id and details is {"condition": ...} (REL-REC-008, REL-TQR-011). Read through the module namespace so that
// this file type-checks before the export exists. The INSERT and the convergence are tested on a real PostgreSQL.
const QR_CONDITIONS = [
  "AEAD_AUTHENTICATION_FAILED",
  "MALFORMED_ENVELOPE",
  "LOOKUP_DIGEST_MISMATCH",
] as const;
const qrExport = (name: string): unknown => {
  const value = (reviewCasePort as Record<string, unknown>)[name];
  expect(value, `${name} is exported by review-case.ts`).toBeDefined();
  return value;
};
const qrCaseInput = (overrides: Record<string, unknown> = {}) => ({
  entryTicketId: 7n,
  ticketRef: SYNTHETIC_UUID,
  epoch: 1,
  condition: "MALFORMED_ENVELOPE",
  ...overrides,
});
const acceptsQr = (input: unknown): boolean =>
  (qrExport("qrTokenCorrelationCaseInputSchema") as OrderReleaseSchema).safeParse(input).success;

describe("TC-REVIEW-PORT-007 the QR Token correlation Case input names the Ticket, the epoch and the condition only [REL-REC-023, DB-XFN-004, REL-REC-008, REL-TQR-011]", () => {
  it("exports the three REL-REC-023 conditions and accepts each with a Ticket and an epoch", () => {
    expect([...(qrExport("QR_TOKEN_CORRELATION_CONDITIONS") as string[])]).toEqual([
      ...QR_CONDITIONS,
    ]);
    for (const condition of QR_CONDITIONS)
      expect(acceptsQr(qrCaseInput({ condition })), condition).toBe(true);
    expect(acceptsQr(qrCaseInput({ epoch: Number.MAX_SAFE_INTEGER }))).toBe(true);
  });

  it("rejects another condition, a bad Ticket id or reference, a bad epoch and a missing item", () => {
    for (const [label, overrides] of [
      ["KEY_VERSION_NOT_ALLOWED", { condition: "KEY_VERSION_NOT_ALLOWED" }],
      ["a lower-case condition", { condition: "malformed_envelope" }],
      ["Ticket id zero", { entryTicketId: 0n }],
      ["a number Ticket id", { entryTicketId: 7 }],
      ["an upper-case reference", { ticketRef: UPPER_UUID }],
      ["a reference that is not a UUID", { ticketRef: "x" }],
      ["epoch zero", { epoch: 0 }],
      ["a fraction", { epoch: 1.5 }],
      ["a string epoch", { epoch: "1" }],
      ["an unsafe epoch", { epoch: Number.MAX_SAFE_INTEGER + 1 }],
    ] as const)
      expect(acceptsQr(qrCaseInput(overrides)), label).toBe(false);
    for (const key of ["entryTicketId", "ticketRef", "epoch", "condition"]) {
      const rest: Record<string, unknown> = { ...qrCaseInput() };
      delete rest[key];
      expect(acceptsQr(rest), `without ${key}`).toBe(false);
    }
  });

  it("rejects a caller key, a target, details, a key version, a digest and a payload", () => {
    for (const key of [
      "dedupeKey",
      "reasonCode",
      "targets",
      "details",
      "protectionKeyVersion",
      "lookupDigest",
      "protectedTokenMaterial",
      "qrPayload",
      "orderId",
    ])
      expect(acceptsQr(qrCaseInput({ [key]: "x" })), key).toBe(false);
  });

  it("keeps the generic opener closed to this reason: it throws before any query", async () => {
    const queries: unknown[] = [];
    const client = {
      query: (...args: unknown[]) => {
        queries.push(args);
        throw new Error("must not be reached");
      },
    };
    await expect(
      openConsistencyReviewCase(
        client as never,
        {
          reasonCode: "TQR_TOKEN_CORRELATION_INCONSISTENT",
          targets: { entryTicketId: 7n },
          details: {},
        } as never,
      ),
    ).rejects.toThrow(
      "Consistency review dedupe key is not specified for this reason (UCR-150-004)",
    );
    expect(queries).toEqual([]);
  });
});
