import { strict as assert } from "node:assert";
import { test } from "node:test";
import { addonShotsHtml } from "../src/addon-shots.ts";

const shot = { file: "example", width: 1200, height: 820, alt: "A & B", caption: "A < B", ready: true };

test("gallery limits ready shots and selects the layout", () => {
  assert.equal(addonShotsHtml("Test", []), "");
  assert.equal(addonShotsHtml("Test", [{ ...shot, ready: false }]), "");
  const one = addonShotsHtml("Test", [shot]);
  assert.match(one, /class="shot-set"/u);
  assert.match(one, /A &amp; B/u);
  const claim = addonShotsHtml("Loot", [{ ...shot, width: 840, height: 504 }]);
  assert.ok(claim.includes("example-600.webp 600w, /images/addon/example.webp 840w"));
  assert.match(one, /A &lt; B/u);
  assert.match(addonShotsHtml("Test", [shot, shot]), /shot-set is-pair/u);
  assert.match(addonShotsHtml("Test", [shot, shot, shot]), /shot-set is-list/u);
  assert.equal(addonShotsHtml("Test", Array.from({ length: 7 }, () => shot)).match(/data-shot href/gu)?.length, 6);
});
