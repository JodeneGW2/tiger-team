import assert from "node:assert/strict";
import { test } from "node:test";
import { stageNotReady } from "./stage-ready.ts";

const answer = (status: number, type: string) => new Response(null, { status, headers: { "content-type": type } });

test("a new stage that answers the roster with a page is asked again", () => {
  assert.equal(stageNotReady("/public/roster.json", answer(200, "text/html; charset=utf-8")), true);
  assert.equal(stageNotReady("/public/roster.json", answer(404, "text/html")), true);
  assert.equal(stageNotReady("/public/roster.json", answer(200, "application/json")), false);
});

test("a server error is never asked again", () => {
  for (const path of ["/public/roster.json", "/interactions", "/__e2e/sql"]) assert.equal(stageNotReady(path, answer(500, "text/html")), false);
});

test("only a stage route that is missing or has an old key is asked again", () => {
  assert.equal(stageNotReady("/__e2e/sql", answer(404, "text/plain")), true);
  assert.equal(stageNotReady("/__e2e/sql", answer(401, "text/plain")), false);
  assert.equal(stageNotReady("/interactions", answer(401, "text/plain")), true);
  assert.equal(stageNotReady("/apply", answer(404, "text/html")), false);
});
