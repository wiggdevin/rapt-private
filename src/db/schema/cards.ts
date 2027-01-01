import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { authUsers } from "./auth.js";
import { createdAtColumn, hex64, oneOf, opaqueId, reasonCode, tstz, updatedAtColumn, usableTimes } from "./columns.js";
import { orderItems, orders } from "./orders.js";

/**
 * Live pointer per edition. Revisions and the epoch only move forward. `pending_durable` and
 * `withdrawn` both keep the edition off; leaving a restriction needs a row in `reinstatements`
 * written in the same transaction (trigger).
 */
export const editionPointers = pgTable(
  "edition_pointers",
  {
    editionId: text("edition_id").primaryKey(),
    designId: text("design_id").notNull(),
    bundleSha256: text("bundle_sha256").notNull(),
    bundleUrl: text("bundle_url").notNull(),
    minShellVersion: text("min_shell_version").notNull(),
    genericPublic: boolean("generic_public").notNull().default(true),
    status: text("status").notNull().default("active"), // active | pending_durable | withdrawn
    publicationRev: integer("publication_rev").notNull().default(1),
    rightsRev: integer("rights_rev").notNull().default(1),
    releaseEpoch: integer("release_epoch").notNull().default(1),
    /** When the latest restriction began. Set by trigger. */
    restrictedAt: tstz("restricted_at"),
    updatedAt: updatedAtColumn(),
  },
  () => [
    check("edition_pointers_id_check", opaqueId("edition_id")),
    check("edition_pointers_design_check", opaqueId("design_id")),
    check("edition_pointers_url_check", sql`length(bundle_url) <= 512 and bundle_url ~ '^https://[A-Za-z0-9.-]+(:[0-9]+)?(/[A-Za-z0-9._~/-]*)?$'`),
    check("edition_pointers_version_check", sql`min_shell_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'`),
    check("edition_pointers_times_check", usableTimes("restricted_at", "updated_at")),
    check("edition_pointers_status_check", oneOf("status", ["active", "pending_durable", "withdrawn"])),
    check("edition_pointers_bundle_sha256_check", hex64("bundle_sha256")),
    check("edition_pointers_revisions_check", sql`publication_rev >= 0 and rights_rev >= 0 and release_epoch >= 0`),
  ],
);

/** One print run of credentials for one edition. */
export const cardBatches = pgTable(
  "card_batches",
  {
    id: text("id").primaryKey(),
    editionId: text("edition_id")
      .notNull()
      .references(() => editionPointers.editionId),
    /** Which HMAC key hashed this batch's codes. Names a key, never holds one. */
    keyId: text("key_id").notNull(),
    quantity: integer("quantity").notNull(),
    mintedAt: tstz("minted_at").notNull().defaultNow(),
  },
  (t) => [
    unique("card_batches_id_edition_key").on(t.id, t.editionId, t.keyId),
    index("card_batches_edition_idx").on(t.editionId),
    check("card_batches_id_check", opaqueId("id")),
    check("card_batches_key_check", opaqueId("key_id")),
    check("card_batches_times_check", usableTimes("minted_at")),
    check("card_batches_quantity_check", sql`quantity > 0`),
  ],
);

/**
 * One physical card. The printed code is never stored, only a keyed HMAC of it. What the card is and
 * which order it belongs to are fixed at insert. Turning it on follows the same rule as an edition,
 * and a card with an order also needs one that may play (`rapt_orders_may_play_or_print`).
 */
