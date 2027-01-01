export class NotEnoughSpaceError extends Error {
  constructor(needed: number, available: number) {
    super(`not enough local storage space (need ${needed} bytes, ~${available} free)`);
    this.name = "NotEnoughSpaceError";
  }
}

const CHROMIUM_STATIC_QUOTA_FREE = 10 * 1024 ** 3;
const STATIC_QUOTA_TOLERANCE = 1024 * 1024;

// Chromium 156+ caps the *reported* quota at usage + min(10 GiB, disk size) for
// fingerprinting protection, while the enforced limit stays disk-based. A
// reported free space of exactly 10 GiB therefore must not reject larger
// transfers; a real QuotaExceededError from the OPFS worker still becomes
// NotEnoughSpaceError. Other reported limits keep the early rejection.
export function checkReportedSpace(quota: number, usage: number, declaredBytes: number): { free: number } {
  const free = quota - usage;
  const staticChromiumQuota = Math.abs(free - CHROMIUM_STATIC_QUOTA_FREE) <= STATIC_QUOTA_TOLERANCE;
  if (free < declaredBytes && !staticChromiumQuota) throw new NotEnoughSpaceError(declaredBytes, free);
  return { free };
}
