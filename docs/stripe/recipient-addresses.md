# Which email addresses we accept

One rule for every address we send mail to: the buyer's, and a gift recipient's. Checkout uses it to take
or refuse an address. The mail code uses it to take or refuse a recipient. Both must give the same answer,
or somebody pays for a card and never hears from us.

Checkout owns the rule. Change it here first, then in the mail code, then in checkout.

## The rule

An address is stored in one form, and that form has to pass all of this:

| Part | Rule |
|---|---|
| Whole address | At most 254 characters. ASCII only. Lower case. Exactly one `@`. No spaces, no line breaks, no display name, no list |
| Before the `@` | 1 to 64 characters: `a` to `z`, `0` to `9`, and ``! # $ % & ' * + - / = ? ^ _ ` { \| } ~``. Dots only between them: not first, not last, not two in a row. No quotes |
| Domain | Two or more labels with a dot between them. No dot at the end. No IP address |
| Each label | 1 to 63 characters: `a` to `z`, `0` to `9` and `-`. Not `-` at the start or the end |
| Last label | Two or more letters, or a Punycode label such as `xn--p1ai` |

As code:

```ts
const ATOM = "[a-z0-9!#$%&'*+/=?^_`{|}~-]+";
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const MAILBOX = new RegExp(
  `^${ATOM}(?:\\.${ATOM})*@(?:${LABEL}\\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{0,58}[a-z0-9])$`,
);

/** For the stored form. Check the lengths first, so that a huge input costs nothing. */
export const isRecipientAddress = (value: string): boolean =>
  value.length <= 254 && value.indexOf("@") <= 64 && MAILBOX.test(value);
```

## From what the buyer types to the stored form

`normalizeRecipientAddress` in `src/emails/normalize-recipient.ts` does this once, where an address comes in. In this order:

1. Remove white space at both ends.
2. Split at the last `@`. Refuse it if there is none.
3. Refuse it if the part before the `@` has anything but printable ASCII. Do this before step 5, because
   lower-casing turns a few foreign letters into plain ones, and the mail would go to somebody else.
4. If the domain has non-ASCII characters, turn it into Punycode with `domainToASCII` from `node:url`.
   Refuse it first if it also has any ASCII character other than letters, digits, `-` and `.`.
5. Make everything lower case.
6. Check it with the rule above, and refuse the domain `erased.invalid`, which the database keeps for erased
   customers. If it fails, never repair it. Ask the buyer to correct it where we can. After Stripe's page we
   cannot, so a person does.

The mail code does none of these steps. It checks the stored form and refuses anything else.

## Examples

| Typed | Result |
|---|---|
| `buyer@example.com` | Accepted as it is |
| ` Buyer@Example.COM ` | `buyer@example.com` |
| `d'arcy+cards@mail.example.co.uk` | Accepted as it is |
| `a/b@example.org`, `a&b@example.org`, `a=b@example.org` | Accepted as they are |
| `buyer@example.xn--p1ai` | Accepted as it is |
| `buyer@example.рф` | `buyer@example.xn--p1ai` |
| `buyer@bücher.example` | `buyer@xn--bcher-kva.example` |
| `jörg@example.org` | Refused: not ASCII before the `@` |
| `.buyer@example.org`, `buyer.@example.org`, `a..b@example.org` | Refused: dots |
| `"a b"@example.org`, `a b@example.org` | Refused: quotes, space |
| `buyer.example.com` | Refused: no `@` |
| `buyer@localhost`, `buyer@example.org.`, `buyer@example.c` | Refused: domain |
| `buyer@192.0.2.1`, `buyer@[192.0.2.1]` | Refused: IP address |
| `buyer@-example.org`, `buyer@example-.org`, `buyer@exa_mple.org` | Refused: label |
| `Buyer <buyer@example.org>`, `a@example.org,b@example.org` | Refused: more than an address |

## Why like this

- **ASCII only before the `@`.** Such an address needs mail servers that support SMTPUTF8 all the way.
  Not all do. Amazon SES, for one, [says it does not](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_Destination.html),
  and asks for Punycode in the domain. It is better to tell the buyer before they pay.
- **Lower case.** `customers.email` holds a buyer's address in lower case, and the database checks that. A mail
  server may treat `Buyer@` and `buyer@` as two mailboxes, but in practice they are one.
- **The signs before the `@`** are the ones the mail standard allows without quotes.
- **The browser's own check is not enough.** `<input type="email">` takes `buyer@localhost` and
  `a..b@example.org`. The server has to check.

## What the mail code has to change

| Place | Today | Change |
|---|---|---|
| `mailbox` in `src/emails/render.ts` | `z.string().max(254).email()` refuses `/`, `&` and `=` before the `@`, and a Punycode last label. It takes 65 characters before the `@`, and `buyer@example-.org` | Use the rule above for the recipient |
| `normalizeMailAddress` in `src/mailer/types.ts` | Takes non-ASCII before the `@`, stray dots, an IP address and a last label of one character. Removes white space and lower-cases first, which turns the Kelvin sign into a plain `k` | Use the rule above for the recipient, on the text as it is |

Our own sender and reply addresses are configuration. They may keep their own rules.

## Around Stripe

We send Stripe no address, so its page asks the buyer for one. For a shop order this is the address we have.
The webhook drops it, and the processor reads it from the session when the payment is stored. Stripe's own
check is looser than this rule, so a buyer can pay with an address we refuse. Then the order has no customer,
and a person gets `buyer_email_unusable`.

Not checked: whether Resend takes every sign in the list. Send one test mail to an address with `/`, `&`
and `=` before launch, and one to an address such as `=?utf-8?q?a=40b?=@` with a domain of ours, which old
mail software could read as another address. If one does not arrive as it was written, take the sign out of
the rule here first.
