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

## What is deliberately refused

After the store's hostname, the detector reads the link's path on its own and
then the whole remainder of the link as if it were one path. A link is refused if
`c` or `e` is ever the first segment on either reading, as written or after `.`
and `..` are resolved. The second reading catches a path split by an encoded `?`
or `#`. It also means that a link which names the store's hostname and later,
anywhere in the same link, holds a sequence that resolves to `/c/...` or `/e/...`
is refused, even when that sequence sits in a query string or a fragment and the
link is not a scan link.

Link fields are also checked against their own origin: a query value or fragment
that starts with `/` is read as a path on the link's own host, so
`/help?next=/c/...` on the store's host is refused.

These checks refuse when in doubt, so they can block an email that carried no
card. A real carrier link would need both the store's hostname and such a
sequence to hit it. If an operator sees a tracking link refused for this reason,
send the carrier's plain tracking link instead, without the query string or
fragment that carries the store address.
