import assert from "node:assert/strict";
import { test } from "node:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { publicFeeds } from "@tiger/core/public-feeds";
import { loadPublicFeed } from "../client/public-feed.ts";

const decodePublicPrizedSync = Schema.decodeUnknownSync(publicFeeds.prized.schema);

const decodePublicPrizedOption = Schema.decodeUnknownOption(publicFeeds.prized.schema);

test("the public prized feed takes an item with no season, a null season and a season name", () => {
  const parsed = decodePublicPrizedSync({
    revision: 4,
    prized: [{ item_id: 1, name: "One" }, { item_id: 2, name: "Two", season: null }, { item_id: 3, name: "Three", season: "Season 2" }],
  });

  assert.deepEqual(parsed.prized.map(item => item.season), [undefined, null, "Season 2"]);
});

test("must fail: a season that is not text is refused", () => {
  assert.equal(Option.isSome(decodePublicPrizedOption({ revision: 0, prized: [{ item_id: 1, name: "One", season: 2 }] })), false);
});

test("the public list omits old assignment records during the change to Legendary chains", () => {
  const list = decodePublicPrizedSync({ revision: 3, prized: [], assignments: [{ recipient: "Synthetic" }] });

  assert.deepEqual(list, { revision: 3, prized: [] });
});

test("loadPublicFeed returns none on network and invalid JSON failures without throwing", async t => {
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("offline");
  });
  assert.equal(Option.isNone(await loadPublicFeed(publicFeeds.prized)), true);

  t.mock.method(globalThis, "fetch", async () => new Response("not-json", { status: 200 }));
  assert.equal(Option.isNone(await loadPublicFeed(publicFeeds.prized)), true);
});

test("fallback build with failed refresh shows unavailable state while live empty response confirms empty list", async t => {
  const makeState = () => {
    const revEl = { textContent: "Revision v0" };

    const emptyEl = {
      textContent: "No items are on the prized list yet.",
      hidden: false,
      toggleAttribute(name: string, force?: boolean) {
        if (name === "hidden") this.hidden = Boolean(force);
      },
    };

    const listItems: object[] = [];

    const listEl = {
      hidden: true,
      children: listItems,
      replaceChildren(...items: object[]) { this.children = items; },
      toggleAttribute(name: string, force?: boolean) {
        if (name === "hidden") this.hidden = Boolean(force);
      },
    };

    const root = {
      dataset: {
        prizedSource: "fallback",
        versionTemplate: "Revision v{revision}",
        emptyText: "No items are on the prized list yet.",
        unavailableText: "The prized list is temporarily unavailable. Refresh to try again.",
      },
      querySelector(selector: string) {
        if (selector === "[data-prized-rev]") return revEl;

        if (selector === "[data-prized-items]") return listEl;

        if (selector === "[data-prized-items-empty]") return emptyEl;

        return null;
      },
    };

    return { root, revEl, emptyEl, listEl };
  };

  let state = makeState();

  const documentMock = {
    querySelector(selector: string) {
      return selector === "[data-prized-live]" ? state.root : null;
    },
    querySelectorAll() { return []; },
    createElement() { return { className: "", textContent: "", append() {} }; },
  };

  const windowMock = {
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    addEventListener() {},
  };

  Object.defineProperty(globalThis, "document", { value: documentMock, configurable: true });
  Object.defineProperty(globalThis, "window", { value: windowMock, configurable: true });
  Object.defineProperty(globalThis, "matchMedia", { value: windowMock.matchMedia, configurable: true });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "document");
    Reflect.deleteProperty(globalThis, "window");
    Reflect.deleteProperty(globalThis, "matchMedia");
  });

  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
  const failTag = "prized-fallback-fail";
  await import(`../scripts/loot-system.ts?test=${failTag}`);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(state.revEl.textContent, "", "fallback failure clears fake revision");
  assert.equal(state.emptyEl.textContent, "The prized list is temporarily unavailable. Refresh to try again.");
  assert.equal(state.emptyEl.hidden, false);
  assert.equal(state.listEl.hidden, true);

  state = makeState();
  t.mock.method(globalThis, "fetch", async () => Response.json({ revision: 0, prized: [] }));
  const liveTag = "prized-live-empty";
  await import(`../scripts/loot-system.ts?test=${liveTag}`);
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(state.revEl.textContent, "Revision v0");
  assert.equal(state.emptyEl.textContent, "No items are on the prized list yet.");
  assert.equal(state.emptyEl.hidden, false);
  assert.equal(state.listEl.hidden, true);
});
