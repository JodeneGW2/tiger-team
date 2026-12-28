import assert from "node:assert/strict";
import { test } from "node:test";
import { eventInitialData } from "./events.ts";

test("initial data uses the existing schema and only an empty marker permits the API fallback", () => {
  const data = { session: { memberId: "member", displayName: "Member", canManage: false, csrfToken: "token" }, events: [], google: null, nextCursor: null };
  assert.deepEqual(eventInitialData(JSON.stringify({ status: 200, data })), data);
  assert.equal(eventInitialData(""), null);
  assert.equal(eventInitialData(" \n "), null);

  for (const invalid of ['{"status":503,"error":"internal details"}', "{", "null", '{"status":200,"data":{}}']) {
    assert.throws(() => eventInitialData(invalid), { message: "Events could not be loaded. Try again." });
  }
});
