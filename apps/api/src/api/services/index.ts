// SPEC-110 §14 / SPEC-190 §15: entry point for the business processing that route handlers call
// inside the API process (application services).
// It must not import hono, routes/, middleware/ or respond.ts (DEV-DEP-001). Business decisions belong to
// packages/domain and use-case contracts to packages/application.
import type { EntryOfferingAdminStore as EntryOfferingAdminStorePort } from "./entry-offering-admin.ts";
import type { RoleAssignmentListStore } from "./role-assignment-list.ts";
import type { RoleAssignmentMutationStore } from "./role-assignment-mutation.ts";

/** What the app needs of the Role Assignment repository: the list (API-ADM-ROL-001) and the mutations (002 / 003). */
export type RoleAssignmentStore = RoleAssignmentListStore & RoleAssignmentMutationStore;

/** What the app needs of the Entry Ticket Offering admin repository: API-ADM-ENT-SALES-001 / 002 / 003. */
export type EntryOfferingAdminStore = EntryOfferingAdminStorePort;

export {
  type AdminAnnouncementClaim,
  type AdminAnnouncementCreateCommand,
  type AdminAnnouncementDetailRecord,
  type AdminAnnouncementListInput,
  type AdminAnnouncementListRecord,
  type AdminAnnouncementMutationResult,
  type AdminAnnouncementPosition,
  type AdminAnnouncementPublicationCommand,
  type AdminAnnouncementRecord,
  type AdminAnnouncementState,
  type AdminAnnouncementUpdateCommand,
  type AnnouncementAdminStore,
  adminAnnouncementDetailOf,
  adminAnnouncementItemOf,
  changeAdminAnnouncementPublication,
  createAdminAnnouncement,
  listAdminAnnouncements,
  readAdminAnnouncement,
  updateAdminAnnouncement,
} from "./admin-announcements.ts";
export {
  type AdminEventRecord,
  type AdminEventResult,
  type AdminEventUpdate,
  type EventAdminStore,
  readAdminEvent,
  updateAdminEvent,
} from "./admin-event.ts";
export {
  auditCapabilityDenial,
  type CapabilityDenialActorType,
  type CapabilityDenialFailure,
  type CapabilityDenialStore,
  type CapabilityDenialStoreInput,
  capabilityDenialActorTypeOf,
} from "./capability-denial.ts";
export {
  type CheckoutActivationDeps,
  type CheckoutAttemptStore,
  type CheckoutClaim,
  type CheckoutContinuation,
  type CheckoutContinuationData,
  type CheckoutNoopRecord,
  type ContinueCheckoutResult,
  createCheckoutActivationService,
} from "./checkout-activation.ts";
export { type ConstraintTable, resolveConstraintViolation } from "./constraint-violation.ts";
export {
  type DenialFailure,
  type EntryOfferingChanges,
  type EntryOfferingListFilter,
  type EntryOfferingListPosition,
  type EntryOfferingRecord,
  type EntryOfferingUpdateOutcome,
  type EntrySalesClaim,
  type EntrySalesCounters,
  type EntrySalesDenialReasonCode,
  type EntrySalesDenialStoreInput,
  type EntrySalesOperationId,
  entryOfferingDetailOf,
  entryOfferingItemOf,
  listEntryOfferingsForAdmin,
  readEntryOfferingForAdmin,
  recordEntrySalesDenial,
  updateEntryOffering,
} from "./entry-offering-admin.ts";
export {
  changeFaqItemPublication,
  createFaqItem,
  type FaqClaim,
  type FaqCreateCommand,
  type FaqDetailRecord,
  type FaqItemStore,
  type FaqListFilter,
  type FaqListItemRecord,
  type FaqListPosition,
  type FaqMutationResult,
  type FaqPublicationCommandInput,
  type FaqReadResult,
  type FaqState,
  type FaqUpdateCommand,
  listFaqItems,
  readFaqItem,
  updateFaqItem,
} from "./faq-items.ts";
export {
  type CancelClaim,
  type CancelContext,
  type CancelOrderResult,
  type CancelReview,
  cancelOwnOrder,
  type OrderCancellationDeps,
  type OrderCancellationStore,
} from "./order-cancel.ts";
export {
  listOwnOrders,
  type OwnerOrderListRecord,
  type OwnerOrderListStore,
  orderListItemOf,
} from "./order-list.ts";
export {
  type OwnerOrderReadStore,
  type OwnerOrderRecord,
  readOwnOrderStatus,
} from "./order-status.ts";
export {
  type OwnEntryQrAnswer,
  type OwnEntryQrResult,
  type OwnerTicketQrDeps,
  type OwnerTicketQrStore,
  readOwnEntryQr,
} from "./owner-ticket-qr.ts";
export {
  listOwnEntryTickets,
  type OwnerEntryTicketReadStore,
  readOwnEntryTicket,
} from "./owner-tickets.ts";
export {
  type AnnouncementSummaryRecord,
  type EntryOfferingSaleRecord,
  type GoodsSaleRecord,
  type KaraokeBucketRecord,
  type KaraokeSalesRecord,
  type KaraokeSlotDetailRecord,
  type KaraokeSlotSaleRecord,
  listEntryOfferings,
  listGoods,
  listKaraokeBuckets,
  listKaraokeSlots,
  listPublishedAnnouncements,
  listPublishedFaqs,
  listPublishedSponsorLogos,
  makeExcerpt,
  type PublicAnnouncementRecord,
  type PublicContentStore,
  type PublicEntryOfferingRecord,
  type PublicEventRecord,
  type PublicFaqRecord,
  type PublicGoodsRecord,
  type PublicKaraokeConfigurationRecord,
  type PublicKaraokeSlotRecord,
  type PublicReadResult,
  type PublicSponsorLogoRecord,
  readGoods,
  readKaraokeSales,
  readKaraokeSlot,
  readPublicEvent,
  readPublishedAnnouncement,
} from "./public-content.ts";
export {
  type EligibilityItem,
  type EligibilityResultItem,
  evaluateOwnPurchaseEligibility,
  type OwnPurchaseEligibilityResult,
  type PurchaseEligibilityStore,
  type PurchaseKind,
  passesPurchaseStartPrecheck,
} from "./purchase-eligibility.ts";
export {
  type CartPurchaseItem,
  type CartPurchaseStart,
  type CartPurchaseStore,
  type EntryPurchaseStore,
  entryPurchaseFailureCode,
  type PurchaseStartDeps,
  type PurchaseStartInput,
  type PurchaseStartNotice,
  type PurchaseStartOutcome,
  startCartPurchase,
  startEntryPurchase,
  startPurchase,
} from "./purchase-start.ts";
export type { RejectionCode, ServiceResult, TemporaryCode } from "./result.ts";
export {
  listRoleAssignments,
  type RoleAssignmentListFilter,
  type RoleAssignmentListPosition,
  type RoleAssignmentListRecord,
  type RoleAssignmentListStore,
  roleAssignmentSummaryOf,
} from "./role-assignment-list.ts";
export {
  deactivateRoleAssignment,
  grantRoleAssignment,
  type RoleAssignmentMutationStore,
  type RoleDeactivateStoreInput,
  type RoleDenialReasonCode,
  type RoleDenialStoreInput,
  type RoleGrantStoreInput,
  type RoleMutationAudit,
  type RoleMutationClaim,
  type RoleMutationResult,
  type RoleName,
  type RoleOperationId,
  recordRoleDenial,
} from "./role-assignment-mutation.ts";
export {
  type CurrentProfileStore,
  type ProfileRecord,
  type ProvisionCurrentProfileResult,
  provisionCurrentProfile,
  type ReadCurrentProfileResult,
  readCurrentProfile,
  type UpdateCurrentProfileResult,
  updateCurrentProfile,
} from "./self-profile.ts";
export {
  changeSponsorLogoPublication,
  createSponsorLogo,
  listSponsorLogos,
  readSponsorLogo,
  type SponsorLogoAdminListFilter,
  type SponsorLogoAdminListPosition,
  type SponsorLogoAdminReadStore,
  type SponsorLogoAdminRecord,
  type SponsorLogoAdminStore,
  type SponsorLogoAdminWriteStore,
  type SponsorLogoCreate,
  type SponsorLogoImageCheck,
  type SponsorLogoMutationResult,
  type SponsorLogoPublication,
  type SponsorLogoReadResult,
  type SponsorLogoUpdate,
  sponsorLogoDetailOf,
  updateSponsorLogo,
} from "./sponsor-logo-admin.ts";
