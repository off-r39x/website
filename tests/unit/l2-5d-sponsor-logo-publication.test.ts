import * as contract from "@off-r39x/api-contract";
import * as domain from "@off-r39x/domain";
import { describe, expect, it } from "vitest";

// PR-L2-5d-3 C1 (TC-API-006-205, G1): the publication actions of a Sponsor Logo (API-ADM-CNT-021, SPEC-110 §47.1
// Preconditions, SPEC-030 §8.2). Both domain exports and the body schema are read from the package namespaces by name, so this
// file compiles before they exist; each case fails until PR-L2-5d-3 C2 (the schema case until C4). No clock, network or database.

const ACTIONS = ["PUBLISH", "UNPUBLISH", "ARCHIVE", "RESTORE_DRAFT"] as const;
const STATES = ["DRAFT", "PUBLISHED", "ARCHIVED"] as const;
type State = (typeof STATES)[number];

/** The table of SPEC-110 §47.1, written independently of the code under test: null is a 409. */
const EXPECTED: Record<(typeof ACTIONS)[number], Record<State, State | null>> = {
  PUBLISH: { DRAFT: "PUBLISHED", PUBLISHED: null, ARCHIVED: null },
  UNPUBLISH: { DRAFT: null, PUBLISHED: "DRAFT", ARCHIVED: null },
  ARCHIVE: { DRAFT: "ARCHIVED", PUBLISHED: "ARCHIVED", ARCHIVED: null },
  RESTORE_DRAFT: { DRAFT: null, PUBLISHED: null, ARCHIVED: "DRAFT" },
};

const exportedOf = (name: string): unknown => {
  const value = (domain as unknown as Record<string, unknown>)[name];
  if (value === undefined) throw new Error(`@off-r39x/domain does not export ${name} yet`);
  return value;
};
const actions = () => exportedOf("SPONSOR_LOGO_PUBLICATION_ACTIONS") as readonly string[];
const targetOf = (action: string, current: State): State | null =>
  (
    exportedOf("sponsorLogoPublicationTargetOf") as (action: string, current: State) => State | null
  )(action, current);

describe("TC-API-006-205 the publication actions of a Sponsor Logo and the state each leads to (API-ADM-CNT-021, SPEC-030 §8.2, SPEC-110 §47.1)", () => {
  it("TC-API-006-205 (a) the actions are exactly PUBLISH, UNPUBLISH, ARCHIVE and RESTORE_DRAFT, in a frozen list", () => {
    expect([...actions()]).toEqual([...ACTIONS]);
    expect(Object.isFrozen(actions())).toBe(true);
  });

  for (const action of ACTIONS)
    for (const state of STATES)
      it(`TC-API-006-205 (b) ${action} on ${state} is ${EXPECTED[action][state] ?? "refused (null)"}`, () => {
        expect(targetOf(action, state)).toBe(EXPECTED[action][state]);
      });

  it("TC-API-006-205 (c) every pair that has a target is a transition of the Publication State table (isAllowedPublicationTransition), and the five pairs are the five transitions", () => {
    const found: string[] = [];
    for (const action of actions())
      for (const state of STATES) {
        const target = targetOf(action, state);
        if (target === null) continue;
        expect(domain.isAllowedPublicationTransition(state, target), `${action} ${state}`).toBe(
          true,
        );
        found.push(`${state}>${target}`);
      }
    expect(found.sort()).toEqual(
      domain.PUBLICATION_TRANSITIONS.map(({ from, to }) => `${from}>${to}`).sort(),
    );
  });

  it("TC-API-006-205 (d) an ARCHIVED Logo is not published directly: ARCHIVED then PUBLISH is null", () => {
    expect(targetOf("PUBLISH", "ARCHIVED")).toBeNull();
  });

  it("TC-API-006-205 (e) an action that is not one of the four (another case, an empty one, an Object property name) is null for every state", () => {
    for (const action of ["publish", "DELETE", "", "toString", "__proto__", "constructor"])
      for (const state of STATES) expect(targetOf(action, state), `${action} ${state}`).toBeNull();
  });

  it("TC-API-006-205 (f) the action enum of the request schema is the domain list (api-contract does not import domain, so the two are compared here)", () => {
    const schema = (contract as unknown as Record<string, unknown>)
      .sponsorLogoPublicationRequestSchema as
      | { shape: { action: { options: readonly string[] } } }
      | undefined;
    if (schema === undefined)
      throw new Error(
        "@off-r39x/api-contract does not export sponsorLogoPublicationRequestSchema yet",
      );
    expect([...schema.shape.action.options].sort()).toEqual([...actions()].sort());
  });
});
