import assert from "node:assert/strict";
import { test } from "node:test";
import { Temporal } from "@js-temporal/polyfill";
import { parseAwayDates } from "../src/away-dates.ts";

const TODAY = Temporal.PlainDate.from("2026-09-23");

test("a month and year do not supply a day", () => {
  assert.equal(parseAwayDates("all of January 2027", TODAY), null);
});

test("a same-month range keeps its explicit year", () => {
  assert.deepEqual(parseAwayDates("Dec 28-30, 2027", TODAY), { from: "2027-12-28", to: "2027-12-30", reasonClass: "other" });
});

test("local dates recognize the same reason words as the model parser", () => {
  assert.equal(parseAwayDates("Oct 30, overtime", TODAY)?.reasonClass, "work");
  assert.equal(parseAwayDates("Nov 3, helping mom", TODAY)?.reasonClass, "family");
  assert.equal(parseAwayDates("Nov 8, out of town", TODAY)?.reasonClass, "travel");
});

test("common phrasings are read without the AI", () => {
  assert.deepEqual(parseAwayDates("out October 30", TODAY), { from: "2026-10-30", to: "2026-10-30", reasonClass: "other" });
  assert.deepEqual(parseAwayDates("Oct 30 to Nov 2 for a work trip", TODAY), { from: "2026-10-30", to: "2026-11-02", reasonClass: "work" });
  assert.deepEqual(parseAwayDates("away October 30-31, family wedding", TODAY), { from: "2026-10-30", to: "2026-10-31", reasonClass: "family" });
  assert.deepEqual(parseAwayDates("vacation 10/30 - 11/2", TODAY), { from: "2026-10-30", to: "2026-11-02", reasonClass: "travel" });
  assert.deepEqual(parseAwayDates("Dec 30 through Jan 2", TODAY), { from: "2026-12-30", to: "2027-01-02", reasonClass: "other" });
  assert.deepEqual(parseAwayDates("out Sept 2nd", TODAY), { from: "2027-09-02", to: "2027-09-02", reasonClass: "other" }, "a past date means next year");
  assert.deepEqual(parseAwayDates("September 22 to September 24", TODAY), { from: "2026-09-22", to: "2026-09-24", reasonClass: "other" }, "a range that reaches today is this year");
  assert.deepEqual(parseAwayDates("out Sep 23", TODAY), { from: "2026-09-23", to: "2026-09-23", reasonClass: "other" }, "today is this year");
});

test("phrasings it cannot read go to the AI", () => {
  assert.equal(parseAwayDates("out next Tuesday", TODAY), null);
  assert.equal(parseAwayDates("busy for a while", TODAY), null);
  assert.equal(parseAwayDates("Feb 30", TODAY), null, "a date that does not exist");
});
