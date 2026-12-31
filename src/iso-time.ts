import { z } from "zod";

/**
 * An ISO 8601 time in UTC, such as `2026-12-31T10:00:00Z`. The seconds may be left out (`2026-12-31T10:00Z`):
 * records written that way are valid, and `z.iso.datetime()` alone refuses them.
 */
export const IsoTimeSchema = z.union([z.iso.datetime(), z.iso.datetime({ precision: -1 })]);
