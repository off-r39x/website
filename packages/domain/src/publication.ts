import type { PublicationState } from "./states.ts";

/** SPEC-030 section 8.2: the five transitions of a Publication State. ARCHIVED -> PUBLISHED is not one of them. */
export const PUBLICATION_TRANSITIONS = Object.freeze([
  Object.freeze({ from: "DRAFT", to: "PUBLISHED" }),
  Object.freeze({ from: "PUBLISHED", to: "DRAFT" }),
  Object.freeze({ from: "PUBLISHED", to: "ARCHIVED" }),
  Object.freeze({ from: "DRAFT", to: "ARCHIVED" }),
  Object.freeze({ from: "ARCHIVED", to: "DRAFT" }),
] as const);

export type PublicationTransition = (typeof PUBLICATION_TRANSITIONS)[number];

/** The states from which `To` may be reached. `PublicationSourceOf<"PUBLISHED">` is `"DRAFT"` only. */
export type PublicationSourceOf<To extends PublicationState> = Extract<
  PublicationTransition,
  { readonly to: To }
>["from"];

/** True when the table has (from, to). A command to the state a row is already in is a no-op decided by the resource, not a transition. */
export function isAllowedPublicationTransition(
  from: PublicationState,
  to: PublicationState,
): boolean {
  return PUBLICATION_TRANSITIONS.some((t) => t.from === from && t.to === to);
}

/** The states `to` may be reached from, in the order of the table. */
export function publicationSourcesOf<To extends PublicationState>(
  to: To,
): readonly PublicationSourceOf<To>[] {
  return Object.freeze(
    PUBLICATION_TRANSITIONS.filter((t) => t.to === to).map((t) => t.from),
  ) as readonly PublicationSourceOf<To>[];
}
