import assert from "node:assert/strict";
import { test } from "node:test";
import { Temporal } from "@js-temporal/polyfill";
import { GUILD_TIME_ZONE, raidForDate } from "../src/raid-schedule.ts";

test("raid dates retain Central Time across both daylight saving changes", () => {
  const cases = [
    ["2026-10-25", "2026-10-26T01:00:00Z", "2026-10-26T03:00:00Z"],
    ["2026-10-28", "2026-10-29T01:00:00Z", "2026-10-29T03:00:00Z"],
    ["2026-11-01", "2026-11-02T02:00:00Z", "2026-11-02T04:00:00Z"],
    ["2026-11-04", "2026-11-05T02:00:00Z", "2026-11-05T04:00:00Z"],
    ["2027-03-07", "2027-03-08T02:00:00Z", "2027-03-08T04:00:00Z"],
    ["2027-03-14", "2027-03-15T01:00:00Z", "2027-03-15T03:00:00Z"],
  ] as const;

  for (const [date, start, end] of cases) {
    const raid = raidForDate(Temporal.PlainDate.from(date));
    assert.ok(raid);
    assert.equal(raid.startsAt.toString(), start);
    assert.equal(raid.endsAt.toString(), end);
  }
});

test("each week has only Wednesday and Sunday raids, totaling four hours", () => {
  for (let week = 0; week < 53; week += 1) {
    const monday = Temporal.PlainDate.from("2026-09-14").add({ weeks: week });
    const raidDays: number[] = [];
    let raidHours = 0;

    for (let day = 0; day < 7; day += 1) {
      const date = monday.add({ days: day });
      const raid = raidForDate(date);

      if (raid !== null) {
        raidDays.push(date.dayOfWeek);
        raidHours += raid.startsAt.until(raid.endsAt).total("hours");
      }
    }

    assert.deepEqual(raidDays, [3, 7]);
    assert.equal(raidHours, 4);
  }
});

test("raid starts at 8:00 and stops at 10:00, using the local date", () => {
  const cases = [
    ["2026-11-05T01:59:59.999999999Z", false],
    ["2026-11-05T02:00:00Z", true],
    ["2026-11-05T03:59:59.999999999Z", true],
    ["2026-11-05T04:00:00Z", false],
    ["2026-11-06T02:00:00Z", false],
    ["2026-11-09T02:00:00Z", true],
    ["2026-10-26T01:00:00Z", true],
    ["2026-10-26T03:00:00Z", false],
    ["2026-11-04T02:00:00Z", false],
    ["2026-11-01T07:00:00Z", false],
  ] as const;

  for (const [instant, expected] of cases) {
    const now = Temporal.Instant.from(instant);
    const raid = raidForDate(now.toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate());

    assert.equal(raid !== null && Temporal.Instant.compare(now, raid.startsAt) >= 0 && Temporal.Instant.compare(now, raid.endsAt) < 0, expected, instant);
  }
});
