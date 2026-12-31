import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import { isoCBOR } from "@simplewebauthn/server/helpers";

const sha256 = (data: Uint8Array | string): Buffer => createHash("sha256").update(data).digest();
const b64 = (data: Uint8Array | string): string => Buffer.from(data).toString("base64url");

interface Ceremony {
  challenge: string;
  origin: string;
  rpId: string;
  /** Clear to act like an authenticator that did not check a fingerprint or PIN. */
  userVerified?: boolean;
}

/** A real ES256 passkey held in memory. Signs exactly as a platform authenticator does. */
export class SoftwareAuthenticator {
  readonly credentialId = randomBytes(32);
  readonly #privateKey: KeyObject;
  readonly #cose: Uint8Array;
  /** Set to sign exactly this counter (0 is what synced passkeys send). Unset, it counts up from the last one signed. */
  counter: number | undefined;
  #signed = 0;

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    this.#privateKey = privateKey;
    this.#cose = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, new Uint8Array(Buffer.from(jwk.x!, "base64url"))],
        [-3, new Uint8Array(Buffer.from(jwk.y!, "base64url"))],
      ]),
    );
  }

  #authData(ceremony: Ceremony, attested: boolean): Buffer {
    const flags = 0x01 | (ceremony.userVerified === false ? 0 : 0x04) | (attested ? 0x40 : 0);
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(attested ? 0 : (this.#signed = this.counter ?? this.#signed + 1));
    const parts = [sha256(ceremony.rpId), Buffer.from([flags]), counter];
    if (attested) {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(this.credentialId.length);
      parts.push(Buffer.alloc(16), length, this.credentialId, Buffer.from(this.#cose));
    }
    return Buffer.concat(parts);
  }

  #clientData(type: string, { challenge, origin }: Ceremony): string {
    return JSON.stringify({ type, challenge, origin, crossOrigin: false });
  }

  register(ceremony: Ceremony): RegistrationResponseJSON {
    const attestation = isoCBOR.encode(
      new Map<string, unknown>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", new Uint8Array(this.#authData(ceremony, true))],
      ]) as never,
    );
    return {
      id: b64(this.credentialId),
      rawId: b64(this.credentialId),
      type: "public-key",
      clientExtensionResults: {},
      response: { clientDataJSON: b64(this.#clientData("webauthn.create", ceremony)), attestationObject: b64(attestation), transports: ["internal"] },
    };
  }

  authenticate(ceremony: Ceremony): AuthenticationResponseJSON {
    const authData = this.#authData(ceremony, false);
    const clientData = this.#clientData("webauthn.get", ceremony);
    return {
      id: b64(this.credentialId),
      rawId: b64(this.credentialId),
      type: "public-key",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64(clientData),
        authenticatorData: b64(authData),
        signature: b64(sign("sha256", Buffer.concat([authData, sha256(clientData)]), this.#privateKey)),
      },
    };
  }
}
