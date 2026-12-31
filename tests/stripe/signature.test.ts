import { describe, expect, it } from "vitest";
import { StripeSignatureError, verifyStripeWebhookSignature } from "../../src/stripe/webhooks.js";
import { OLD_SECRET, OTHER_SECRET, SECRET, sign, signatureHeader, START_SECONDS as NOW } from "./support.js";

const BODY = JSON.stringify({ id: "evt_1", type: "charge.refunded", data: { object: { id: "ch_1" } } });

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof StripeSignatureError) return error.code;
    throw error;
  }
  return "accepted";
}
const verify = (header: string | null, body: string | Uint8Array = BODY, secrets: string | string[] = SECRET, now = NOW) =>
  codeOf(() => verifyStripeWebhookSignature(body, header, secrets, now));

describe("Stripe-Signature verification", () => {
  it("accepts a genuine delivery, as text or as bytes", () => {
    const header = signatureHeader(BODY);
    expect(verifyStripeWebhookSignature(BODY, header, SECRET, NOW).id).toBe("evt_1");
    expect(verifyStripeWebhookSignature(Buffer.from(BODY), header, SECRET, NOW).id).toBe("evt_1");
  });

  it("matches a signature made by OpenSSL", () => {
    // printf '1700000000.{"id":"evt_vector"}' | openssl dgst -sha256 -hmac 'vector-key'
    const digest = "c27f1e20421e8bd4441c32fe30f9d36de74232592427a5ca1f627725aa96cf8a";
    expect(verify(`t=1700000000,v1=${digest}`, '{"id":"evt_vector"}', "vector-key", 1700000000)).toBe("accepted");
  });

  it("refuses forgeries", () => {
    const good = sign(BODY, SECRET, NOW);
    expect(verify(signatureHeader(BODY, OTHER_SECRET))).toBe("signature_mismatch");
    expect(verify(signatureHeader(BODY), `${BODY} `)).toBe("signature_mismatch");
    expect(verify(`t=${NOW + 1},v1=${good}`)).toBe("signature_mismatch");
    const flipped = (good[0] === "0" ? "1" : "0") + good.slice(1);
    expect(verify(`t=${NOW},v1=${flipped}`)).toBe("signature_mismatch");
  });

  it("ignores every scheme except v1", () => {
    const good = sign(BODY, SECRET, NOW);
    expect(verify(`t=${NOW},v0=${good}`)).toBe("malformed_header");
    expect(verify(`t=${NOW},v0=${"0".repeat(64)},v1=${good}`)).toBe("accepted");
    expect(verify(`t=${NOW},v1=${good},v2=later`)).toBe("accepted");
  });

  it("reads the header whatever its order and spacing", () => {
    const good = sign(BODY, SECRET, NOW);
    expect(verify(`v1=${good},t=${NOW}`)).toBe("accepted");
    expect(verify(`t=${NOW}, v1=${good}`)).toBe("accepted");
    expect(verify(` t = ${NOW} , v1 = ${good} `)).toBe("accepted");
  });

  it.each([
    ["empty", ""],
    ["no timestamp", `v1=${"0".repeat(64)}`],
    ["no signature", `t=${NOW}`],
    ["text after the timestamp", `t=${NOW}abc,v1=${"0".repeat(64)}`],
    ["negative timestamp", `t=-1,v1=${"0".repeat(64)}`],
    ["two timestamps", `t=${NOW},t=${NOW},v1=${"0".repeat(64)}`],
    ["short signature", `t=${NOW},v1=abcd`],
    ["signature that is not hex", `t=${NOW},v1=${"z".repeat(64)}`],
  ])("refuses a header with %s", (_, header) => {
    expect(verify(header)).toBe(header === "" ? "missing_header" : "malformed_header");
  });

  it("refuses a missing header", () => {
    expect(verify(null)).toBe("missing_header");
  });

  it("allows 300 seconds either way and not one more", () => {
    const header = signatureHeader(BODY);
    expect(verify(header, BODY, SECRET, NOW + 300)).toBe("accepted");
    expect(verify(header, BODY, SECRET, NOW - 300)).toBe("accepted");
    expect(verify(header, BODY, SECRET, NOW + 301)).toBe("timestamp_outside_tolerance");
    expect(verify(header, BODY, SECRET, NOW - 301)).toBe("timestamp_outside_tolerance");
  });

  it("refuses when the clock or tolerance is not a number", () => {
    expect(verify(signatureHeader(BODY), BODY, SECRET, Number.NaN)).toBe("timestamp_outside_tolerance");
    expect(codeOf(() => verifyStripeWebhookSignature(BODY, signatureHeader(BODY), SECRET, NOW, Number.NaN))).toBe(
      "timestamp_outside_tolerance",
    );
  });

  it("accepts either secret, and any v1 entry, during a rotation", () => {
    const secrets = [SECRET, OLD_SECRET];
    const current = sign(BODY, SECRET, NOW);
    const old = sign(BODY, OLD_SECRET, NOW);
    expect(verify(`t=${NOW},v1=${old}`, BODY, secrets)).toBe("accepted");
    expect(verify(`t=${NOW},v1=${current}`, BODY, secrets)).toBe("accepted");
    expect(verify(`t=${NOW},v1=${old},v1=${current}`, BODY, SECRET)).toBe("accepted");
    expect(verify(`t=${NOW},v1=${current},v1=${old}`, BODY, SECRET)).toBe("accepted");
    expect(verify(signatureHeader(BODY, OTHER_SECRET), BODY, secrets)).toBe("signature_mismatch");
    // Once the rotation ends, the old secret stops working.
    expect(verify(`t=${NOW},v1=${old}`, BODY, SECRET)).toBe("signature_mismatch");
  });

  it("signs the bytes, so text that decodes the same is still refused", () => {
    // 0xff decodes to U+FFFD. The bytes differ, so a signature over one must not cover the other.
    const raw = Buffer.from([0x22, 0xff, 0x22]);
    const lookalike = Buffer.from('"\ufffd"', "utf8");
    expect(raw.toString("utf8")).toBe(lookalike.toString("utf8"));
    expect(verify(signatureHeader(lookalike), raw)).toBe("signature_mismatch");
    expect(verify(signatureHeader(raw), raw)).toBe("invalid_payload");
  });

  it("never runs with an empty secret, which anyone could sign with", () => {
    for (const secrets of ["", " ", [], [SECRET, ""]]) {
      expect(() => verifyStripeWebhookSignature(BODY, signatureHeader(BODY, ""), secrets, NOW)).toThrow(
        /not configured/,
      );
    }
  });

  it("does not quote the body when it is not JSON", () => {
    const body = "buyer@example.com";
    try {
      verifyStripeWebhookSignature(body, signatureHeader(body), SECRET, NOW);
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain("buyer");
      expect((error as StripeSignatureError).code).toBe("invalid_payload");
    }
  });
});
