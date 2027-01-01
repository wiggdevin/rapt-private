# Transactional emails

`renderEmail(request, config)` turns validated data into a subject, HTML and
plain text. It reads nothing but its arguments and sends nothing.

## The dispatcher must check these first

The renderer sees one email at a time, so it cannot check anything that needs a
second record. Before rendering, the caller must make sure that:

- the ship date is not before the order date;
- a FINAL deletion receipt matches its PROVISIONAL receipt (same order and
  receipt id) and is not dated before it;
- `refund.paidCents` is the amount the order record says was paid. On a deletion
  receipt `refund.amountCents` covers this refund and any earlier ones. On
  `refund_issued` it is this one refund alone;
- the deletion fence's upload-grant horizon is configured to cover the whole
  period in which an upload can still arrive;
- a gift `notificationId` is stable per recipient per card and is not derived
  from the card's code;
- `refund_issued` is sent only for a refund the payment provider reports as
  pending or succeeded, and only once playback is off. `refundId` is stable per
  refund;
- `order_cancelled` is only for an order canceled before anything was printed.
  `payment` is `not_charged` only if no money was taken and none can still arrive
  (no open checkout page, no delayed payment settling), and `being_returned` only
  once the refund exists. One cancellation gets this email or `refund_issued`,
  not both;
- `print_delayed` is sent only when the order is still expected to ship and
  nothing is asked of the customer, so not while a new photo is wanted. It goes
  once per order: a second delay is not announced;
- `card_delivered` is sent only on the carrier's delivery report, and only while
  playback is on;
- `deletion_request_received` is sent once a deletion has started, also when the
  buyer did not ask for it, so the text claims no request.
  `externalCopies` and `internalPrefixEmptyVerifiedAt` are passed as the deletion
  record has them at that moment;
- `playback_turned_off` is for a dispute or a withdrawal, sent only once a card
  is off. A refund has its own email. `notificationId` is stable per change from
  playing to off (not per event or ledger record) and is not derived from the
  card's code;
- `deletion_receipt` for a receipt that has already had a FINAL revision carries
  `correctsRevision` and `correctionOpenedAt`, derived from the receipt's
  immutable revision history. A record whose history is ambiguous is not sent
  (see below).

## Deletion receipts

Pass a fence record through `toDeletionReceiptInput(record, extras)`. It returns
the renderer's input type, or throws if the record is not sendable.

### Corrected receipts

A FINAL revision is never edited. When a copy is found after one, a new
PROVISIONAL revision supersedes it and a new FINAL one follows. Three optional
fields cover this:

- `revision`: the number of the revision being sent. Shown when given. Revision 1
  is written when deletion starts, so a FINAL numbered 1 is refused.
- `correctsRevision`: the number of the FINAL revision being replaced. It is at
  least 2 and lower than `revision`, by at least two on a new FINAL, and a
  correction carries no `refund`.
- `correctionOpenedAt`: when the superseding PROVISIONAL revision was recorded.
  Required with `correctsRevision`. No revision of the correction may be issued
  before it, and a new FINAL must be verified and finalized no earlier than it.
  It is not shown in the email.

`toDeletionReceiptInput` takes these from the record or from the extras. An extra
that is undefined leaves the record's value, and one that disagrees with it is
refused.

On a correction, `issuedAt` is when this revision was made, not when the receipt
was first issued. On a FINAL one, pass `finalizedAt`. A store that keeps the
first issue time would otherwise date the correction before the receipt it
replaces, or be refused after a new verification.

A correction can be open (PROVISIONAL) only for a copy held outside our storage.
One found in our own storage is emailed after storage is verified empty again, as
the new FINAL.

Corrected receipts are off by default: rendering one throws unless the send
config sets `allowCorrectedReceipts: true`. Whether customers are emailed a
correction is the owner's decision.

The key of an open receipt ends in its revision, `deletion_receipt/{receiptId}/provisional/r{revision}`, because a later
one takes its place if it was overtaken before its email left. The dispatcher sends one of them at most.

A corrected receipt's idempotency key is
`deletion_receipt/{receiptId}/{provisional|final}/corrects-{correctsRevision}`,
so it cannot collide with the receipt it replaces, and a second correction of the
same receipt gets its own.

