import type { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";

export function setEventLeaseClock(database: DatabaseSync, now: () => number): void {
  database.function("unixepoch", (time, modifier) => {
    assert.equal(time, "now");
    assert.equal(modifier, "subsec");

    return now() / 1_000;
  });
}
