import { isAllowedPublicationTransition } from "./publication.ts";
import type { PublicationState } from "./states.ts";

/** SPEC-110 §47.1: the actions of API-ADM-CNT-021. */
export const SPONSOR_LOGO_PUBLICATION_ACTIONS = Object.freeze([
  "PUBLISH",
  "UNPUBLISH",
  "ARCHIVE",
  "RESTORE_DRAFT",
] as const);
export type SponsorLogoPublicationAction = (typeof SPONSOR_LOGO_PUBLICATION_ACTIONS)[number];

type Targets = Readonly<Partial<Record<PublicationState, PublicationState>>>;

/** SPEC-110 §47.1 Preconditions (SPEC-030 §8.2): per action, the state it starts from and the state it leads to. */
const TARGETS: Readonly<Record<SponsorLogoPublicationAction, Targets>> = Object.freeze({
  PUBLISH: Object.freeze({ DRAFT: "PUBLISHED" }),
  UNPUBLISH: Object.freeze({ PUBLISHED: "DRAFT" }),
  ARCHIVE: Object.freeze({ DRAFT: "ARCHIVED", PUBLISHED: "ARCHIVED" }),
  RESTORE_DRAFT: Object.freeze({ ARCHIVED: "DRAFT" }),
});

/**
 * The state `action` leads to from `current`, or null: an unknown action, or a state it does not start from (the state it
 * leads to included, there is no NOOP).
 */
export function sponsorLogoPublicationTargetOf(
  action: string,
  current: PublicationState,
): PublicationState | null {
  if (!Object.hasOwn(TARGETS, action)) return null;
  const target = TARGETS[action as SponsorLogoPublicationAction][current];
  return target !== undefined && isAllowedPublicationTransition(current, target) ? target : null;
}
