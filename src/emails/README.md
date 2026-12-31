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

## What is deliberately refused

No email may carry a card link, because a card's code is its key.

### Free text

Free text never names the store's hostname, with or without a path. This covers
customer names, item descriptions, address lines, carrier, tracking number, gift
names, the refund destination, the receipt id, the brand name (also as it appears
in the From name) and the footer line.

The value is read as it could be displayed: Unicode compatibility forms and case
folded, invisible, format and control characters removed, and percent escapes and
HTML character references (numeric ones, and the named ones that can spell part of
the address) decoded until nothing changes, at most five rounds. A value that
needs more is refused. If `raptcards.com` appears anywhere in the
result, accents and other marks ignored, the value is refused, whatever stands
before or after it.

Free text must be well-formed Unicode. It also may not hold an encoded mail header
word (`=?utf-8?b?...`), which a mail client would decode in the subject or the
From name.

So `help@raptcards.com`, `evil-raptcards.com` and `raptcards.community` are
refused too. That is the price of not guessing where a mail client will start or
end a link.

### Link fields

Each link field has a list of hosts it may use:

- the order, help and site links: `raptcards.com` or `www.raptcards.com`;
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
