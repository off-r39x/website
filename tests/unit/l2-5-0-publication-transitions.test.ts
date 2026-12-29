import type {
  PublicationSourceOf,
  PublicationState,
  PublicationTransition,
} from "@off-r39x/domain";
import {
  isAllowedPublicationTransition,
  PUBLICATION_TRANSITIONS,
  publicationSourcesOf,
} from "@off-r39x/domain";
import { describe, expect, expectTypeOf, it } from "vitest";

// PR-L2-5-0 C1 (TC-SPEC-030-8-2-001, G1): the Publication State transition table of SPEC-030 §8.2 (H1, packages/domain), used by the
// FAQ, Announcement and Sponsor Logo administration (SPEC-110 §46.1 の 4, §47.1). Five transitions exist: DRAFT -> PUBLISHED,
// PUBLISHED -> DRAFT, PUBLISHED -> ARCHIVED, DRAFT -> ARCHIVED and ARCHIVED -> DRAFT. ARCHIVED -> PUBLISHED does not exist (a row is
// first returned to DRAFT), and a state is not a transition to itself (a NOOP is decided by the resource before it asks).
// Written before packages/domain/src/publication.ts exists: every case fails until PR-L2-5-0 C2. Synthetic data only.

const STATES = ["DRAFT", "PUBLISHED", "ARCHIVED"] as const satisfies readonly PublicationState[];

const EXPECTED_TRANSITIONS = [
  { from: "DRAFT", to: "PUBLISHED" },
  { from: "PUBLISHED", to: "DRAFT" },
  { from: "PUBLISHED", to: "ARCHIVED" },
  { from: "DRAFT", to: "ARCHIVED" },
  { from: "ARCHIVED", to: "DRAFT" },
] as const;

