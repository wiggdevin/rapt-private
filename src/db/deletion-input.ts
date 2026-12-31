import { EXTERNAL_COPY_KINDS, type ExternalCopyId } from "../deletion/ports.js";

/** Ids and references end up in logs and receipts, so free text is refused. The value is not repeated in the error. */
export function assertReference(value: string, name: string): void {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,120}$/.test(value)) throw new Error(`Invalid ${name}`);
}

/** Reads each field once. What was checked here is what is compared and stored. */
export function plainCopyId({ copyId, kind }: ExternalCopyId): ExternalCopyId {
  assertReference(copyId, "external copy id");
  if (!EXTERNAL_COPY_KINDS.includes(kind)) throw new Error("Unknown kind of external copy");
  return { copyId, kind };
}

/** Reads the length once, and copies each entry before it reads the next: two entries may be one object that changes. */
export function plainCopyIds(given: readonly ExternalCopyId[]): ExternalCopyId[] {
  if (!Array.isArray(given)) throw new Error("The external copies are not a list");
  const { length } = given;
  const copies: ExternalCopyId[] = [];
  for (let index = 0; index < length; index++) {
    const entry: ExternalCopyId | undefined = given[index];
    if (!entry) throw new Error("An external copy is missing from the list");
    copies.push(plainCopyId(entry));
  }
  return copies;
}
