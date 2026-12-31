# Transactional emails

`renderEmail(request, config)` turns validated data into a subject, HTML and
plain text. It reads nothing but its arguments and sends nothing.

## The dispatcher must check these first

The renderer sees one email at a time, so it cannot check anything that needs a
second record. Before rendering, the caller must make sure that:

- the ship date is not before the order date;
- a FINAL deletion receipt matches its PROVISIONAL receipt (same order and
  receipt id) and is not dated before it;
- `refund.paidCents` is the amount the order record says was paid, and
  `refund.amountCents` covers this refund and any earlier ones;
- the deletion fence's upload-grant horizon is configured to cover the whole
  period in which an upload can still arrive;
- a gift `notificationId` is stable per recipient per card and is not derived
  from the card's code.

## Deletion receipts

Pass a fence record through `toDeletionReceiptInput(record, extras)`. It returns
the renderer's input type, or throws if the record is not sendable.

## Known limits

- Bare domain names (`example.com`) are accepted in customer text. `://`, `www.`
  and card scan links are not. A mail client may still link a bare domain.
- A card link disguised with look-alike letters from another script is not
  detected. It is not a working link, and the card is the sender's to share.
