import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { siteCss } from "../src/styles.ts";
import { tokensCss } from "../src/tokens.ts";

test("no custom property is defined twice, so a token cannot be shadowed by a layout variable", () => {
  const names = Array.from(siteCss.matchAll(/(?<![\w-])(--[a-z][a-z0-9-]*)\s*:/gu), match => match[1] ?? "");
  const repeated = names.filter((name, index) => names.indexOf(name) !== index);

  assert.deepEqual(repeated, []);
});

test("every WebKit mask declaration is a real property", () => {
  assert.doesNotMatch(siteCss, /-webkit--webkit/u);
  assert.ok(/-webkit-mask:/u.test(siteCss), "the icon masks keep their WebKit form");
});

test("Carved Stone surface tokens are defined in tokens.ts and astra.css introduces no loose colors or off-scale font sizes", async () => {
  for (const token of ["--stone-rail", "--stone-panel", "--stone-control", "--stone-sel", "--stone-bevel", "--stone-edge", "--stone-dim"]) {
    assert.ok(tokensCss.includes(`${token}:`), `${token} is declared in tokens.ts`);
  }

  for (const unused of ["--stone-lift:", "--status-ok:", "--status-warn:"]) {
    assert.equal(tokensCss.includes(unused), false, `unused token ${unused} stays removed`);
  }

  assert.equal(siteCss.includes(".loot-date"), false, "unused .loot-date selector stays removed");
  assert.ok(
    siteCss.indexOf(".page-wide .m .table-scroll.loot-scroll { max-width: none; }") > siteCss.indexOf(".page-wide .m .table-scroll { max-width: 64rem; }"),
    "full-width loot table override follows and beats the 64rem table-scroll rule",
  );
  assert.doesNotMatch(siteCss, /\.top \.sitenav \{[^}]*flex-wrap:\s*nowrap/u, "narrow-screen site nav wraps instead of scrolling off-screen");

  const astraCss = await readFile(new URL("../../../apps/site/src/styles/astra.css", import.meta.url), "utf8");
  const stripped = astraCss.replace(/data:[^"')]+/gu, "");

  assert.doesNotMatch(stripped, /#[0-9a-f]{3,8}\b|rgba?\(/iu, "astra.css uses only shared color tokens");
  assert.doesNotMatch(stripped, /--astra-orange/u, "the second orange variable is removed");

  for (const match of stripped.matchAll(/font-size\s*:\s*([^;}\n]+)/gu)) {
    const value = (match[1] ?? "").trim();

    assert.ok(value.startsWith("var(--text-") || value === "inherit", `off-scale font-size in astra.css: ${value}`);
  }
});

test("website stylesheets contain no 2px or 3px colored left-only borders or left inset shadows", async () => {
  const targets = [
    ["packages/ui/src/styles.ts", siteCss],
    ["apps/site/src/styles/astra.css", await readFile(new URL("../../../apps/site/src/styles/astra.css", import.meta.url), "utf8")],
    ["apps/site/src/styles/data-report.css", await readFile(new URL("../../../apps/site/src/styles/data-report.css", import.meta.url), "utf8")],
    ["apps/site/src/styles/roster-assistant.css", await readFile(new URL("../../../apps/site/src/styles/roster-assistant.css", import.meta.url), "utf8")],
    ["apps/site/src/components/EventsApp.astro", await readFile(new URL("../../../apps/site/src/components/EventsApp.astro", import.meta.url), "utf8")],
    ["apps/site/src/pages/loot-system.astro", await readFile(new URL("../../../apps/site/src/pages/loot-system.astro", import.meta.url), "utf8")],
  ] as const;

  for (const [label, content] of targets) {
    assert.doesNotMatch(content, /border-left\s*:\s*[23]px|border-left-color|box-shadow\s*:\s*inset\s+[23]px\s+0/u, `${label} has no left-only accent border`);
  }
});
