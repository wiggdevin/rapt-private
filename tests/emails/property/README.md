# Property tests for the transactional emails

Generated inputs for two guarantees: no email carries a card link or lets free
text name the store, and the HTML and text bodies say the same thing as each other
and as the input.

| File | What it holds |
|---|---|
| `store-address.property.test.ts` | Free text never names the store in any spelling; link fields carry no store address |
| `scan-link.property.test.ts` | What `isScanLink` refuses, a seed list tried in every field, and near misses it lets through |
| `parity.property.test.ts` | HTML body, text body and input agree for all four templates |
| `links.ts`, `fields.ts`, `inputs.ts` | Generators |
| `html.ts` | A strict reader for the rendered HTML |
| `harness.ts` | Seeded generation and shrinking, with no new dependency |

Card links are checked against Node's WHATWG URL parser where possible, so the
tests do not repeat the detector's own reasoning. All card codes are synthetic.

Runs are deterministic. A failure prints its seed and the smallest failing value.
To explore further:

```
RAPT_PROPERTY_SEED=7 RAPT_PROPERTY_SCALE=10 npx vitest run tests/emails/property
```
