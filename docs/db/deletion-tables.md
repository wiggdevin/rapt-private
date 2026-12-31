# The deletion tables

Eight tables hold where an order stands in its deletion, what it had allowed, its sweeps, and its receipts. The rules
of the store that writes them are in [`src/deletion/ports.ts`](../../src/deletion/ports.ts). The columns are described
in [`src/db/schema/deletion.ts`](../../src/db/schema/deletion.ts).

## What the database refuses by itself

This holds for every connection, also for one that does not use the store. Each refusal is SQLSTATE 23514 with one of
these names. A name that ends in `_check` is a constraint of its table.

| Name | Refuses |
|---|---|
| `fence_starts_active`, `fence_moves_forward`, `fence_generation` | Any other way than ACTIVE, DELETING, DELETED, with one new generation at the start of the deletion |
| `fence_horizon`, `order_fences_horizon_check` | An earlier horizon, and one before the start of the deletion |
| `order_not_active` | A grant or a promotion for an order that is not ACTIVE at that generation. The write locks the order, so it cannot slip past a deletion that is starting |
| `fence_delete_order`, `fence_first_sweep` | Marking the step as done without the ledger's answer for this generation, or without a clean first sweep |
| `fence_deleted` | DELETED without both of these, with an open list of external copies, with a promotion that is not released, or without a clean second sweep. Also DELETED together with a finding that outdates that sweep |
| `fence_outdated` | Taking back that a sweep is outdated, or a number above the last sweep that began |
| `sweep_begins` | A sweep that skips a number, has another horizon than its order, or already has a result |
| `sweep_second`, `sweep_promotions` | A second sweep that begins before the horizon, before `DELETE_ORDER`, the first sweep and the closed list are recorded, or while a promotion is not released |
| `deletion_time` | A step that is not dated with the present time, see below |
| `read_committed_required` | In a transaction with another isolation level: a change of an order, a new grant, promotion, external copy or revision, the beginning of a sweep, and a finding. A clean result is taken: a confirmation that it does not see is not counted, so it proves less |
| `staging_grants_limits_check`, `staging_grants_expires_check` | A grant that `grantSettledAtMs` could not read. The limits are exactly the five of `DeletionHorizonLimits`, in whole seconds that are one year or less together, and the expiry is before the year 9999 |
| `media_promotions_key_check` | A final key that `isFinalKeyOf` does not accept for this order |
| `write_once`, `append_only` | Changing a time, a release, a confirmation or the result of a sweep that is set, and registering a promotion under an id that was only released |
| `receipt_revision_order`, `receipt_needs_deletion` | A revision that does not follow the last one of the same receipt, or belongs to another generation |
| `receipt_first` | A revision 1 that is FINAL, or not issued at the start of the deletion |
| `receipt_unproven` | A satisfied horizon or a verification time in revision 1 or while the order is not DELETED, and a verification time before the deletion started |
| `deletion_receipt_revisions_verified_check` | A verification time without a satisfied horizon |
| `receipt_horizon` | A horizon that was satisfied and no longer is |
| `receipt_correction` | A revision after a FINAL one that does not name it, or that gives another opening time than the revision that opened the correction |
| `receipt_final` | FINAL for an order that is not DELETED, with an open list of external copies or a copy that is not confirmed, directly after another FINAL one, or finalized before the deletion started or before the verification time |
| `receipt_proof` | FINAL without a clean second sweep that was recorded at the verification time, after every confirmation, and not before the last revision was issued. A new verification time on a PROVISIONAL revision without the same proof, except that copies may still be outstanding. A new copy or an incident that leaves a FINAL revision as the current one |
| `receipt_finding` | Leftovers, in a result or an incident, that leave a verification time in the current revision |
| `deletion_receipt_revisions_finalized_check` | FINAL that is finalized before it was issued |
| `receipt_incident` | A revision that corrects a FINAL one for which no incident is recorded |
| `incident_final`, `deletion_incidents_finding_check` | An incident that contradicts a PROVISIONAL revision, finds nothing, or has a copy without an id |

A clean second sweep began and was recorded after the horizon that holds now, found nothing, was not refused, and is
not outdated. It proves nothing if that horizon does not wait for every stored grant, as `grantSettledAtMs` says. A
sweep is outdated when something was found after it had begun. The database keeps that number itself: a result with
leftovers and an incident both raise it to the last sweep that began.

Whether a sweep was recorded after every confirmation is counted and not compared by time, because two writes can have
the same millisecond. With each result the database stores how many copies were confirmed by then.

`fence_deleted`, `receipt_proof` and `receipt_finding` look at a write when it happens, and again at the commit. So the
order of the writes in a transaction does not matter, and a finding is stored only together with its correction.

These times are compared with `rapt_deletion_clock()`: the start of the deletion, the beginning and the result of a
sweep, a confirmation, an incident, and when a revision was issued and finalized. A time may not be ahead of it, and at
most one minute behind, for the time that a transaction takes. A revision may repeat the time of the last one.

The verification time does go back to null when media is found again after it. The horizon stays satisfied then.

## What the database leaves to the store

The database does not check these. The conformance kit of the store does:

- **Revision 1.** The store writes it in the transaction that starts the deletion. The database accepts an order that is
  DELETING or DELETED and has no receipt.
- **The horizon when it is set.** The store works it out from every stored grant. The database only sees then that it is
  not before the start and never moves earlier. It compares it with the grants when a sweep has to prove something.
- **The step after each write.** The database does not ask for DELETED after a clean second sweep, for a new revision
  after a confirmation or after a new copy beside a PROVISIONAL one, or for an incident while a correction is open.
- **What a receipt says about external copies.** FINAL needs every copy confirmed. Which kinds are `not_applicable`,
  `outstanding` or `confirmed` is not compared with the copies.
- **What an incident names.** Its copies are not looked up, and its number of leftovers is not compared with a sweep.
- **The refusal of a clean result.** The database judges a second sweep itself, whatever the store wrote. For a first
  sweep it believes the store that the horizon had not moved and that nothing was found since it began. DELETED may
  rest on a result from before the last revision was issued.
- **Times that no proof uses:** when a copy or a promotion was registered, a promotion released, the list of copies
  closed, a step marked as done or the ledger's answer stored, and that the expiry of a grant fits its limits.

Nobody here can check what the caller states: that nothing was left in any bucket, and that a copy elsewhere is gone.
[store-contract.md](../deletion/store-contract.md) says what these two have to mean.
