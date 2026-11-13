// The posting schedule: the 7th at 08:00 UTC, from two numbers in src/server/config.ts. No database.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  isPostTime, POST_DAY_UTC, POST_HOUR_UTC, postDateText, postDayOrdinal, postHourText, postTimeFor, postTimeText, REFRESH_MAX_AGE_HOURS, settledFrom,
} from "../src/server/config";

test("the schedule is the 7th at 08:00 UTC, and a refresh may be at most 72 hours old", () => {
  assert.deepEqual([POST_DAY_UTC, POST_HOUR_UTC, REFRESH_MAX_AGE_HOURS], [7, 8, 72]);
});

test("postTimeFor and settledFrom: the 7th of the following month, across a year end", () => {
  assert.equal(postTimeFor("2026-10").toISOString(), "2026-11-07T08:00:00.000Z");
  assert.equal(postTimeFor("2026-12").toISOString(), "2027-01-07T08:00:00.000Z");
  assert.equal(postTimeFor("2028-01").toISOString(), "2028-02-07T08:00:00.000Z");
  assert.equal(settledFrom("2026-10").toISOString(), "2026-11-07T00:00:00.000Z");
  assert.equal(settledFrom("2026-12").toISOString(), "2027-01-07T00:00:00.000Z");
});

test("isPostTime: false until the 7th at 08:00 UTC, then true for the rest of the month", () => {
  const at = (iso: string) => isPostTime(new Date(iso));
  assert.equal(at("2026-11-01T00:00:00Z"), false);
  assert.equal(at("2026-11-06T23:59:59Z"), false);
  assert.equal(at("2026-11-07T00:00:00Z"), false, "the 7th before 08:00");
  assert.equal(at("2026-11-07T07:59:59.999Z"), false);
  assert.equal(at("2026-11-07T08:00:00.000Z"), true);
  assert.equal(at("2026-11-07T08:59:00Z"), true);
  assert.equal(at("2026-11-30T23:59:59Z"), true);
  // A new month starts the wait again, for the month that just ended.
  assert.equal(at("2026-12-01T00:00:00Z"), false);
  assert.equal(at("2027-01-07T07:59:59Z"), false);
  assert.equal(at("2027-01-07T08:00:00Z"), true);
});

test("the schedule in words: UTC with the Pacific equivalent", () => {
  assert.equal(postHourText(), "08:00 UTC");
  assert.equal(postTimeText(), "08:00 UTC (midnight PST, 1 AM PDT)");
  assert.equal(postDayOrdinal(), "7th");
  assert.equal(postDateText("2026-10"), "7 November at 08:00 UTC (midnight PST, 1 AM PDT)");
  assert.equal(postDateText("2026-12"), "7 January at 08:00 UTC (midnight PST, 1 AM PDT)");
});

test("vercel.json runs the cron once a day at the post hour", () => {
  const config = JSON.parse(readFileSync(fileURLToPath(new URL("../vercel.json", import.meta.url)), "utf8")) as { crons: { path: string; schedule: string }[] };
  assert.deepEqual(config.crons, [{ path: "/api/cron", schedule: `0 ${POST_HOUR_UTC} * * *` }]);
});
