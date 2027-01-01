// Chromium 156+ reports a static fingerprint-resistant quota (usage + 10 GiB)
// while the enforced OPFS limit stays disk-based; a 20 GiB receive must not be
// rejected up front just because the reported free space is 10 GiB.
import test from "node:test";
import assert from "node:assert/strict";
import { checkReportedSpace, NotEnoughSpaceError } from "../src/opfs/storageQuota.ts";

const GiB = 1024 ** 3;

test("Chromium's static 10 GiB reported quota does not reject a 20 GiB OPFS receive", () => {
  assert.deepEqual(checkReportedSpace(10 * GiB, 0, 20 * GiB), { free: 10 * GiB });
  assert.deepEqual(checkReportedSpace(11 * GiB, 1 * GiB, 20 * GiB), { free: 10 * GiB });
});

test("a smaller reported quota still rejects oversized receives early", () => {
  assert.throws(
    () => checkReportedSpace(6 * GiB, 1 * GiB, 6 * GiB),
    (err: unknown) =>
      err instanceof NotEnoughSpaceError && /not enough local storage space/.test(err.message),
  );
});

test("reported free space that covers the transfer passes", () => {
  assert.deepEqual(checkReportedSpace(10 * GiB, 0, 4 * GiB), { free: 10 * GiB });
});
