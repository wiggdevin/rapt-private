-- The cards that the worker still has to record in the ledger and switch on. Almost every card has left this state.
CREATE INDEX "card_entitlements_never_on_idx" ON "card_entitlements" USING btree ("order_id") WHERE order_id is not null and status = 'pending_durable' and restricted_at is null;
