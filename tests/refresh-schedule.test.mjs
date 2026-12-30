import assert from "node:assert/strict";
import test from "node:test";
import { RefreshSchedule } from "../src/favorites.js";

test("next refresh follows cron 7 3,9,15,21 * * * across slots, day, month, and year boundaries", () => {
  assert.equal(RefreshSchedule.cron, "7 3,9,15,21 * * *");
  const cases = [
    ["2026-08-26T03:06:59.000Z", "2026-08-26T03:07:00.000Z"],
    ["2026-08-26T03:07:00.000Z", "2026-08-26T09:07:00.000Z"],
    ["2026-08-26T05:00:00.000Z", "2026-08-26T09:07:00.000Z"],
    ["2026-08-26T12:00:00.000Z", "2026-08-26T15:07:00.000Z"],
    ["2026-08-26T18:00:00.000Z", "2026-08-26T21:07:00.000Z"],
    ["2026-08-26T21:07:00.000Z", "2026-08-27T03:07:00.000Z"],
    ["2026-08-26T23:00:00.000Z", "2026-08-27T03:07:00.000Z"],
    ["2026-08-31T22:00:00.000Z", "2026-09-01T03:07:00.000Z"],
    ["2028-02-28T22:00:00.000Z", "2028-02-29T03:07:00.000Z"],
    ["2028-02-29T22:00:00.000Z", "2028-03-01T03:07:00.000Z"],
    ["2026-12-31T22:00:00.000Z", "2027-01-01T03:07:00.000Z"],
  ];
  for (const [now, expected] of cases) {
    assert.equal(RefreshSchedule.nextRefreshTime(Date.parse(now)).toISOString(), expected);
  }
});
