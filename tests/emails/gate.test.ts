import { beforeEach, describe, expect, it, vi } from "vitest";
import { EmailValidationError, renderEmail } from "../../src/emails/index.js";
import { SCAN_LINKS, TEST_CONFIG, cardShippedFixture } from "./fixtures.js";

/**
 * Input checks stop a scan link long before the output gate, so each part of the
 * gate is exercised by making a template or the layout produce one.
 */
const inject = vi.hoisted(() => ({ part: "" as "" | "subject" | "preheader" | "text" | "href" }));

vi.mock("../../src/emails/templates/card-shipped.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/emails/templates/card-shipped.js")>();
  return {
    cardShipped: (...args: Parameters<typeof original.cardShipped>) => {
      const content = original.cardShipped(...args);
      const link = "https://raptcards.com/c/TESTCODE";
      if (inject.part === "subject") content.subject = link;
      if (inject.part === "preheader") content.preheader = link;
      if (inject.part === "href") content.blocks.push({ type: "button", label: "Open", href: link });
      return content;
    },
  };
});

vi.mock("../../src/emails/layout.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/emails/layout.js")>();
  return {
    ...original,
    renderLayoutText: (...args: Parameters<typeof original.renderLayoutText>) =>
      inject.part === "text" ? "https://raptcards.com/c/TESTCODE" : original.renderLayoutText(...args),
  };
});

const render = () => renderEmail({ template: "card_shipped", data: cardShippedFixture }, TEST_CONFIG);

describe("the output gate", () => {
  beforeEach(() => {
    inject.part = "";
  });

  it("uses the synthetic scan link and passes a clean email", () => {
    expect(SCAN_LINKS[0]).toBe("https://raptcards.com/c/TESTCODE");
    expect(render).not.toThrow();
  });

  it.each(["subject", "preheader", "text", "href"] as const)("refuses a scan link in the %s", (part) => {
    inject.part = part;
    let caught: unknown;
    try {
      render();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EmailValidationError);
    expect((caught as EmailValidationError).issues.map((issue) => issue.path)).toContain(`output.${part}`);
  });
});
