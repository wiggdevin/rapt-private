CREATE TABLE "auth_accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_accounts_no_password_check" CHECK (password is null and provider_id <> 'credential')
);
--> statement-breakpoint
CREATE TABLE "auth_enrollment_invites" (
	"id" text PRIMARY KEY NOT NULL,
	"token_sha256" text NOT NULL,
	"user_id" text NOT NULL,
	"user_kind" text DEFAULT 'human' NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "auth_enrollment_invites_token_check" CHECK ("token_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "auth_enrollment_invites_expiry_check" CHECK (expires_at > created_at and expires_at <= created_at + interval '24 hours'),
	CONSTRAINT "auth_enrollment_invites_human_only_check" CHECK (user_kind = 'human')
);
--> statement-breakpoint
CREATE TABLE "auth_passkeys" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text,
	"public_key" text NOT NULL,
	"user_id" text NOT NULL,
	"user_kind" text DEFAULT 'human' NOT NULL,
	"credential_id" text NOT NULL,
	"counter" bigint NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean NOT NULL,
	"transports" text,
	"aaguid" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_passkeys_id_user_key" UNIQUE("id","user_id"),
	CONSTRAINT "auth_passkeys_human_only_check" CHECK (user_kind = 'human')
);
--> statement-breakpoint
CREATE TABLE "auth_rate_limits" (
	"key" text PRIMARY KEY NOT NULL,
	"count" integer NOT NULL,
	"window_ends_at" timestamp with time zone NOT NULL,
	CONSTRAINT "auth_rate_limits_count_check" CHECK (count >= 1)
);
--> statement-breakpoint
CREATE TABLE "auth_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"token" text NOT NULL,
	"user_id" text NOT NULL,
	"user_kind" text DEFAULT 'human' NOT NULL,
	"passkey_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_sessions_human_only_check" CHECK (user_kind = 'human')
);
--> statement-breakpoint
CREATE TABLE "auth_users" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"role" text NOT NULL,
	"principal_kind" text GENERATED ALWAYS AS (case when role = 'agent' then 'agent' else 'human' end) STORED NOT NULL,
	"disabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_users_id_kind_key" UNIQUE("id","principal_kind"),
	CONSTRAINT "auth_users_role_check" CHECK ("role" in ('owner', 'operator', 'agent')),
	CONSTRAINT "auth_users_email_lowercase_check" CHECK (email = lower(email))
);
--> statement-breakpoint
CREATE TABLE "auth_verifications" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inventory_movements" (
	"id" text PRIMARY KEY NOT NULL,
	"sku" text NOT NULL,
	"delta" integer NOT NULL,
	"kind" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"reason_code" text,
	"actor_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_movements_kind_check" CHECK ("kind" in ('received', 'sold', 'damaged', 'adjustment', 'returned')),
	CONSTRAINT "inventory_movements_delta_check" CHECK (delta <> 0 and (kind not in ('received', 'returned') or delta > 0) and (kind not in ('sold', 'damaged') or delta < 0)),
	CONSTRAINT "inventory_movements_reason_check" CHECK (("reason_code" is null or "reason_code" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
CREATE TABLE "inventory_reservations" (
	"id" text PRIMARY KEY NOT NULL,
	"sku" text NOT NULL,
	"reference" text NOT NULL,
	"quantity" integer NOT NULL,
	"status" text DEFAULT 'held' NOT NULL,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "inventory_reservations_status_check" CHECK ("status" in ('held', 'committed', 'released')),
	CONSTRAINT "inventory_reservations_quantity_check" CHECK (quantity > 0),
	CONSTRAINT "inventory_reservations_settled_check" CHECK ((status = 'held') = (settled_at is null))
);
--> statement-breakpoint
CREATE TABLE "print_inventory" (
	"sku" text PRIMARY KEY NOT NULL,
	"edition_id" text NOT NULL,
	"vendor" text NOT NULL,
	"stock_mode" text DEFAULT 'pod_unlimited' NOT NULL,
	"on_hand_qty" integer DEFAULT 0 NOT NULL,
	"reserved_qty" integer DEFAULT 0 NOT NULL,
	"reorder_threshold" integer DEFAULT 50 NOT NULL,
	"unit_cost_cents" integer NOT NULL,
	"retail_price_cents" integer NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "print_inventory_sku_edition_key" UNIQUE("sku","edition_id"),
	CONSTRAINT "print_inventory_vendor_check" CHECK ("vendor" in ('prodigi', 'truesense', 'cardly', 'local_la')),
	CONSTRAINT "print_inventory_stock_mode_check" CHECK ("stock_mode" in ('pod_unlimited', 'physical_stock')),
	CONSTRAINT "print_inventory_quantities_check" CHECK (reserved_qty >= 0 and on_hand_qty >= reserved_qty and reorder_threshold >= 0 and (stock_mode = 'physical_stock' or on_hand_qty = 0)),
	CONSTRAINT "print_inventory_money_check" CHECK (unit_cost_cents >= 0 and retail_price_cents >= 0),
	CONSTRAINT "print_inventory_currency_check" CHECK (currency ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
CREATE TABLE "card_batches" (
	"id" text PRIMARY KEY NOT NULL,
	"edition_id" text NOT NULL,
	"key_id" text NOT NULL,
	"quantity" integer NOT NULL,
	"minted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_batches_id_edition_key" UNIQUE("id","edition_id","key_id"),
	CONSTRAINT "card_batches_quantity_check" CHECK (quantity > 0)
);
--> statement-breakpoint
CREATE TABLE "card_entitlements" (
	"copy_id" text PRIMARY KEY NOT NULL,
	"order_id" text,
	"order_item_id" text,
	"order_generation" integer,
	"edition_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"key_id" text NOT NULL,
	"secret_hmac_hex" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"personalized_media_prefix" text,
	"restricted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_entitlements_generation_check" CHECK ((order_id is null) = (order_generation is null)),
	CONSTRAINT "card_entitlements_item_check" CHECK (order_item_id is null or order_id is not null),
	CONSTRAINT "card_entitlements_status_check" CHECK ("status" in ('active', 'pending_durable', 'withdrawn')),
	CONSTRAINT "card_entitlements_hmac_check" CHECK ("secret_hmac_hex" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "card_entitlements_media_prefix_check" CHECK (personalized_media_prefix is null or (order_id is not null and starts_with(personalized_media_prefix, 'orders/' || order_id || '/') and personalized_media_prefix ~ '^([A-Za-z0-9_-]+/)+$'))
);
--> statement-breakpoint
CREATE TABLE "consumed_approvals" (
	"approval_id" text PRIMARY KEY NOT NULL,
	"edition_id" text NOT NULL,
	"release_epoch" integer NOT NULL,
	"git_sha" text NOT NULL,
	"deployment_id" text NOT NULL,
	"env_config_digest" text NOT NULL,
	"bundle_sha256" text NOT NULL,
	"release_rev" integer NOT NULL,
	"rights_rev" integer NOT NULL,
	"receipt_id" text NOT NULL,
	"nonce" text NOT NULL,
	"consumed_by" text NOT NULL,
	"consumed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "edition_pointers" (
	"edition_id" text PRIMARY KEY NOT NULL,
	"design_id" text NOT NULL,
	"bundle_sha256" text NOT NULL,
	"bundle_url" text NOT NULL,
	"min_shell_version" text NOT NULL,
	"generic_public" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"publication_rev" integer DEFAULT 1 NOT NULL,
	"rights_rev" integer DEFAULT 1 NOT NULL,
	"release_epoch" integer DEFAULT 1 NOT NULL,
	"restricted_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "edition_pointers_status_check" CHECK ("status" in ('active', 'pending_durable', 'withdrawn')),
	CONSTRAINT "edition_pointers_bundle_sha256_check" CHECK ("bundle_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "edition_pointers_revisions_check" CHECK (publication_rev >= 0 and rights_rev >= 0 and release_epoch >= 0)
);
--> statement-breakpoint
CREATE TABLE "ledger_entries" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ledger_entries_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"op_id" text NOT NULL,
	"op_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"release_epoch" integer NOT NULL,
	"durable_log_ref" text NOT NULL,
	"reason_code" text,
	"actor_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_entries_op_type_check" CHECK ("op_type" in ('WITHDRAW_EDITION', 'WITHDRAW_COPY', 'DELETE_ORDER', 'EPOCH_INCREMENT', 'EDITION_POINTER_SET', 'BATCH_MINTED', 'CREDENTIAL_MAPPED', 'REINSTATE_EDITION', 'REINSTATE_COPY', 'BASELINE_CHECKPOINT')),
	CONSTRAINT "ledger_entries_reason_check" CHECK (("reason_code" is null or "reason_code" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
CREATE TABLE "publication_approvals" (
	"approval_id" text PRIMARY KEY NOT NULL,
	"edition_id" text NOT NULL,
	"release_epoch" integer NOT NULL,
	"git_sha" text NOT NULL,
	"deployment_id" text NOT NULL,
	"env_config_digest" text NOT NULL,
	"bundle_sha256" text NOT NULL,
	"release_rev" integer NOT NULL,
	"rights_rev" integer NOT NULL,
	"receipt_id" text NOT NULL,
	"pre_signed_rollback_targets" jsonb NOT NULL,
	"nonce" text NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"proposer_id" text NOT NULL,
	"approver_id" text,
	"approver_kind" text DEFAULT 'human' NOT NULL,
	"envelope_digest" text,
	"signature" jsonb,
	"proposed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"revoked_by_kind" text DEFAULT 'human' NOT NULL,
	CONSTRAINT "publication_approvals_envelope_key" UNIQUE("approval_id","edition_id","release_epoch","git_sha","deployment_id","env_config_digest","bundle_sha256","release_rev","rights_rev","receipt_id","nonce"),
	CONSTRAINT "publication_approvals_revoker_kind_check" CHECK (revoked_by_kind = 'human'),
	CONSTRAINT "publication_approvals_status_check" CHECK ("status" in ('proposed', 'approved', 'denied', 'revoked')),
	CONSTRAINT "publication_approvals_approver_kind_check" CHECK (approver_kind = 'human'),
	CONSTRAINT "publication_approvals_separation_check" CHECK (approver_id is null or approver_id <> proposer_id),
	CONSTRAINT "publication_approvals_shape_check" CHECK (case status
        when 'proposed' then approver_id is null and decided_at is null and expires_at is null and signature is null and envelope_digest is null
        when 'denied' then approver_id is not null and decided_at is not null and signature is null and expires_at is null
        else approver_id is not null and decided_at is not null and signature is not null and envelope_digest is not null and expires_at is not null
      end),
	CONSTRAINT "publication_approvals_revoked_check" CHECK ((status = 'revoked') = (revoked_at is not null) and (status = 'revoked') = (revoked_by is not null)),
	CONSTRAINT "publication_approvals_expiry_check" CHECK (expires_at is null or (expires_at > decided_at and expires_at <= decided_at + interval '4 hours')),
	CONSTRAINT "publication_approvals_git_sha_check" CHECK (git_sha ~ '^[0-9a-f]{7,64}$'),
	CONSTRAINT "publication_approvals_env_digest_check" CHECK ("env_config_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "publication_approvals_bundle_sha256_check" CHECK ("bundle_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "publication_approvals_revisions_check" CHECK (release_epoch >= 0 and release_rev >= 0 and rights_rev >= 0),
	CONSTRAINT "publication_approvals_rollback_targets_check" CHECK (jsonb_typeof(pre_signed_rollback_targets) = 'array')
);
--> statement-breakpoint
CREATE TABLE "reinstatements" (
	"id" text PRIMARY KEY NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" text NOT NULL,
	"decided_by" text NOT NULL,
	"decided_by_kind" text DEFAULT 'human' NOT NULL,
	"decision_ref" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"transaction_id" text DEFAULT '' NOT NULL,
	CONSTRAINT "reinstatements_subject_kind_check" CHECK ("subject_kind" in ('edition', 'copy')),
	CONSTRAINT "reinstatements_human_only_check" CHECK (decided_by_kind = 'human'),
	CONSTRAINT "reinstatements_decision_ref_check" CHECK (("decision_ref" is null or "decision_ref" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
CREATE TABLE "customers" (
	"id" text PRIMARY KEY NOT NULL,
	"email" text,
	"name" text,
	"stripe_customer_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"erased_at" timestamp with time zone,
	CONSTRAINT "customers_email_lowercase_check" CHECK (email = lower(email)),
	CONSTRAINT "customers_erasure_check" CHECK ((erased_at is null and email is not null) or (erased_at is not null and email is null and name is null))
);
--> statement-breakpoint
CREATE TABLE "order_items" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"line_number" integer NOT NULL,
	"sku" text NOT NULL,
	"edition_id" text NOT NULL,
	"quantity" integer NOT NULL,
	"unit_price_cents" integer NOT NULL,
	"personalized" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_items_id_order_key" UNIQUE("id","order_id"),
	CONSTRAINT "order_items_quantity_check" CHECK (line_number >= 1 and quantity between 1 and 100),
	CONSTRAINT "order_items_price_check" CHECK (unit_price_cents >= 0)
);
--> statement-breakpoint
CREATE TABLE "order_recipients" (
	"order_id" text PRIMARY KEY NOT NULL,
	"recipient_name" text NOT NULL,
	"address_line1" text NOT NULL,
	"address_line2" text,
	"city" text NOT NULL,
	"state" text,
	"postal_code" text NOT NULL,
	"country_code" text NOT NULL,
	"recipient_email" text,
	"recipient_phone" text,
	"gift_from_name" text,
	"gift_message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_recipients_country_check" CHECK (country_code ~ '^[A-Z]{2}$'),
	CONSTRAINT "order_recipients_message_length_check" CHECK (gift_message is null or length(gift_message) <= 1000)
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" text PRIMARY KEY NOT NULL,
	"customer_id" text NOT NULL,
	"status" text DEFAULT 'pending_payment' NOT NULL,
	"stripe_checkout_session_id" text,
	"currency" text DEFAULT 'USD' NOT NULL,
	"subtotal_cents" integer NOT NULL,
	"discount_cents" integer DEFAULT 0 NOT NULL,
	"shipping_cents" integer DEFAULT 0 NOT NULL,
	"tax_cents" integer DEFAULT 0 NOT NULL,
	"total_cents" integer NOT NULL,
	"fulfillment_mode" text DEFAULT 'ship_to_buyer_blank_envelope' NOT NULL,
	"paid_at" timestamp with time zone,
	"photo_expires_at" timestamp with time zone,
	"deletion_state" text DEFAULT 'ACTIVE' NOT NULL,
	"order_generation" integer DEFAULT 1 NOT NULL,
	"in_flight_promotions" integer DEFAULT 0 NOT NULL,
	"durable_delete_recorded_at" timestamp with time zone,
	"deletion_started_at" timestamp with time zone,
	"deletion_horizon_expires_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orders_id_check" CHECK ("id" ~ '^[A-Za-z0-9_-]{1,64}$'),
	CONSTRAINT "orders_status_check" CHECK ("status" in ('pending_payment', 'payment_failed', 'paid', 'generating', 'qa_flagged', 'printing', 'shipped', 'delivered', 'refunded', 'canceled')),
	CONSTRAINT "orders_paid_check" CHECK (status in ('pending_payment', 'payment_failed', 'canceled') or paid_at is not null),
	CONSTRAINT "orders_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "orders_money_check" CHECK (subtotal_cents >= 0 and discount_cents >= 0 and shipping_cents >= 0 and tax_cents >= 0 and total_cents >= 0 and total_cents = subtotal_cents - discount_cents + shipping_cents + tax_cents),
	CONSTRAINT "orders_fulfillment_mode_check" CHECK ("fulfillment_mode" in ('ship_to_buyer_blank_envelope', 'direct_gift_mail')),
	CONSTRAINT "orders_generation_check" CHECK (order_generation >= 1 and in_flight_promotions >= 0),
	CONSTRAINT "orders_deletion_shape_check" CHECK (case deletion_state
        when 'ACTIVE' then deletion_started_at is null and deletion_horizon_expires_at is null and durable_delete_recorded_at is null and deleted_at is null
        when 'DELETING' then deletion_started_at is not null and deletion_horizon_expires_at is not null and deleted_at is null
        when 'DELETED' then deletion_started_at is not null and deletion_horizon_expires_at is not null and durable_delete_recorded_at is not null and deleted_at is not null and in_flight_promotions = 0
        else false
      end)
);
--> statement-breakpoint
CREATE TABLE "disputes" (
	"id" text PRIMARY KEY NOT NULL,
	"payment_id" text NOT NULL,
	"stripe_dispute_id" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"status" text NOT NULL,
	"reason_code" text,
	"evidence_due_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "disputes_status_check" CHECK ("status" in ('warning_needs_response', 'warning_under_review', 'warning_closed', 'needs_response', 'under_review', 'won', 'lost', 'prevented')),
	CONSTRAINT "disputes_amount_check" CHECK (amount_cents >= 0),
	CONSTRAINT "disputes_reason_check" CHECK (("reason_code" is null or "reason_code" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
CREATE TABLE "payment_restrictions" (
	"id" text PRIMARY KEY NOT NULL,
	"stripe_payment_intent_id" text NOT NULL,
	"kind" text NOT NULL,
	"provider_ref" text NOT NULL,
	"reason_code" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_restrictions_kind_check" CHECK ("kind" in ('refund', 'dispute')),
	CONSTRAINT "payment_restrictions_ids_check" CHECK (stripe_payment_intent_id ~ '^[A-Za-z0-9_-]{1,255}$' and provider_ref ~ '^[A-Za-z0-9_-]{1,255}$'),
	CONSTRAINT "payment_restrictions_reason_check" CHECK (("reason_code" is null or "reason_code" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"stripe_payment_intent_id" text NOT NULL,
	"stripe_charge_id" text,
	"amount_cents" integer NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"status" text NOT NULL,
	"failure_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payments_status_check" CHECK ("status" in ('pending', 'succeeded', 'failed', 'canceled')),
	CONSTRAINT "payments_amount_check" CHECK (amount_cents >= 0),
	CONSTRAINT "payments_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "payments_failure_code_check" CHECK (("failure_code" is null or "failure_code" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
CREATE TABLE "refunds" (
	"id" text PRIMARY KEY NOT NULL,
	"payment_id" text NOT NULL,
	"stripe_refund_id" text,
	"idempotency_key" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"reason_code" text,
	"requested_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "refunds_status_check" CHECK ("status" in ('pending', 'requires_action', 'succeeded', 'failed', 'canceled')),
	CONSTRAINT "refunds_amount_check" CHECK (amount_cents > 0),
	CONSTRAINT "refunds_stripe_id_check" CHECK (status <> 'succeeded' or stripe_refund_id is not null),
	CONSTRAINT "refunds_reason_check" CHECK (("reason_code" is null or "reason_code" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
CREATE TABLE "print_events" (
	"id" text PRIMARY KEY NOT NULL,
	"print_job_id" text NOT NULL,
	"vendor" text NOT NULL,
	"vendor_event_id" text NOT NULL,
	"status" text NOT NULL,
	"reason_code" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "print_events_status_check" CHECK ("status" in ('accepted', 'in_production', 'shipped', 'delivered', 'cancelled', 'failed')),
	CONSTRAINT "print_events_reason_check" CHECK (("reason_code" is null or "reason_code" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
CREATE TABLE "print_job_items" (
	"print_job_id" text NOT NULL,
	"order_item_id" text NOT NULL,
	"order_id" text NOT NULL,
	"copies" integer NOT NULL,
	"artwork_sha256" text,
	CONSTRAINT "print_job_items_print_job_id_order_item_id_pk" PRIMARY KEY("print_job_id","order_item_id"),
	CONSTRAINT "print_job_items_copies_check" CHECK (copies between 1 and 100),
	CONSTRAINT "print_job_items_artwork_check" CHECK (artwork_sha256 is null or "artwork_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "print_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"order_generation" integer NOT NULL,
	"vendor" text NOT NULL,
	"vendor_order_id" text,
	"idempotency_key" text NOT NULL,
	"fulfillment_mode" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"cost_cents" integer,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"last_error_code" text,
	"tracking_number" text,
	"tracking_url" text,
	"submitted_at" timestamp with time zone,
	"shipped_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "print_jobs_id_vendor_key" UNIQUE("id","vendor"),
	CONSTRAINT "print_jobs_id_order_key" UNIQUE("id","order_id"),
	CONSTRAINT "print_jobs_vendor_check" CHECK ("vendor" in ('prodigi', 'truesense', 'cardly', 'local_la')),
	CONSTRAINT "print_jobs_status_check" CHECK ("status" in ('queued', 'submitting', 'accepted', 'in_production', 'shipped', 'delivered', 'cancelled', 'failed')),
	CONSTRAINT "print_jobs_fulfillment_mode_check" CHECK ("fulfillment_mode" in ('ship_to_buyer_blank_envelope', 'direct_gift_mail')),
	CONSTRAINT "print_jobs_vendor_order_check" CHECK (status not in ('accepted', 'in_production', 'shipped', 'delivered') or vendor_order_id is not null),
	CONSTRAINT "print_jobs_lease_check" CHECK ((status = 'submitting') = (lease_owner is not null and lease_expires_at is not null)),
	CONSTRAINT "print_jobs_counts_check" CHECK (attempts >= 0 and (cost_cents is null or cost_cents >= 0)),
	CONSTRAINT "print_jobs_error_code_check" CHECK (("last_error_code" is null or "last_error_code" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
CREATE TABLE "mode_b_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"order_generation" integer NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"staging_key" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"ai_vendor_job_id" text,
	"priority" integer DEFAULT 100 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"run_count" integer DEFAULT 0 NOT NULL,
	"last_error_code" text,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mode_b_jobs_staging_key_check" CHECK (staging_key = 'staging/' || order_id || '/' || order_generation || '/' || attempt),
	CONSTRAINT "mode_b_jobs_status_check" CHECK ("status" in ('queued', 'running', 'qa_passed', 'qa_flagged', 'promoted', 'cancelled', 'rejected_stale', 'failed')),
	CONSTRAINT "mode_b_jobs_lease_check" CHECK ((status = 'running') = (lease_owner is not null and lease_expires_at is not null)),
	CONSTRAINT "mode_b_jobs_numbers_check" CHECK (run_count >= 0),
	CONSTRAINT "mode_b_jobs_error_code_check" CHECK (("last_error_code" is null or "last_error_code" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
CREATE TABLE "registered_media_copies" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"order_item_id" text,
	"order_generation" integer NOT NULL,
	"location" text NOT NULL,
	"reference" text NOT NULL,
	"content_sha256" text,
	"registered_by" text,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "registered_media_copies_location_check" CHECK ("location" in ('internal', 'ai_vendor', 'downloaded_print_composite', 'print_vendor')),
	CONSTRAINT "registered_media_copies_internal_key_check" CHECK (location <> 'internal' or starts_with(reference, 'staging/' || order_id || '/') or starts_with(reference, 'orders/' || order_id || '/')),
	CONSTRAINT "registered_media_copies_sha256_check" CHECK (content_sha256 is null or "content_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "staging_upload_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"order_item_id" text NOT NULL,
	"order_generation" integer NOT NULL,
	"attempt" integer NOT NULL,
	"object_key" text NOT NULL,
	"max_bytes" bigint NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "staging_upload_grants_attempt_key" UNIQUE("order_id","order_generation","attempt"),
	CONSTRAINT "staging_upload_grants_key_check" CHECK (object_key = 'staging/' || order_id || '/' || order_generation || '/' || attempt),
	CONSTRAINT "staging_upload_grants_numbers_check" CHECK (attempt >= 1 and max_bytes > 0),
	CONSTRAINT "staging_upload_grants_expiry_check" CHECK (expires_at > issued_at and expires_at <= issued_at + interval '1 hour')
);
--> statement-breakpoint
CREATE TABLE "copy_deletion_confirmations" (
	"copy_id" text PRIMARY KEY NOT NULL,
	"confirmed_at" timestamp with time zone NOT NULL,
	"confirmed_by" text NOT NULL,
	"evidence_ref" text NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "copy_deletion_confirmations_evidence_check" CHECK (("evidence_ref" is null or "evidence_ref" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
CREATE TABLE "deletion_external_copies" (
	"receipt_id" text NOT NULL,
	"copy_kind" text NOT NULL,
	"status" text NOT NULL,
	"confirmed_at" timestamp with time zone,
	"confirmed_by" text,
	"evidence_ref" text,
	CONSTRAINT "deletion_external_copies_receipt_id_copy_kind_pk" PRIMARY KEY("receipt_id","copy_kind"),
	CONSTRAINT "deletion_external_copies_kind_check" CHECK ("copy_kind" in ('ai_vendor', 'downloaded_print_composite', 'print_vendor')),
	CONSTRAINT "deletion_external_copies_status_check" CHECK ("status" in ('not_applicable', 'outstanding', 'confirmed')),
	CONSTRAINT "deletion_external_copies_confirmed_check" CHECK ((status = 'confirmed') = (confirmed_at is not null))
);
--> statement-breakpoint
CREATE TABLE "deletion_receipt_revisions" (
	"receipt_id" text NOT NULL,
	"revision" integer NOT NULL,
	"status" text NOT NULL,
	"internal_prefix_empty_verified_at" timestamp with time zone NOT NULL,
	"finalized_at" timestamp with time zone,
	"lines" jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deletion_receipt_revisions_receipt_id_revision_pk" PRIMARY KEY("receipt_id","revision")
);
--> statement-breakpoint
CREATE TABLE "deletion_receipts" (
	"receipt_id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"order_generation" integer NOT NULL,
	"status" text NOT NULL,
	"internal_prefix_empty_verified_at" timestamp with time zone NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finalized_at" timestamp with time zone,
	CONSTRAINT "deletion_receipts_id_check" CHECK (receipt_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'),
	CONSTRAINT "deletion_receipts_status_check" CHECK ("status" in ('PROVISIONAL', 'FINAL')),
	CONSTRAINT "deletion_receipts_finalized_check" CHECK ((status = 'FINAL') = (finalized_at is not null))
);
--> statement-breakpoint
CREATE TABLE "email_events" (
	"provider_event_id" text PRIMARY KEY NOT NULL,
	"provider_message_id" text NOT NULL,
	"type" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_events_type_check" CHECK ("type" in ('delivered', 'delayed', 'bounced', 'complained', 'failed', 'suppressed'))
);
--> statement-breakpoint
CREATE TABLE "email_outbox" (
	"id" text PRIMARY KEY NOT NULL,
	"template_name" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"order_id" text,
	"order_generation" integer,
	"customer_id" text,
	"deletion_receipt_id" text,
	"recipient_email" text,
	"template_refs" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"provider_message_id" text,
	"last_error_code" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_outbox_generation_check" CHECK ((order_id is null) = (order_generation is null)),
	CONSTRAINT "email_outbox_receipt_check" CHECK ((template_name = 'deletion_receipt') = (deletion_receipt_id is not null) and (deletion_receipt_id is null or order_id is not null)),
	CONSTRAINT "email_outbox_template_check" CHECK (template_name ~ '^[a-z][a-z0-9_]{1,63}$'),
	CONSTRAINT "email_outbox_status_check" CHECK ("status" in ('pending', 'sending', 'sent', 'failed', 'suppressed', 'canceled')),
	CONSTRAINT "email_outbox_recipient_check" CHECK ((status in ('pending', 'sending')) = (recipient_email is not null)),
	CONSTRAINT "email_outbox_sent_check" CHECK ((status = 'sent') = (sent_at is not null)),
	CONSTRAINT "email_outbox_attempts_check" CHECK (attempts >= 0),
	CONSTRAINT "email_outbox_refs_check" CHECK (jsonb_typeof(template_refs) = 'object' and position('@' in template_refs::text) = 0 and length(template_refs::text) <= 2000),
	CONSTRAINT "email_outbox_error_code_check" CHECK (("last_error_code" is null or "last_error_code" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
CREATE TABLE "email_suppressions" (
	"email_hmac_hex" text PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_suppressions_hmac_check" CHECK ("email_hmac_hex" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "email_suppressions_reason_check" CHECK ("reason" in ('bounced', 'complained', 'unsubscribed', 'manual'))
);
--> statement-breakpoint
CREATE TABLE "crm_contact_tags" (
	"contact_id" text NOT NULL,
	"tag_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crm_contact_tags_contact_id_tag_id_pk" PRIMARY KEY("contact_id","tag_id")
);
--> statement-breakpoint
CREATE TABLE "crm_contacts" (
	"id" text PRIMARY KEY NOT NULL,
	"customer_id" text,
	"kind" text NOT NULL,
	"display_name" text NOT NULL,
	"email" text,
	"company" text,
	"owner_id" text,
	"erased_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crm_contacts_kind_check" CHECK ("kind" in ('customer', 'retailer', 'press', 'partner', 'other')),
	CONSTRAINT "crm_contacts_email_check" CHECK (email is null or (customer_id is null and email = lower(email))),
	CONSTRAINT "crm_contacts_erased_check" CHECK (erased_at is null or (display_name = 'Erased contact' and company is null and email is null))
);
--> statement-breakpoint
CREATE TABLE "crm_interactions" (
	"id" text PRIMARY KEY NOT NULL,
	"contact_id" text NOT NULL,
	"order_id" text,
	"channel" text NOT NULL,
	"direction" text NOT NULL,
	"summary" text NOT NULL,
	"actor_id" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crm_interactions_channel_check" CHECK ("channel" in ('email', 'phone', 'meeting', 'social', 'support', 'other')),
	CONSTRAINT "crm_interactions_direction_check" CHECK ("direction" in ('inbound', 'outbound', 'internal')),
	CONSTRAINT "crm_interactions_summary_check" CHECK (length(summary) between 1 and 2000)
);
--> statement-breakpoint
CREATE TABLE "crm_notes" (
	"id" text PRIMARY KEY NOT NULL,
	"contact_id" text NOT NULL,
	"author_id" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crm_notes_body_check" CHECK (length(body) between 1 and 10000)
);
--> statement-breakpoint
CREATE TABLE "crm_tags" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "crm_tags_name_check" CHECK (name = lower(name) and length(name) between 1 and 60)
);
--> statement-breakpoint
CREATE TABLE "content_approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"content_item_id" text NOT NULL,
	"revision" integer NOT NULL,
	"author_id" text NOT NULL,
	"reviewer_id" text NOT NULL,
	"reviewer_kind" text DEFAULT 'human' NOT NULL,
	"decision" text NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_approvals_target_key" UNIQUE("id","content_item_id","revision","decision"),
	CONSTRAINT "content_approvals_decision_check" CHECK ("decision" in ('approved', 'rejected')),
	CONSTRAINT "content_approvals_reviewer_kind_check" CHECK (reviewer_kind = 'human'),
	CONSTRAINT "content_approvals_separation_check" CHECK (reviewer_id <> author_id)
);
--> statement-breakpoint
CREATE TABLE "content_items" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"edition_id" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_items_kind_check" CHECK ("kind" in ('social_post', 'story', 'video', 'email_campaign', 'site_update')),
	CONSTRAINT "content_items_status_check" CHECK ("status" in ('draft', 'in_review', 'approved', 'archived'))
);
--> statement-breakpoint
CREATE TABLE "content_posts" (
	"id" text PRIMARY KEY NOT NULL,
	"content_item_id" text NOT NULL,
	"revision" integer NOT NULL,
	"channel" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"approval_id" text,
	"approval_decision" text DEFAULT 'approved' NOT NULL,
	"scheduled_for" timestamp with time zone,
	"idempotency_key" text NOT NULL,
	"external_post_id" text,
	"external_url" text,
	"published_at" timestamp with time zone,
	"last_error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_posts_channel_check" CHECK ("channel" in ('instagram', 'tiktok', 'youtube', 'facebook', 'x', 'threads', 'pinterest', 'linkedin', 'email', 'site')),
	CONSTRAINT "content_posts_status_check" CHECK ("status" in ('draft', 'scheduled', 'publishing', 'published', 'failed', 'canceled')),
	CONSTRAINT "content_posts_approval_decision_check" CHECK (approval_decision = 'approved'),
	CONSTRAINT "content_posts_approval_required_check" CHECK (status in ('draft', 'canceled') or (approval_id is not null and scheduled_for is not null)),
	CONSTRAINT "content_posts_published_check" CHECK ((status = 'published') = (published_at is not null)),
	CONSTRAINT "content_posts_error_code_check" CHECK (("last_error_code" is null or "last_error_code" ~ '^[A-Za-z0-9_.:-]{1,120}$'))
);
--> statement-breakpoint
CREATE TABLE "content_revisions" (
	"content_item_id" text NOT NULL,
	"revision" integer NOT NULL,
	"body" text NOT NULL,
	"asset_refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"author_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_revisions_content_item_id_revision_pk" PRIMARY KEY("content_item_id","revision"),
	CONSTRAINT "content_revisions_author_key" UNIQUE("content_item_id","revision","author_id"),
	CONSTRAINT "content_revisions_revision_check" CHECK (revision >= 1),
	CONSTRAINT "content_revisions_assets_check" CHECK (jsonb_typeof(asset_refs) = 'array')
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "audit_log_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_id" text,
	"actor_kind" text NOT NULL,
	"actor_role" text,
	"action" text NOT NULL,
	"outcome" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"reason_code" text,
	"request_id" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "audit_log_actor_kind_check" CHECK ("actor_kind" in ('human', 'agent', 'system', 'anonymous')),
	CONSTRAINT "audit_log_actor_check" CHECK ((actor_kind = 'anonymous') = (actor_id is null)),
	CONSTRAINT "audit_log_action_check" CHECK (action ~ '^[a-z][a-z0-9_]*([.][a-z0-9_]+)+$'),
	CONSTRAINT "audit_log_outcome_check" CHECK ("outcome" in ('allowed', 'denied', 'failed')),
	CONSTRAINT "audit_log_target_type_check" CHECK (target_type is null or "target_type" in ('batch', 'card', 'contact', 'content', 'customer', 'deletion_receipt', 'dispute', 'edition', 'email', 'invite', 'media_copy', 'mode_b_job', 'order', 'order_item', 'passkey', 'payment', 'print_job', 'publication_approval', 'refund', 'reinstatement', 'reservation', 'session', 'sku', 'upload_grant', 'user')),
	CONSTRAINT "audit_log_target_id_check" CHECK (target_id is null or target_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$'),
	CONSTRAINT "audit_log_reason_check" CHECK (("reason_code" is null or "reason_code" ~ '^[A-Za-z0-9_.:-]{1,120}$')),
	CONSTRAINT "audit_log_details_check" CHECK (jsonb_typeof(details) = 'object' and position('@' in details::text) = 0 and length(details::text) <= 4000)
);
--> statement-breakpoint
ALTER TABLE "auth_accounts" ADD CONSTRAINT "auth_accounts_user_id_auth_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."auth_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_enrollment_invites" ADD CONSTRAINT "auth_enrollment_invites_created_by_auth_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_enrollment_invites" ADD CONSTRAINT "auth_enrollment_invites_human_user_fk" FOREIGN KEY ("user_id","user_kind") REFERENCES "public"."auth_users"("id","principal_kind") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_passkeys" ADD CONSTRAINT "auth_passkeys_human_user_fk" FOREIGN KEY ("user_id","user_kind") REFERENCES "public"."auth_users"("id","principal_kind") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_passkey_fk" FOREIGN KEY ("passkey_id","user_id") REFERENCES "public"."auth_passkeys"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_human_user_fk" FOREIGN KEY ("user_id","user_kind") REFERENCES "public"."auth_users"("id","principal_kind") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_movements" ADD CONSTRAINT "inventory_movements_sku_print_inventory_sku_fk" FOREIGN KEY ("sku") REFERENCES "public"."print_inventory"("sku") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_reservations" ADD CONSTRAINT "inventory_reservations_sku_print_inventory_sku_fk" FOREIGN KEY ("sku") REFERENCES "public"."print_inventory"("sku") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_batches" ADD CONSTRAINT "card_batches_edition_id_edition_pointers_edition_id_fk" FOREIGN KEY ("edition_id") REFERENCES "public"."edition_pointers"("edition_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_entitlements" ADD CONSTRAINT "card_entitlements_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_entitlements" ADD CONSTRAINT "card_entitlements_edition_id_edition_pointers_edition_id_fk" FOREIGN KEY ("edition_id") REFERENCES "public"."edition_pointers"("edition_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_entitlements" ADD CONSTRAINT "card_entitlements_item_fk" FOREIGN KEY ("order_item_id","order_id") REFERENCES "public"."order_items"("id","order_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "card_entitlements" ADD CONSTRAINT "card_entitlements_batch_fk" FOREIGN KEY ("batch_id","edition_id","key_id") REFERENCES "public"."card_batches"("id","edition_id","key_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "consumed_approvals" ADD CONSTRAINT "consumed_approvals_envelope_fk" FOREIGN KEY ("approval_id","edition_id","release_epoch","git_sha","deployment_id","env_config_digest","bundle_sha256","release_rev","rights_rev","receipt_id","nonce") REFERENCES "public"."publication_approvals"("approval_id","edition_id","release_epoch","git_sha","deployment_id","env_config_digest","bundle_sha256","release_rev","rights_rev","receipt_id","nonce") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publication_approvals" ADD CONSTRAINT "publication_approvals_proposer_id_auth_users_id_fk" FOREIGN KEY ("proposer_id") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publication_approvals" ADD CONSTRAINT "publication_approvals_human_approver_fk" FOREIGN KEY ("approver_id","approver_kind") REFERENCES "public"."auth_users"("id","principal_kind") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "publication_approvals" ADD CONSTRAINT "publication_approvals_human_revoker_fk" FOREIGN KEY ("revoked_by","revoked_by_kind") REFERENCES "public"."auth_users"("id","principal_kind") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reinstatements" ADD CONSTRAINT "reinstatements_human_owner_fk" FOREIGN KEY ("decided_by","decided_by_kind") REFERENCES "public"."auth_users"("id","principal_kind") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_sku_edition_fk" FOREIGN KEY ("sku","edition_id") REFERENCES "public"."print_inventory"("sku","edition_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_recipients" ADD CONSTRAINT "order_recipients_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_events" ADD CONSTRAINT "print_events_job_vendor_fk" FOREIGN KEY ("print_job_id","vendor") REFERENCES "public"."print_jobs"("id","vendor") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_job_items" ADD CONSTRAINT "print_job_items_job_fk" FOREIGN KEY ("print_job_id","order_id") REFERENCES "public"."print_jobs"("id","order_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_job_items" ADD CONSTRAINT "print_job_items_item_fk" FOREIGN KEY ("order_item_id","order_id") REFERENCES "public"."order_items"("id","order_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_jobs" ADD CONSTRAINT "print_jobs_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mode_b_jobs" ADD CONSTRAINT "mode_b_jobs_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mode_b_jobs" ADD CONSTRAINT "mode_b_jobs_grant_fk" FOREIGN KEY ("order_id","order_generation","attempt") REFERENCES "public"."staging_upload_grants"("order_id","order_generation","attempt") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "registered_media_copies" ADD CONSTRAINT "registered_media_copies_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "registered_media_copies" ADD CONSTRAINT "registered_media_copies_item_fk" FOREIGN KEY ("order_item_id","order_id") REFERENCES "public"."order_items"("id","order_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staging_upload_grants" ADD CONSTRAINT "staging_upload_grants_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "staging_upload_grants" ADD CONSTRAINT "staging_upload_grants_item_fk" FOREIGN KEY ("order_item_id","order_id") REFERENCES "public"."order_items"("id","order_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "copy_deletion_confirmations" ADD CONSTRAINT "copy_deletion_confirmations_copy_id_registered_media_copies_id_fk" FOREIGN KEY ("copy_id") REFERENCES "public"."registered_media_copies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_external_copies" ADD CONSTRAINT "deletion_external_copies_receipt_id_deletion_receipts_receipt_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."deletion_receipts"("receipt_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_receipt_revisions" ADD CONSTRAINT "deletion_receipt_revisions_receipt_id_deletion_receipts_receipt_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."deletion_receipts"("receipt_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_receipts" ADD CONSTRAINT "deletion_receipts_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_outbox" ADD CONSTRAINT "email_outbox_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_outbox" ADD CONSTRAINT "email_outbox_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_outbox" ADD CONSTRAINT "email_outbox_deletion_receipt_id_deletion_receipts_receipt_id_fk" FOREIGN KEY ("deletion_receipt_id") REFERENCES "public"."deletion_receipts"("receipt_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_contact_tags" ADD CONSTRAINT "crm_contact_tags_contact_id_crm_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."crm_contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_contact_tags" ADD CONSTRAINT "crm_contact_tags_tag_id_crm_tags_id_fk" FOREIGN KEY ("tag_id") REFERENCES "public"."crm_tags"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_contacts" ADD CONSTRAINT "crm_contacts_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_contacts" ADD CONSTRAINT "crm_contacts_owner_id_auth_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_interactions" ADD CONSTRAINT "crm_interactions_contact_id_crm_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."crm_contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_interactions" ADD CONSTRAINT "crm_interactions_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_interactions" ADD CONSTRAINT "crm_interactions_actor_id_auth_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_notes" ADD CONSTRAINT "crm_notes_contact_id_crm_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."crm_contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_notes" ADD CONSTRAINT "crm_notes_author_id_auth_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_approvals" ADD CONSTRAINT "content_approvals_revision_fk" FOREIGN KEY ("content_item_id","revision","author_id") REFERENCES "public"."content_revisions"("content_item_id","revision","author_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_approvals" ADD CONSTRAINT "content_approvals_human_reviewer_fk" FOREIGN KEY ("reviewer_id","reviewer_kind") REFERENCES "public"."auth_users"("id","principal_kind") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_items" ADD CONSTRAINT "content_items_edition_id_edition_pointers_edition_id_fk" FOREIGN KEY ("edition_id") REFERENCES "public"."edition_pointers"("edition_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_items" ADD CONSTRAINT "content_items_created_by_auth_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_posts" ADD CONSTRAINT "content_posts_revision_fk" FOREIGN KEY ("content_item_id","revision") REFERENCES "public"."content_revisions"("content_item_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_posts" ADD CONSTRAINT "content_posts_approval_fk" FOREIGN KEY ("approval_id","content_item_id","revision","approval_decision") REFERENCES "public"."content_approvals"("id","content_item_id","revision","decision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_revisions" ADD CONSTRAINT "content_revisions_content_item_id_content_items_id_fk" FOREIGN KEY ("content_item_id") REFERENCES "public"."content_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_revisions" ADD CONSTRAINT "content_revisions_author_id_auth_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."auth_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_accounts_user_idx" ON "auth_accounts" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_accounts_provider_idx" ON "auth_accounts" USING btree ("provider_id","account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_enrollment_invites_token_idx" ON "auth_enrollment_invites" USING btree ("token_sha256");--> statement-breakpoint
CREATE INDEX "auth_enrollment_invites_user_idx" ON "auth_enrollment_invites" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_passkeys_credential_idx" ON "auth_passkeys" USING btree ("credential_id");--> statement-breakpoint
CREATE INDEX "auth_passkeys_user_idx" ON "auth_passkeys" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "auth_rate_limits_window_idx" ON "auth_rate_limits" USING btree ("window_ends_at");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_sessions_token_idx" ON "auth_sessions" USING btree ("token");--> statement-breakpoint
CREATE INDEX "auth_sessions_user_idx" ON "auth_sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "auth_sessions_passkey_idx" ON "auth_sessions" USING btree ("passkey_id");--> statement-breakpoint
CREATE INDEX "auth_sessions_expires_idx" ON "auth_sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "auth_users_email_idx" ON "auth_users" USING btree ("email");--> statement-breakpoint
CREATE INDEX "auth_verifications_identifier_idx" ON "auth_verifications" USING btree ("identifier");--> statement-breakpoint
CREATE INDEX "auth_verifications_expires_idx" ON "auth_verifications" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_movements_idempotency_idx" ON "inventory_movements" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "inventory_movements_sku_idx" ON "inventory_movements" USING btree ("sku","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "inventory_reservations_reference_idx" ON "inventory_reservations" USING btree ("reference","sku") WHERE status <> 'released';--> statement-breakpoint
CREATE INDEX "inventory_reservations_sku_idx" ON "inventory_reservations" USING btree ("sku");--> statement-breakpoint
CREATE INDEX "inventory_reservations_expiry_idx" ON "inventory_reservations" USING btree ("expires_at") WHERE status = 'held';--> statement-breakpoint
CREATE INDEX "print_inventory_edition_idx" ON "print_inventory" USING btree ("edition_id");--> statement-breakpoint
CREATE INDEX "print_inventory_reorder_idx" ON "print_inventory" USING btree ("sku") WHERE stock_mode = 'physical_stock' and active and on_hand_qty - reserved_qty <= reorder_threshold;--> statement-breakpoint
CREATE INDEX "card_batches_edition_idx" ON "card_batches" USING btree ("edition_id");--> statement-breakpoint
CREATE UNIQUE INDEX "card_entitlements_hmac_idx" ON "card_entitlements" USING btree ("key_id","secret_hmac_hex");--> statement-breakpoint
CREATE INDEX "card_entitlements_order_idx" ON "card_entitlements" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "card_entitlements_item_idx" ON "card_entitlements" USING btree ("order_item_id");--> statement-breakpoint
CREATE INDEX "card_entitlements_edition_idx" ON "card_entitlements" USING btree ("edition_id");--> statement-breakpoint
CREATE INDEX "card_entitlements_batch_idx" ON "card_entitlements" USING btree ("batch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "consumed_approvals_nonce_idx" ON "consumed_approvals" USING btree ("nonce");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_entries_op_idx" ON "ledger_entries" USING btree ("op_id");--> statement-breakpoint
CREATE INDEX "ledger_entries_subject_idx" ON "ledger_entries" USING btree ("subject_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "publication_approvals_nonce_idx" ON "publication_approvals" USING btree ("nonce");--> statement-breakpoint
CREATE INDEX "publication_approvals_edition_idx" ON "publication_approvals" USING btree ("edition_id","proposed_at");--> statement-breakpoint
CREATE INDEX "publication_approvals_approver_idx" ON "publication_approvals" USING btree ("approver_id") WHERE status = 'approved';--> statement-breakpoint
CREATE INDEX "publication_approvals_open_idx" ON "publication_approvals" USING btree ("proposed_at") WHERE status = 'proposed';--> statement-breakpoint
CREATE INDEX "reinstatements_subject_idx" ON "reinstatements" USING btree ("subject_kind","subject_id","created_at");--> statement-breakpoint
CREATE INDEX "reinstatements_decided_by_idx" ON "reinstatements" USING btree ("decided_by");--> statement-breakpoint
CREATE UNIQUE INDEX "customers_email_idx" ON "customers" USING btree ("email");--> statement-breakpoint
CREATE UNIQUE INDEX "customers_stripe_customer_idx" ON "customers" USING btree ("stripe_customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "order_items_line_idx" ON "order_items" USING btree ("order_id","line_number");--> statement-breakpoint
CREATE INDEX "order_items_sku_idx" ON "order_items" USING btree ("sku");--> statement-breakpoint
CREATE UNIQUE INDEX "orders_stripe_session_idx" ON "orders" USING btree ("stripe_checkout_session_id");--> statement-breakpoint
CREATE INDEX "orders_customer_idx" ON "orders" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "orders_status_idx" ON "orders" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "orders_created_idx" ON "orders" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "orders_deleting_idx" ON "orders" USING btree ("deletion_horizon_expires_at") WHERE deletion_state = 'DELETING';--> statement-breakpoint
CREATE INDEX "orders_photo_expiry_idx" ON "orders" USING btree ("photo_expires_at") WHERE deletion_state = 'ACTIVE' and photo_expires_at is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "disputes_stripe_dispute_idx" ON "disputes" USING btree ("stripe_dispute_id");--> statement-breakpoint
CREATE INDEX "disputes_payment_idx" ON "disputes" USING btree ("payment_id");--> statement-breakpoint
CREATE INDEX "disputes_open_idx" ON "disputes" USING btree ("evidence_due_at") WHERE closed_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_restrictions_source_idx" ON "payment_restrictions" USING btree ("stripe_payment_intent_id","kind","provider_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_intent_idx" ON "payments" USING btree ("stripe_payment_intent_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_charge_idx" ON "payments" USING btree ("stripe_charge_id");--> statement-breakpoint
CREATE INDEX "payments_order_idx" ON "payments" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "refunds_stripe_refund_idx" ON "refunds" USING btree ("stripe_refund_id");--> statement-breakpoint
CREATE UNIQUE INDEX "refunds_idempotency_idx" ON "refunds" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "refunds_payment_idx" ON "refunds" USING btree ("payment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "print_events_vendor_event_idx" ON "print_events" USING btree ("vendor","vendor_event_id");--> statement-breakpoint
CREATE INDEX "print_events_job_idx" ON "print_events" USING btree ("print_job_id","occurred_at");--> statement-breakpoint
CREATE INDEX "print_job_items_order_item_idx" ON "print_job_items" USING btree ("order_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "print_jobs_idempotency_idx" ON "print_jobs" USING btree ("idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "print_jobs_vendor_order_idx" ON "print_jobs" USING btree ("vendor","vendor_order_id");--> statement-breakpoint
CREATE INDEX "print_jobs_order_idx" ON "print_jobs" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "print_jobs_queue_idx" ON "print_jobs" USING btree ("next_attempt_at") WHERE status in ('queued', 'submitting');--> statement-breakpoint
CREATE INDEX "print_jobs_status_idx" ON "print_jobs" USING btree ("status","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "mode_b_jobs_attempt_idx" ON "mode_b_jobs" USING btree ("order_id","order_generation","attempt");--> statement-breakpoint
CREATE INDEX "mode_b_jobs_queue_idx" ON "mode_b_jobs" USING btree ("priority","available_at") WHERE status = 'queued';--> statement-breakpoint
CREATE INDEX "mode_b_jobs_lease_idx" ON "mode_b_jobs" USING btree ("lease_expires_at") WHERE status = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "registered_media_copies_reference_idx" ON "registered_media_copies" USING btree ("order_id","location","reference") WHERE deleted_at is null;--> statement-breakpoint
CREATE INDEX "registered_media_copies_item_idx" ON "registered_media_copies" USING btree ("order_item_id");--> statement-breakpoint
CREATE INDEX "registered_media_copies_location_idx" ON "registered_media_copies" USING btree ("order_id","location");--> statement-breakpoint
CREATE INDEX "registered_media_copies_live_idx" ON "registered_media_copies" USING btree ("order_id") WHERE deleted_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "staging_upload_grants_key_idx" ON "staging_upload_grants" USING btree ("object_key");--> statement-breakpoint
CREATE INDEX "staging_upload_grants_item_idx" ON "staging_upload_grants" USING btree ("order_item_id");--> statement-breakpoint
CREATE INDEX "deletion_external_copies_outstanding_idx" ON "deletion_external_copies" USING btree ("copy_kind") WHERE status = 'outstanding';--> statement-breakpoint
CREATE UNIQUE INDEX "deletion_receipts_order_idx" ON "deletion_receipts" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "deletion_receipts_provisional_idx" ON "deletion_receipts" USING btree ("issued_at") WHERE status = 'PROVISIONAL';--> statement-breakpoint
CREATE INDEX "email_events_message_idx" ON "email_events" USING btree ("provider_message_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "email_outbox_idempotency_idx" ON "email_outbox" USING btree ("idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "email_outbox_provider_message_idx" ON "email_outbox" USING btree ("provider_message_id");--> statement-breakpoint
CREATE INDEX "email_outbox_due_idx" ON "email_outbox" USING btree ("next_attempt_at") WHERE status in ('pending', 'sending');--> statement-breakpoint
CREATE INDEX "email_outbox_order_idx" ON "email_outbox" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "email_outbox_customer_idx" ON "email_outbox" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "email_outbox_receipt_idx" ON "email_outbox" USING btree ("deletion_receipt_id");--> statement-breakpoint
CREATE INDEX "crm_contact_tags_tag_idx" ON "crm_contact_tags" USING btree ("tag_id");--> statement-breakpoint
CREATE UNIQUE INDEX "crm_contacts_customer_idx" ON "crm_contacts" USING btree ("customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "crm_contacts_email_idx" ON "crm_contacts" USING btree ("email");--> statement-breakpoint
CREATE INDEX "crm_contacts_owner_idx" ON "crm_contacts" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "crm_contacts_kind_idx" ON "crm_contacts" USING btree ("kind","updated_at");--> statement-breakpoint
CREATE INDEX "crm_contacts_recent_idx" ON "crm_contacts" USING btree ("updated_at","id");--> statement-breakpoint
CREATE INDEX "crm_interactions_contact_idx" ON "crm_interactions" USING btree ("contact_id","occurred_at");--> statement-breakpoint
CREATE INDEX "crm_interactions_order_idx" ON "crm_interactions" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "crm_notes_contact_idx" ON "crm_notes" USING btree ("contact_id","created_at");--> statement-breakpoint
CREATE INDEX "crm_notes_author_idx" ON "crm_notes" USING btree ("author_id");--> statement-breakpoint
CREATE UNIQUE INDEX "crm_tags_name_idx" ON "crm_tags" USING btree ("name");--> statement-breakpoint
CREATE UNIQUE INDEX "content_approvals_reviewer_idx" ON "content_approvals" USING btree ("content_item_id","revision","reviewer_id");--> statement-breakpoint
CREATE INDEX "content_items_status_idx" ON "content_items" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "content_items_edition_idx" ON "content_items" USING btree ("edition_id");--> statement-breakpoint
CREATE UNIQUE INDEX "content_posts_idempotency_idx" ON "content_posts" USING btree ("idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "content_posts_external_idx" ON "content_posts" USING btree ("channel","external_post_id");--> statement-breakpoint
CREATE INDEX "content_posts_item_idx" ON "content_posts" USING btree ("content_item_id","revision");--> statement-breakpoint
CREATE INDEX "content_posts_due_idx" ON "content_posts" USING btree ("scheduled_for") WHERE status = 'scheduled';--> statement-breakpoint
CREATE INDEX "audit_log_occurred_idx" ON "audit_log" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "audit_log_actor_idx" ON "audit_log" USING btree ("actor_id","occurred_at");--> statement-breakpoint
CREATE INDEX "audit_log_target_idx" ON "audit_log" USING btree ("target_type","target_id","occurred_at");--> statement-breakpoint
CREATE INDEX "audit_log_request_idx" ON "audit_log" USING btree ("request_id");