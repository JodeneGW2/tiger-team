import assert from "node:assert/strict";
import { test } from "node:test";
import { stageCalls } from "./stage-calls.ts";

test("a later reply cannot hide a pending write or change a past snapshot", async () => {
  const cursors: number[] = [];
  const rows = [{ seq: 1, status: 204 }, { seq: 3, status: 0 }, { seq: 4, status: 429 }];

  const calls = stageCalls(async after => {
    cursors.push(after);

    return structuredClone(rows.filter(row => row.seq > after));
  });

  const first = await calls();

  rows[1] = { seq: 3, status: 403 };
  assert.deepEqual(await calls(), rows);
  assert.equal(first[1]?.status, 0);
  rows.push({ seq: 5, status: 200 });
  assert.deepEqual(await calls(), rows);
  assert.deepEqual(await calls(), rows);
  assert.deepEqual(cursors, [0, 1, 4, 5]);
});

test("concurrent polls keep the prefix that each request used", async () => {
  let release: () => void = () => assert.fail("The first poll has not started");
  const late = new Promise<void>(resolve => { release = () => { resolve(); }; });
  const cursors: number[] = [];

  const calls = stageCalls(async after => {
    cursors.push(after);

    if (cursors.length === 1) {
      await late;

      return [{ seq: 1, status: 200 }];
    }

    return [{ seq: 1, status: 200 }, { seq: 2, status: 204 }].filter(row => row.seq > after);
  });

  const first = calls();

  assert.equal((await calls()).length, 2);
  release();
  assert.equal((await first).length, 1);
  assert.equal((await calls()).length, 2);
  assert.deepEqual(cursors, [0, 0, 2]);
});
