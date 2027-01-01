import type { JobFacts } from "./runner.js";

/** More ids than this say no more than their number does. */
const IDS_IN_A_LINE = 50;

/** A list for the log. Only the fields named here go in, and only so many entries. */
export const listed = <T>(name: string, entries: readonly T[], show: (entry: T) => JobFacts): JobFacts =>
  entries.length === 0 ? {} : { [name]: entries.slice(0, IDS_IN_A_LINE).map(show), [`${name}Count`]: entries.length };

export const counted = (name: string, count: number): JobFacts => (count === 0 ? {} : { [name]: count });
export const orNothing = (facts: JobFacts): JobFacts | null => (Object.keys(facts).length === 0 ? null : facts);
