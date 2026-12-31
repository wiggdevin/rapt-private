import { randomBytes } from "node:crypto";
import type { TestDatabase } from "../db/support.js";
import { bootstrapFirstOwner } from "../../src/auth/index.js";
import type { AuthConfig, EnrollmentInvite, Handler, HumanPrincipal, PlaneCAuth } from "../../src/auth/index.js";
import { SoftwareAuthenticator } from "./authenticator.js";

export const ORIGIN = "https://console.example.test";
export const RP_ID = "console.example.test";
export const testConfig = (): AuthConfig => ({
  secret: randomBytes(32).toString("hex"),
  origin: ORIGIN,
  rpId: RP_ID,
  rpName: "Test console",
  sessionIdleMinutes: 30,
});

/** One person's browser: keeps cookies and sends the headers a browser sends. */
export class Browser {
  readonly cookies = new Map<string, string>();
  readonly authenticator = new SoftwareAuthenticator();
  lastSetCookie: string[] = [];
  constructor(readonly handler: Handler) {}

  request(method: "GET" | "POST", path: string, body?: unknown, headers: Record<string, string> = {}): Request {
    const all = new Headers({ "sec-fetch-site": "same-origin", ...(method === "POST" ? { origin: ORIGIN, "content-type": "application/json" } : {}) });
    if (this.cookies.size > 0) all.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    for (const [name, value] of Object.entries(headers)) all.set(name, value);
    return new Request(`${ORIGIN}/api/auth${path}`, { method, headers: all, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }

  async send(...args: Parameters<Browser["request"]>): Promise<{ status: number; body: any; text: string }> {
    const response = await this.handler(this.request(...args));
    this.lastSetCookie = response.headers.getSetCookie();
    for (const line of this.lastSetCookie) {
      const [pair = "", ...attributes] = line.split("; ");
      const at = pair.indexOf("=");
      if (attributes.some((a) => a.toLowerCase() === "max-age=0")) this.cookies.delete(pair.slice(0, at));
      else this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const text = await response.text();
    return { status: response.status, body: text === "" ? null : JSON.parse(text), text };
  }

  async enroll(invite: EnrollmentInvite) {
    const headers = { "x-enrollment-token": invite.token };
    const options = await this.send("GET", "/passkey/generate-register-options", undefined, headers);
    if (options.status !== 200) return options;
    const response = this.authenticator.register({ challenge: options.body.challenge, origin: ORIGIN, rpId: RP_ID });
    return this.send("POST", "/passkey/verify-registration", { response, name: "Laptop" }, headers);
  }

  async signIn(ceremony: { origin?: string; userVerified?: boolean } = {}) {
    const options = await this.send("GET", "/passkey/generate-authenticate-options");
    if (options.status !== 200) return options;
    const response = this.authenticator.authenticate({ challenge: options.body.challenge, origin: ORIGIN, rpId: RP_ID, ...ceremony });
    return this.send("POST", "/passkey/verify-authentication", { response });
  }

  principal(auth: PlaneCAuth): Promise<HumanPrincipal> {
    return auth.guard.requireRole(this.request("GET", "/session"), "auth.session");
  }
}

/** Only bootstrap uses the direct connection. The console always runs as rapt_app. */
export async function bootstrap(test: TestDatabase, email = "owner@example.test"): Promise<EnrollmentInvite> {
  const direct = test.open({});
  try {
    return await bootstrapFirstOwner(direct, { name: "Owner", email });
  } finally {
    await direct.close();
  }
}
