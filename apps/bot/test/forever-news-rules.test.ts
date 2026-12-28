import assert from "node:assert/strict";
import { test } from "node:test";
import { closedNewsDays, isUrgent, itemNewsDay, itemSource, newsDayClosingOn, newsDayOf, newsPostAt } from "../src/forever-news-rules.ts";
import { dayItems } from "./forever-news-fixture.ts";

test("a news day runs from 5:50 pm Central to 5:50 pm Central, and 5:50 pm itself starts the next day", () => {
  assert.deepEqual(newsDayOf("2026-11-06T23:49:59Z"), { day: "2026-11-06", start: "2026-11-05T23:50:00Z", end: "2026-11-06T23:50:00Z" });
  assert.equal(newsDayOf("2026-11-06T23:50:00Z").day, "2026-11-07");
  assert.equal(newsDayOf("2026-11-05T23:50:00Z").day, "2026-11-06");
  assert.equal(newsDayOf("2026-11-05T23:49:59Z").day, "2026-11-05");
});

test("the summary of a news day posts at 6 pm Central, ten minutes after the day closes", () => {
  assert.equal(new Date(newsPostAt(newsDayClosingOn("2026-11-06"))).toISOString(), "2026-11-07T00:00:00.000Z");
  assert.equal(new Date(newsPostAt(newsDayClosingOn("2026-10-30"))).toISOString(), "2026-10-30T23:00:00.000Z", "6 pm Central daylight time");
});

test("the clock change on 1 November 2026 gives a 25-hour news day, and the one in March a 23-hour day", () => {
  const long = newsDayClosingOn("2026-11-01");

  assert.equal(long.start, "2026-10-31T22:50:00Z");
  assert.equal(long.end, "2026-11-01T23:50:00Z");
  assert.equal((Date.parse(long.end) - Date.parse(long.start)) / 3_600_000, 25);
  assert.equal(newsDayOf("2026-11-01T23:30:00Z").day, "2026-11-01");
  assert.equal(newsDayOf("2026-11-01T23:50:00Z").day, "2026-11-02");

  const short = newsDayClosingOn("2026-03-08");

  assert.equal((Date.parse(short.end) - Date.parse(short.start)) / 3_600_000, 23);
  assert.equal(newsDayOf("2026-03-08T22:49:59Z").day, "2026-03-08");
  assert.equal(newsDayOf("2026-03-08T22:50:00Z").day, "2026-03-09");
});

test("the days before the clock change keep Central daylight time", () => {
  assert.equal(newsDayOf("2026-10-31T22:49:59Z").day, "2026-10-31");
  assert.equal(newsDayOf("2026-10-31T22:50:00Z").day, "2026-11-01");
});

test("closed days are listed newest first, and a day that is still open is not closed", () => {
  assert.deepEqual(closedNewsDays("2026-11-07T00:30:00Z", 2).map(day => day.day), ["2026-11-06", "2026-11-05"]);
  assert.deepEqual(closedNewsDays("2026-11-06T23:30:00Z", 2).map(day => day.day), ["2026-11-05", "2026-11-04"]);
  assert.deepEqual(closedNewsDays("2026-11-02T00:00:00Z", 3).map(day => day.day), ["2026-11-01", "2026-10-31", "2026-10-30"]);
});

test("an item belongs to the day of its publish time, unless the bot saw it after that day closed", () => {
  assert.equal(itemNewsDay({ published_at: "2026-11-06T21:16:07Z", created_at: "2026-11-06T21:30:00Z" }).day, "2026-11-06");
  assert.equal(itemNewsDay({ published_at: "2026-11-06T23:45:00Z", created_at: "2026-11-06T23:55:00Z" }).day, "2026-11-07");
  assert.equal(itemNewsDay({ published_at: "2026-11-06T23:40:00Z", created_at: "2026-11-06T23:50:00.000Z" }).day, "2026-11-06");
  assert.equal(itemNewsDay({ published_at: "2026-11-06T23:40:00Z", created_at: "2026-11-06T23:50:30.000Z" }).day, "2026-11-06");
  assert.equal(itemNewsDay({ published_at: "2026-11-06T23:40:00Z", created_at: "2026-11-06T23:51:00.000Z" }).day, "2026-11-07", "a minute after the close is late");
  assert.equal(itemNewsDay({ published_at: "2026-11-06T23:40:00Z", created_at: "2026-11-06T23:55:00.000Z" }).day, "2026-11-07");
  assert.equal(itemNewsDay({ published_at: "2026-11-07T00:00:00Z", created_at: "2026-11-07T00:05:00Z" }).day, "2026-11-07");
});

test("the source of an item comes from its ID", () => {
  assert.equal(itemSource("383778"), "wowhead");
  assert.equal(itemSource("icy-123"), "icy-veins");
  assert.equal(itemSource("fc-hotfix-2026-11-07"), "foreverchanges");
});

test("urgent news is maintenance or downtime, a new build, or a new patch, and never a daily hotfix", () => {
  const urgent = (title: string, summary = "") => isUrgent({ title, summary });

  assert.equal(urgent("ForeverChanges: Build 1.60.1.70862, November 7, 2026"), true);
  assert.equal(urgent("Servers down for emergency maintenance"), true);
  assert.equal(urgent("Realm restart tonight"), true);
  assert.equal(urgent("Fixing the restart button in the options menu"), false);
  assert.equal(urgent("Brief downtime on Tuesday"), true);
  assert.equal(urgent("Blizzard Taking Down WoW: Forever Servers Shortly"), true);
  assert.equal(urgent("Servers going offline for a quick fix"), true);
  assert.equal(urgent("Realm shutdown tonight"), true);
  assert.equal(urgent("Servers will be taken down at 5 am"), true);
  assert.equal(urgent("Servers were taken down this morning"), true);
  assert.equal(urgent("Servers are being taken down"), true);
  assert.equal(urgent("Shutdown of the servers tonight"), true);
  assert.equal(urgent("Taking down Ragnaros: a raid guide"), false);
  assert.equal(urgent("Shutting down the server-first race"), false);
  assert.equal(urgent("Update", "The servers are offline while Blizzard fixes a bug."), false);
  assert.equal(urgent("Weekly reset", "Scheduled maintenance starts at 5 am."), false);
  assert.equal(urgent("Class tuning arrives on November 10", "Blizzard plans a short maintenance window after the tuning, and the downtime is expected to be small. Pets and Voidwalkers tank like Classic Era."), false);
  assert.equal(urgent("Scheduled maintenance on Tuesday", "Realms close at 5 am."), true);
  assert.equal(urgent("WoW Forever Patch Notes for 1.61"), true);
  assert.equal(urgent("A new patch arrives next week"), true);
  assert.equal(urgent("Patch 1.61.0 is live"), true);
  assert.equal(urgent("ForeverChanges: Hotfix, November 7, 2026"), false);
  assert.equal(urgent("WoW Forever Hotfix Patch Notes, November 9"), false);
  assert.equal(urgent("Enemy Spawns, Items, Plainsrunning Fixes: WoW Forever Hotfixes"), false);
  assert.equal(urgent("ForeverChanges: Announced, November 7, 2026"), false);
  assert.equal(urgent("Class tuning arrives on November 10"), false);
});

test("on the 24 items of 6 November only the new ForeverChanges build is urgent", () => {
  const urgent = dayItems().filter(item => isUrgent(item)).map(item => item.title);

  assert.deepEqual(urgent, ["ForeverChanges: Build 1.60.1.70862, November 7, 2026"]);
});
