import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const page = readFileSync(fileURLToPath(new URL("../pages/loot-system.astro", import.meta.url)), "utf8");

const script = readFileSync(fileURLToPath(new URL("../scripts/loot-system.ts", import.meta.url)), "utf8");

const readout = readFileSync(fileURLToPath(new URL("../components/StepReadout.astro", import.meta.url)), "utf8");

const STATUS_REGIONS = ["data-contest-status", "data-award-status"];

function tagWith(attribute: string, source = page): string {
  const match = new RegExp(`<[^>]*\\b${attribute}\\b[^>]*>`, "u").exec(source);

  assert.ok(match, `the page has no element with ${attribute}`);

  return match[0];
}

test("a label the autoplay loop rewrites every frame is not a live region", () => {
  for (const attribute of ["data-readout-label", "data-readout-result"]) {
    assert.doesNotMatch(tagWith(attribute, readout), /aria-live/u, `${attribute} must not announce`);
  }
});

test("no readout on this page announces, because every diagram here autoplays", () => {
  assert.equal(/<StepReadout[^>]*\blive\b/u.test(page), false);
  assert.equal((page.match(/<StepReadout/gu) ?? []).length, 4, "all four readouts are covered by that rule");
});

test("each diagram announces only after a person takes it", () => {
  for (const attribute of STATUS_REGIONS) {
    const status = tagWith(attribute);

    assert.match(status, /aria-live="polite"/u, `${attribute} keeps manual steps reportable`);
    assert.match(status, /class="qm-sr"/u, `${attribute} is for a screen reader, not the layout`);

    assert.match(page, new RegExp(`<p class="qm-sr" ${attribute} aria-live="polite"></p>`, "u"));
  }

  assert.match(page, /<script src="\.\.\/scripts\/loot-system\.ts"><\/script>/u);
  assert.equal((script.match(/let driven = false;/gu) ?? []).length, STATUS_REGIONS.length);
  assert.equal((script.match(/driven = true;/gu) ?? []).length, STATUS_REGIONS.length);

  assert.match(script, /\n\s*if \(driven\) say\(status, step\.label\);/u);
  assert.match(script, /const announce = \(\): void => \{\s*if \(!driven\) return;/u);
  assert.equal((script.match(/\n\s*announce\(\);/gu) ?? []).length, 2, "one announcement per manual award action");
});
