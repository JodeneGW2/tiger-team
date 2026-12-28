import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as Option from "effect/Option";
import { decodeAnswer, decodeTooltip, readCraftCache, readTooltipResponse } from "../scripts/craft-item-inputs.ts";

test("decodeTooltip accepts extra fields and optional nullable strings", () => {
  const full = decodeTooltip({ name: "Lionheart Helm", tooltip: "<table></table>", quality: 4, extra: [1, 2] });

  assert.ok(Option.isSome(full));
  assert.equal(full.value.name, "Lionheart Helm");
  assert.equal(full.value.tooltip, "<table></table>");

  const empty = decodeTooltip({});

  assert.ok(Option.isSome(empty));
  assert.equal(empty.value.name, undefined);
  assert.equal(empty.value.tooltip, undefined);

  const nulled = decodeTooltip({ name: null, tooltip: null });

  assert.ok(Option.isSome(nulled));
  assert.equal(nulled.value.name, null);
  assert.equal(nulled.value.tooltip, null);
});

test("decodeTooltip rejects non-objects and wrong field types", () => {
  for (const invalid of [null, "text", 42, [], { name: 123 }, { tooltip: false }, { name: {}, tooltip: "" }]) {
    assert.ok(Option.isNone(decodeTooltip(invalid)));
  }
});

test("readTooltipResponse preserves 404 sentinel, non-OK HTTP errors, and rejects invalid payloads", async () => {
  assert.deepEqual(
    await readTooltipResponse(7, new Response("missing", { status: 404 })),
    { id: 7, name: null, tooltip: "" },
  );

  await assert.rejects(
    readTooltipResponse(7, new Response("error", { status: 503 })),
    /Stopped: HTTP 503 for recipe 7/u,
  );

  assert.deepEqual(
    await readTooltipResponse(9, new Response(JSON.stringify({ name: "Flask", tooltip: "<b>ok</b>", icon: "inv_potion" }), { status: 200 })),
    { id: 9, name: "Flask", tooltip: "<b>ok</b>" },
  );

  assert.deepEqual(
    await readTooltipResponse(10, new Response(JSON.stringify({ icon: "inv_misc" }), { status: 200 })),
    { id: 10, name: null, tooltip: "" },
  );

  for (const body of ["not-json", "null", "[]", JSON.stringify({ name: 123 }), JSON.stringify({ tooltip: ["x"] })]) {
    await assert.rejects(
      readTooltipResponse(11, new Response(body, { status: 200 })),
      /Stopped: invalid tooltip response for recipe 11/u,
    );
  }
});

test("decodeAnswer validates strict cache entries", () => {
  const valid = decodeAnswer(JSON.stringify({ id: 42, name: null, tooltip: "" }));

  assert.ok(Option.isSome(valid));
  assert.deepEqual(valid.value, { id: 42, name: null, tooltip: "" });

  for (const invalid of [
    "not-json",
    "{}",
    JSON.stringify({ id: 0, name: "Bad", tooltip: "" }),
    JSON.stringify({ id: -1, name: "Bad", tooltip: "" }),
    JSON.stringify({ id: 1.5, name: "Bad", tooltip: "" }),
    JSON.stringify({ id: 1, name: 123, tooltip: "" }),
    JSON.stringify({ id: 1, name: "Ok", tooltip: null }),
    JSON.stringify({ id: 1, name: "Ok", tooltip: "", extra: true }),
  ]) {
    assert.ok(Option.isNone(decodeAnswer(invalid)));
  }
});

test("readCraftCache handles missing file, last-write-wins duplicates, and physical line numbers on corruption", () => {
  const directory = mkdtempSync(join(tmpdir(), "tiger-craft-cache-"));

  try {
    const missing = join(directory, "missing.jsonl");

    assert.equal(readCraftCache(missing).size, 0);

    const validFile = join(directory, "valid.jsonl");

    writeFileSync(validFile, [
      JSON.stringify({ id: 10, name: "Old", tooltip: "v1" }),
      "",
      JSON.stringify({ id: 2, name: null, tooltip: "" }),
      JSON.stringify({ id: 10, name: "New", tooltip: "v2" }),
      "",
    ].join("\n"));

    const loaded = readCraftCache(validFile);

    assert.equal(loaded.size, 2);
    assert.deepEqual(loaded.get(2), { id: 2, name: null, tooltip: "" });
    assert.deepEqual(loaded.get(10), { id: 10, name: "New", tooltip: "v2" });

    const corruptFile = join(directory, "corrupt.jsonl");
    const secretPayload = "secret-record-should-not-appear";

    writeFileSync(corruptFile, [
      JSON.stringify({ id: 1, name: "Valid", tooltip: "ok" }),
      "",
      JSON.stringify({ id: 0, name: secretPayload, tooltip: "" }),
    ].join("\n"));

    assert.throws(
      () => readCraftCache(corruptFile),
      { name: "Error", message: `Invalid craft cache entry at ${corruptFile}:3` },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