Once a receipt has had a FINAL revision, pass `correctsRevision` with every later
one, and only for a copy found after it, which is what the email says happened.
The renderer cannot know a receipt's history, so the setting cannot catch a
missing one. Without it a reopened receipt reads as the first one: it can be sent
even while corrections are off, or be refused by the mailer for reusing the first
receipt's key. So the dispatcher must derive the correction from the immutable
revision history, never from the latest record alone, and must not send a record
whose history is ambiguous.

## What is deliberately refused

No email may carry a card link, because a card's code is its key.

### Free text

Free text never names the store's hostname, with or without a path. This covers
customer names, item descriptions, address lines, carrier, tracking number, gift
names, the receipt id, the brand name (also as it appears in the From name) and
the footer line.

Customer text, the brand name and the footer line must each be one line with no
control characters or direction overrides, and must show something. A From name
that shows nothing once punctuation is removed is replaced by the default.

A refund destination is not text. It is `{ brand, last4 }`, with `brand` from
`CARD_BRANDS` and `last4` four digits. Leave it out for anything else: the email
then says the original payment method.

The value is read as it could be displayed: Unicode compatibility forms and case
folded, invisible, format and control characters removed, and percent escapes and
HTML character references (every numeric one, and every named one in the HTML
standard that reads as ASCII or as nothing) decoded until nothing changes, at most
five rounds. A value that needs more is refused. The older names that HTML also
reads with no semicolon are read both ways.

There is one more reading, for a numeric reference with no semicolon. It
lower-cases the value, then decodes its references before its percent escapes for
up to 11 steps, then applies the same five rounds. So a decimal reference ends at
its last decimal digit and a hexadecimal one at its last hexadecimal digit, as
written, whatever letter comes after it.

If `raptcards.com` appears anywhere in the result of any reading, accents and
other marks ignored, the value is refused, whatever stands before or after it.

Free text must be well-formed Unicode. It also may not hold an encoded mail header
word (`=?utf-8?b?...`), which a mail client would decode in the subject or the
From name.

So `help@raptcards.com`, `evil-raptcards.com` and `raptcards.community` are
refused too. That is the price of not guessing where a mail client will start or
end a link.

### Link fields

Each link field has a list of hosts it may use:

- the order, help and site links: `raptcards.com` or `www.raptcards.com`. The
  help link must also be `/help` or `/help/` with no query and no fragment, since
  a parameter could carry a card code;
- the tracking link: the send config's `trackingHosts`, matched exactly. The
  built-in list is `tools.usps.com`, `www.ups.com`, `www.fedex.com` and
  `www.dhl.com`. Giving `trackingHosts` replaces that list, so to add a carrier
  pass `[...DEFAULT_TRACKING_HOSTS, "its.host"]`.

A shipping email whose tracking link is missing, or is on a host that is not
listed, is still sent: the link is left out and the carrier name and tracking
number are shown as text. A link that carries a card link or names the store is
refused on any host. A link that is given must be an absolute https URL: when
there is none, leave `trackingUrl` out rather than pass `null` or an empty string.

No query key, query value or fragment may name the store, read the same way as
free text, which covers redirect parameters. On another host neither may the path.
A card link is a path on the store's host that starts `/c/`, `/e/` or `/watch/`.
On that host, a path, query value or fragment that could lead a redirect or a
router to one of them is refused, since that needs no hostname. A `;` parameter
on a path segment is read as if it were not there.

The whole link also goes through `isScanLink`. It reads the path after the store's
hostname on its own and then the whole remainder of the link as one path, and
refuses the link if `c`, `e` or `watch` is ever the first segment on either
reading, as written or after `.` and `..` are resolved. The finished email goes through the
same check.

These checks refuse when in doubt, so they can block an email that carried no
card. If a tracking link is refused for naming the store, send the carrier's plain
tracking link instead.

## Recipient addresses

`toResendRequest` takes a recipient only in the form checkout saves, by the rule
in `docs/stripe/recipient-addresses.md`: ASCII, lower case, no spaces. It trims
and converts nothing. `isRecipientAddress` is that rule, exported for any other
code that has to agree. The sender and reply addresses are configuration and
keep their own check.

## Known limits

- Bare domain names other than the store's (`example.com`) are accepted in
  customer text. `://` is not, and nor is `www.` followed by a host name. A mail
  client may still link a bare domain.
- The store's hostname written with look-alike letters from another script is not
  detected. It is not a working link, and the card is the sender's to share.
