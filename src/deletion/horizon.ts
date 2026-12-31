/**
 * The limits a deletion has to outwait, in whole seconds. Each one is only true if something enforces it: storage for
 * the token, the job runner for the job, the uploader or a proxy for the transfer.
 */
export interface DeletionHorizonLimits {
  /** Longest life of an upload grant. It limits when an upload may START, not when it ends. */
  maxTokenLifeSeconds: number;
  /** Longest a job may run, including a promotion copy it started, even if storage finishes it after the job. */
  maxJobRuntimeSeconds: number;
  /** Longest one accepted upload may take. */
  maxUploadTransferSeconds: number;
  /** Time between reading an order as ACTIVE and the DELETING commit, plus the clock difference between the parties. */
  transactionDelayAllowanceSeconds: number;
}

/** Placeholders on the safe side, not measurements. Set all four from what the deployment really enforces. */
export const DEFAULT_DELETION_HORIZON_LIMITS: Readonly<DeletionHorizonLimits> = {
  maxTokenLifeSeconds: 120,
  maxJobRuntimeSeconds: 900,
  maxUploadTransferSeconds: 600,
  transactionDelayAllowanceSeconds: 30,
};

const MAY_BE_ZERO: ReadonlySet<string> = new Set<keyof DeletionHorizonLimits>(["maxJobRuntimeSeconds"]);

export function resolveHorizonLimits(limits: Partial<DeletionHorizonLimits> = {}): DeletionHorizonLimits {
  const resolved = { ...DEFAULT_DELETION_HORIZON_LIMITS, ...limits };
  for (const name of Object.keys(DEFAULT_DELETION_HORIZON_LIMITS) as Array<keyof DeletionHorizonLimits>) {
    const value = resolved[name];
    if (!Number.isSafeInteger(value) || value < (MAY_BE_ZERO.has(name) ? 0 : 1)) {
      throw new Error(`${name} must be a whole number of seconds${MAY_BE_ZERO.has(name) ? "" : " above zero"}`);
    }
  }
  return resolved;
}

/** `max_token_life + max_job_runtime + max_upload_duration`, plus the transaction-delay allowance. */
export function minimumDeletionHorizonSeconds(limits: DeletionHorizonLimits): number {
  return (
    limits.maxTokenLifeSeconds +
    limits.maxJobRuntimeSeconds +
    limits.maxUploadTransferSeconds +
    limits.transactionDelayAllowanceSeconds
  );
}

/** A configured horizon can lengthen the computed one. A shorter one is raised to it. */
export function effectiveHorizonMs(limits: DeletionHorizonLimits, configuredMs?: number): number {
  if (configuredMs !== undefined && (!Number.isSafeInteger(configuredMs) || configuredMs <= 0)) {
    throw new Error("maxGrantHorizonMs must be a whole number of milliseconds above zero");
  }
  return Math.max(minimumDeletionHorizonSeconds(limits) * 1000, configuredMs ?? 0);
}
