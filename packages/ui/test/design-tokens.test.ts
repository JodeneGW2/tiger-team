import assert from "node:assert/strict";
import { test } from "node:test";
import { siteCss } from "../src/styles.ts";

test("no custom property is defined twice, so a token cannot be shadowed by a layout variable", () => {
  const names = Array.from(siteCss.matchAll(/(?<![\w-])(--[a-z][a-z0-9-]*)\s*:/gu), match => match[1] ?? "");
  const repeated = names.filter((name, index) => names.indexOf(name) !== index);

  assert.deepEqual(repeated, []);
});

test("every WebKit mask declaration is a real property", () => {
  assert.doesNotMatch(siteCss, /-webkit--webkit/u);
  assert.ok(/-webkit-mask:/u.test(siteCss), "the icon masks keep their WebKit form");
});