describe("TC-SPEC-030-8-2-001 the Publication State transitions are exactly the five of SPEC-030 §8.2; ARCHIVED -> PUBLISHED does not exist (SPEC-030 §8.2, SPEC-110 §46.1 の 4, DEV-DOM-001)", () => {
  it("TC-SPEC-030-8-2-001 (a) PUBLICATION_TRANSITIONS holds exactly the five transitions, as a frozen array (no sixth, no duplicate)", () => {
    expect([...PUBLICATION_TRANSITIONS]).toEqual([...EXPECTED_TRANSITIONS]);
    expect(Object.isFrozen(PUBLICATION_TRANSITIONS)).toBe(true);
    const keys = PUBLICATION_TRANSITIONS.map((entry) => `${entry.from}>${entry.to}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(() => {
      (PUBLICATION_TRANSITIONS as unknown as unknown[]).push({ from: "ARCHIVED", to: "PUBLISHED" });
    }).toThrow(TypeError);
    expect(PUBLICATION_TRANSITIONS).toHaveLength(5);
  });

  it("TC-SPEC-030-8-2-001 (b) of the nine (from, to) pairs, isAllowedPublicationTransition is true for the five of the table and false for the other four", () => {
    const allowed: string[] = [];
    const refused: string[] = [];
    for (const from of STATES)
      for (const to of STATES)
        (isAllowedPublicationTransition(from, to) ? allowed : refused).push(`${from}>${to}`);
    expect(allowed.sort()).toEqual(
      EXPECTED_TRANSITIONS.map((entry) => `${entry.from}>${entry.to}`).sort(),
    );
    expect(refused.sort()).toEqual([
      "ARCHIVED>ARCHIVED",
      "ARCHIVED>PUBLISHED",
      "DRAFT>DRAFT",
      "PUBLISHED>PUBLISHED",
    ]);
  });

  it("TC-SPEC-030-8-2-001 (c) ARCHIVED -> PUBLISHED is not allowed (the direct transition is not provided), and no state is a transition to itself", () => {
    expect(isAllowedPublicationTransition("ARCHIVED", "PUBLISHED")).toBe(false);
    for (const state of STATES)
      expect(isAllowedPublicationTransition(state, state), state).toBe(false);
  });

  it("TC-SPEC-030-8-2-001 (d) publicationSourcesOf gives the states a target is reached from, in the order of the table: PUBLISHED from [DRAFT], DRAFT from [PUBLISHED, ARCHIVED], ARCHIVED from [PUBLISHED, DRAFT] (frozen arrays)", () => {
    const sources = (to: PublicationState) => [...publicationSourcesOf(to)].sort();
    expect(sources("PUBLISHED")).toEqual(["DRAFT"]);
    expect(sources("DRAFT")).toEqual(["ARCHIVED", "PUBLISHED"]);
    expect(sources("ARCHIVED")).toEqual(["DRAFT", "PUBLISHED"]);
    // The order is the table's, not an alphabetical one (no sort here).
    expect([...publicationSourcesOf("PUBLISHED")]).toEqual(["DRAFT"]);
    expect([...publicationSourcesOf("DRAFT")]).toEqual(["PUBLISHED", "ARCHIVED"]);
    expect([...publicationSourcesOf("ARCHIVED")]).toEqual(["PUBLISHED", "DRAFT"]);
    for (const to of STATES) {
      expect(Object.isFrozen(publicationSourcesOf(to)), to).toBe(true);
      // Every source is a transition of the table, and every transition of the table to `to` is a source.
      expect(sources(to)).toEqual(
        PUBLICATION_TRANSITIONS.filter((entry) => entry.to === to)
          .map((entry) => entry.from)
          .sort(),
      );
    }
    expect(publicationSourcesOf("PUBLISHED")).not.toContain("ARCHIVED");
  });

  it("TC-SPEC-030-8-2-001 (e) the allowed current states of the commands of SPEC-110 §46.1 の 4 (publish from DRAFT, archive from DRAFT and PUBLISHED, restore-draft from PUBLISHED and ARCHIVED) are a subset of the table", () => {
    const commands = [
      { command: "publish", target: "PUBLISHED", from: ["DRAFT"] },
      { command: "archive", target: "ARCHIVED", from: ["DRAFT", "PUBLISHED"] },
      { command: "restore-draft", target: "DRAFT", from: ["PUBLISHED", "ARCHIVED"] },
    ] as const;
    for (const { command, target, from } of commands)
      for (const source of from)
        expect(isAllowedPublicationTransition(source, target), `${command} from ${source}`).toBe(
          true,
        );
    // publish is not allowed from ARCHIVED: there is no such source.
    expect(publicationSourcesOf("PUBLISHED")).toEqual(["DRAFT"]);
  });

  it("TC-SPEC-030-8-2-001 (f) the derived types (compile-time): PublicationSourceOf<'PUBLISHED'> is 'DRAFT' only, PublicationSourceOf<'DRAFT'> is 'PUBLISHED' | 'ARCHIVED', and a transition names two Publication States", () => {
    expectTypeOf<PublicationSourceOf<"PUBLISHED">>().toEqualTypeOf<"DRAFT">();
    expectTypeOf<PublicationSourceOf<"DRAFT">>().toEqualTypeOf<"PUBLISHED" | "ARCHIVED">();
    expectTypeOf<PublicationSourceOf<"ARCHIVED">>().toEqualTypeOf<"DRAFT" | "PUBLISHED">();
    expectTypeOf<PublicationTransition["from"]>().toEqualTypeOf<PublicationState>();
    expectTypeOf<PublicationTransition["to"]>().toEqualTypeOf<PublicationState>();
    // A resource writes its allowed states with `satisfies`; ARCHIVED is not a source of PUBLISHED.
    const publishFrom = ["DRAFT"] as const satisfies readonly PublicationSourceOf<"PUBLISHED">[];
    // @ts-expect-error ARCHIVED -> PUBLISHED is not a transition, so ARCHIVED is not a source of PUBLISHED.
    const wrong = ["ARCHIVED"] as const satisfies readonly PublicationSourceOf<"PUBLISHED">[];
    expect(publishFrom).toEqual(["DRAFT"]);
    expect(wrong).toEqual(["ARCHIVED"]);
  });
});