export const cardEntitlements = pgTable(
  "card_entitlements",
  {
    copyId: text("copy_id").primaryKey(),
    orderId: text("order_id").references(() => orders.id),
    /** The order line this card fulfils. */
    orderItemId: text("order_item_id"),
    orderGeneration: integer("order_generation"),
    editionId: text("edition_id")
      .notNull()
      .references(() => editionPointers.editionId),
    batchId: text("batch_id").notNull(),
    keyId: text("key_id").notNull(),
    secretHmacHex: text("secret_hmac_hex").notNull(),
    status: text("status").notNull().default("active"), // active | pending_durable | withdrawn
    personalizedMediaPrefix: text("personalized_media_prefix"),
    /** When the latest restriction began. Set by trigger. */
    restrictedAt: tstz("restricted_at"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("card_entitlements_hmac_idx").on(t.keyId, t.secretHmacHex),
    index("card_entitlements_order_idx").on(t.orderId),
    index("card_entitlements_item_idx").on(t.orderItemId),
    index("card_entitlements_restricted_idx").on(t.orderId).where(sql`order_id is not null and status <> 'active' and restricted_at is not null`),
    index("card_entitlements_never_on_idx").on(t.orderId).where(sql`order_id is not null and status = 'pending_durable' and restricted_at is null`),
    foreignKey({
      name: "card_entitlements_item_fk",
      columns: [t.orderItemId, t.orderId, t.editionId],
      foreignColumns: [orderItems.id, orderItems.orderId, orderItems.editionId],
    }),
    check("card_entitlements_generation_check", sql`(order_id is null) = (order_generation is null)`),
    check("card_entitlements_item_check", sql`order_item_id is null or order_id is not null`),
    index("card_entitlements_edition_idx").on(t.editionId),
    index("card_entitlements_batch_idx").on(t.batchId),
    foreignKey({
      name: "card_entitlements_batch_fk",
      columns: [t.batchId, t.editionId, t.keyId],
      foreignColumns: [cardBatches.id, cardBatches.editionId, cardBatches.keyId],
    }),
    check("card_entitlements_id_check", opaqueId("copy_id")),
    check("card_entitlements_times_check", usableTimes("restricted_at", "created_at", "updated_at")),
    check("card_entitlements_status_check", oneOf("status", ["active", "pending_durable", "withdrawn"])),
    check("card_entitlements_hmac_check", hex64("secret_hmac_hex")),
    /** The order's own folder, or one below it, so each line can have its own media. */
    check(
      "card_entitlements_media_prefix_check",
      sql`personalized_media_prefix is null or (order_id is not null and starts_with(personalized_media_prefix, 'orders/' || order_id || '/') and personalized_media_prefix ~ '^([A-Za-z0-9_-]+/)+$')`,
    ),
  ],
);

/**
 * The ledger's answer for a card that is off for good: WITHDRAW_COPY is in both of its logs. `round` is 1, and one more for
 * each reinstatement of the card, because the next withdrawal is another one.
 */
export const cardWithdrawals = pgTable(
  "card_withdrawals",
  {
    copyId: text("copy_id").notNull().references(() => cardEntitlements.copyId),
    round: integer("round").notNull(),
    ledgerSeq: bigint("ledger_seq", { mode: "number" }).notNull(),
    headHash: text("head_hash").notNull(),
    recordedAt: tstz("recorded_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.copyId, t.round] }),
    unique("card_withdrawals_head_hash_key").on(t.headHash),
    unique("card_withdrawals_ledger_seq_key").on(t.ledgerSeq),
    check("card_withdrawals_numbers_check", sql`round > 0 and ledger_seq > 0`),
    check("card_withdrawals_hash_check", hex64("head_hash")),
    check("card_withdrawals_times_check", usableTimes("recorded_at")),
  ],
);

/**
 * An owner's decision to turn a restricted edition or card back on. Append-only. It counts only in the
 * transaction that writes it and only for a restriction that began earlier (triggers).
 */
export const reinstatements = pgTable(
  "reinstatements",
  {
    id: text("id").primaryKey(),
    subjectKind: text("subject_kind").notNull(), // edition | copy
    subjectId: text("subject_id").notNull(),
    decidedBy: text("decided_by").notNull(),
    decidedByKind: text("decided_by_kind").notNull().default("human"),
    /** Where the decision is written down, for example a ticket id. */
    decisionRef: text("decision_ref").notNull(),
    /** Both set by trigger. */
    createdAt: createdAtColumn(),
    transactionId: text("transaction_id").notNull().default(""),
  },
  (t) => [
    index("reinstatements_subject_idx").on(t.subjectKind, t.subjectId, t.createdAt),
    index("reinstatements_decided_by_idx").on(t.decidedBy),
    foreignKey({
      name: "reinstatements_human_owner_fk",
      columns: [t.decidedBy, t.decidedByKind],
      foreignColumns: [authUsers.id, authUsers.principalKind],
    }),
    check("reinstatements_id_check", opaqueId("id")),
    check("reinstatements_subject_check", opaqueId("subject_id")),
    check("reinstatements_times_check", usableTimes("created_at")),
    check("reinstatements_subject_kind_check", oneOf("subject_kind", ["edition", "copy"])),
    check("reinstatements_human_only_check", sql`decided_by_kind = 'human'`),
    check("reinstatements_decision_ref_check", reasonCode("decision_ref")),
  ],
);

const nineFields = () => ({
  editionId: text("edition_id").notNull(),
  releaseEpoch: integer("release_epoch").notNull(),
  gitSha: text("git_sha").notNull(),
  deploymentId: text("deployment_id").notNull(),
  envConfigDigest: text("env_config_digest").notNull(),
  bundleSha256: text("bundle_sha256").notNull(),
  releaseRev: integer("release_rev").notNull(),
  rightsRev: integer("rights_rev").notNull(),
  receiptId: text("receipt_id").notNull(),
});

/**
 * Publication approval envelope. The nine bound fields and the nonce are frozen at proposal
 * (trigger). `expires_at` and the approver's WebAuthn assertion are written once, on approval.
 */
export const publicationApprovals = pgTable(
  "publication_approvals",
  {
    approvalId: text("approval_id").primaryKey(),
    ...nineFields(),
    preSignedRollbackTargets: jsonb("pre_signed_rollback_targets").$type<string[]>().notNull(),
    nonce: text("nonce").notNull(),
    status: text("status").notNull().default("proposed"), // proposed | approved | denied | revoked
    proposerId: text("proposer_id")
      .notNull()
      .references(() => authUsers.id),
    approverId: text("approver_id"),
    approverKind: text("approver_kind").notNull().default("human"),
    /** Digest the approver's authenticator signed. */
    envelopeDigest: text("envelope_digest"),
    /** WebAuthn assertion (credential id, authenticator data, client data, signature). */
    signature: jsonb("signature").$type<Record<string, string>>(),
    proposedAt: tstz("proposed_at").notNull().defaultNow(),
    decidedAt: tstz("decided_at"),
    expiresAt: tstz("expires_at"),
    /** Set when an approval is withdrawn before use, or its approver or passkey is removed. */
    revokedAt: tstz("revoked_at"),
    revokedBy: text("revoked_by"),
    revokedByKind: text("revoked_by_kind").notNull().default("human"),
  },
  (t) => [
    uniqueIndex("publication_approvals_nonce_idx").on(t.nonce),
    index("publication_approvals_edition_idx").on(t.editionId, t.proposedAt),
    index("publication_approvals_approver_idx").on(t.approverId).where(sql`status = 'approved'`),
    index("publication_approvals_open_idx").on(t.proposedAt).where(sql`status = 'proposed'`),
    unique("publication_approvals_envelope_key").on(
      t.approvalId,
      t.editionId,
      t.releaseEpoch,
      t.gitSha,
      t.deploymentId,
      t.envConfigDigest,
      t.bundleSha256,
      t.releaseRev,
      t.rightsRev,
      t.receiptId,
      t.nonce,
    ),
    foreignKey({
      name: "publication_approvals_human_approver_fk",
      columns: [t.approverId, t.approverKind],
      foreignColumns: [authUsers.id, authUsers.principalKind],
    }),
    foreignKey({
      name: "publication_approvals_human_revoker_fk",
      columns: [t.revokedBy, t.revokedByKind],
      foreignColumns: [authUsers.id, authUsers.principalKind],
    }),
    check("publication_approvals_id_check", opaqueId("approval_id")),
    check("publication_approvals_edition_check", opaqueId("edition_id")),
    check("publication_approvals_deployment_check", opaqueId("deployment_id")),
    check("publication_approvals_receipt_check", opaqueId("receipt_id")),
    // A base64url nonce can start with a dash or underscore.
    check("publication_approvals_nonce_check", sql`nonce ~ '^[A-Za-z0-9_-]{1,128}$'`),
    check("publication_approvals_digest_check", hex64("envelope_digest")),
    check("publication_approvals_times_check", usableTimes("proposed_at", "decided_at", "expires_at", "revoked_at")),
    check("publication_approvals_revoker_kind_check", sql`revoked_by_kind = 'human'`),
    check("publication_approvals_status_check", oneOf("status", ["proposed", "approved", "denied", "revoked"])),
    check("publication_approvals_approver_kind_check", sql`approver_kind = 'human'`),
    check("publication_approvals_separation_check", sql`approver_id is null or approver_id <> proposer_id`),
    check(
      "publication_approvals_shape_check",
      sql`case status
        when 'proposed' then approver_id is null and decided_at is null and expires_at is null and signature is null and envelope_digest is null
        when 'denied' then approver_id is not null and decided_at is not null and signature is null and envelope_digest is null and expires_at is null
        else approver_id is not null and decided_at is not null and signature is not null and envelope_digest is not null and expires_at is not null
      end`,
    ),
    check(
      "publication_approvals_revoked_check",
      sql`(status = 'revoked') = (revoked_at is not null) and (status = 'revoked') = (revoked_by is not null)`,
    ),
    check(
      "publication_approvals_expiry_check",
      sql`expires_at is null or (expires_at > decided_at and expires_at <= decided_at + interval '4 hours')`,
    ),
    check("publication_approvals_git_sha_check", sql`git_sha ~ '^[0-9a-f]{7,64}$'`),
    check("publication_approvals_env_digest_check", hex64("env_config_digest")),
    check("publication_approvals_bundle_sha256_check", hex64("bundle_sha256")),
    check("publication_approvals_revisions_check", sql`release_epoch >= 0 and release_rev >= 0 and rights_rev >= 0`),
    check(
      "publication_approvals_rollback_targets_check",
      sql`jsonb_typeof(pre_signed_rollback_targets) = 'array' and not jsonb_path_exists(pre_signed_rollback_targets,
        'strict $[*] ? (@.type() != "string" || !(@ like_regex "^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$"))')`,
    ),
    check(
      "publication_approvals_signature_check",
      sql`signature is null or (jsonb_typeof(signature) = 'object' and signature ? 'credentialId'
        and signature - array['credentialId', 'publicKey', 'authenticatorData', 'clientDataJSON', 'signature'] = '{}'::jsonb
        and not jsonb_path_exists(signature, 'strict $.* ? (@.type() != "string" || !(@ like_regex "^[A-Za-z0-9_+/-]+=*$"))'))`,
    ),
  ],
);

/**
 * One row per spent approval. The primary key makes a second use impossible, and the composite
 * foreign key means the row can only repeat the exact envelope that was approved.
 */
export const consumedApprovals = pgTable(
  "consumed_approvals",
  {
    approvalId: text("approval_id").primaryKey(),
    ...nineFields(),
    nonce: text("nonce").notNull(),
    consumedBy: text("consumed_by").notNull(),
    consumedAt: tstz("consumed_at").notNull().defaultNow(),
  },
  (t) => [
    check("consumed_approvals_actor_check", opaqueId("consumed_by")),
    check("consumed_approvals_times_check", usableTimes("consumed_at")),
    uniqueIndex("consumed_approvals_nonce_idx").on(t.nonce),
    foreignKey({
      name: "consumed_approvals_envelope_fk",
      columns: [
        t.approvalId,
        t.editionId,
        t.releaseEpoch,
        t.gitSha,
        t.deploymentId,
        t.envConfigDigest,
        t.bundleSha256,
        t.releaseRev,
        t.rightsRev,
        t.receiptId,
        t.nonce,
      ],
      foreignColumns: [
        publicationApprovals.approvalId,
        publicationApprovals.editionId,
        publicationApprovals.releaseEpoch,
        publicationApprovals.gitSha,
        publicationApprovals.deploymentId,
        publicationApprovals.envConfigDigest,
        publicationApprovals.bundleSha256,
        publicationApprovals.releaseRev,
        publicationApprovals.rightsRev,
        publicationApprovals.receiptId,
        publicationApprovals.nonce,
      ],
    }),
  ],
);
