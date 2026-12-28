import assert from "node:assert/strict";
import { test } from "node:test";
import { notFoundLinks, siteLinks } from "./site-nav.ts";

const COPY = new Map([
  ["links", "How we raid | The team | Loot system | Addon | Loot log"],
  ["ui.soon", "Coming soon"],
  ["facts.apply.button", "Apply"],
]);

test("siteLinks ends with Apply on every page, marked current on the apply page", () => {
  const links = siteLinks(COPY, "/roles/tank");

  assert.deepEqual(links.at(-1), { href: "/apply", label: "Apply", current: false });
  assert.equal(siteLinks(COPY, "/apply").at(-1)?.current, true);
  assert.equal(links.find(link => link.href === "/team")?.current, true, "a posting page counts as the team");
});

test("notFoundLinks relabels the roster link as a way back, leaving the rest as siteLinks would", () => {
  const links = notFoundLinks(COPY);

  assert.equal(links.find(link => link.href === "/team")?.label, "Back to the team");
  assert.deepEqual(
    links.filter(link => link.href !== "/team"),
    siteLinks(COPY).filter(link => link.href !== "/team"),
  );
});

test("events is available in the main navigation without a loot log link", () => {
  const links = siteLinks(COPY, "/events");

  assert.deepEqual(links.find(link => link.href === "/events"), { href: "/events", label: "Events", current: true });
  assert.equal(links.some(link => link.href === "/loot"), false);
});

test("the nav links the members' addon page", () => {
  assert.deepEqual(siteLinks(COPY).find(link => link.href === "/addon"), { href: "/addon", label: "Addon", current: false });
});
