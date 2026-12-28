import assert from "node:assert/strict";
import { test } from "node:test";
import { foldName, nameIncludes } from "../src/name-fold.ts";

test("fancy letters fold to the plain letters that a member types", () => {
  for (const fancy of ["𝔞𝔩𝔡𝔢𝔯 𝔰𝔱𝔬𝔫𝔢", "𝓐𝓵𝓭𝓮𝓻 𝓢𝓽𝓸𝓷𝓮", "𝐀𝐥𝐝𝐞𝐫 𝐒𝐭𝐨𝐧𝐞", "Ａｌｄｅｒ　Ｓｔｏｎｅ"]) assert.equal(foldName(fancy), "alder stone", fancy);
  assert.equal(foldName("Ⓐⓛⓓⓔⓡ"), "alder");
});

test("case, accents and runs of spaces do not matter", () => {
  assert.equal(foldName("  Sélène   STAR "), "selene star");
  assert.equal(foldName("İstanbul"), "istanbul");
  assert.equal(foldName("Plain"), "plain");
});

test("a name that has no letters to fold stays as it is", () => {
  assert.equal(foldName("%_"), "%_");
  assert.equal(foldName(""), "");
});

test("a name holds a query in either direction", () => {
  assert.equal(nameIncludes("𝔞𝔩𝔡𝔢𝔯 𝔰𝔱𝔬𝔫𝔢", "alder stone"), true);
  assert.equal(nameIncludes("Alder Stone", "𝔰𝔱𝔬𝔫𝔢"), true);
  assert.equal(nameIncludes("Alder Stone", "rowan"), false);
  assert.equal(nameIncludes("Alder Stone", ""), true);
});
