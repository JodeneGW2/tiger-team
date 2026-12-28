import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { changeField, newFields } from "../scripts/events-editor.ts";

const markup = await readFile(new URL("../components/EventsApp.astro", import.meta.url), "utf8");

const controller = await readFile(new URL("../scripts/events-app.ts", import.meta.url), "utf8");

test("the event page provides the mount, startup and private bootstrap controls", () => {
  const selectors = [...controller.matchAll(/app\.querySelector(?:<[^>]+>)?\("\[(data-[a-z-]+)\]"\)/gu)].map(match => match[1] ?? "");

  assert.deepEqual(selectors.sort(), ["data-events-bootstrap", "data-events-root", "data-events-startup"]);

  for (const selector of selectors) assert.ok(markup.includes(selector));
  assert.ok(markup.includes('type="application/json" data-events-bootstrap'));
});

test("the duration follows the selected kind until the user changes it", () => {
  const dungeon = newFields(null, "dungeon");
  const raid = changeField(changeField(dungeon, "durationMinutes", "60"), "kind", "raid");

  assert.equal(raid.durationMinutes, "120");
  assert.equal(changeField(raid, "durationMinutes", "81").durationMinutes, "81");
  assert.equal(changeField(raid, "kind", "battleground").durationMinutes, dungeon.durationMinutes);
});

test("changing raid size restores the role totals", () => {
  const fields = changeField(newFields(null, "raid"), "raidSize", "10");

  assert.equal(Number(fields.raidTank) + Number(fields.raidHealer) + Number(fields.raidDps), 10);
});
