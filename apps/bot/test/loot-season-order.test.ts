import assert from "node:assert/strict";
import { test } from "node:test";
import { openingOrder, startSeason } from "../src/domain/quartermaster.ts";
import { run } from "./run-effect.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { MEMBER_EXPLAINER, seasonReply, seasonShowReply } from "../src/loot-items-ops.ts";

const NOW = "2026-12-07T12:00:00.000Z";

async function startedGuild(raiders: number, nameLength: number) {
  const { database, d1 } = openMigratedDatabase();

  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('gm', 'Guild Master', 'gm', '[]', ?)").run(NOW);

  for (let index = 0; index < raiders; index++) {
    database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, ?, 'raider', '[]', ?)").run(`r${index}`, `R${index}`.padEnd(nameLength, "x"), NOW);
  }

  const quartermaster = {
    openingOrder: (...args: Parameters<typeof openingOrder>) => run(d1, openingOrder(...args)),
    startSeason: (...args: Parameters<typeof startSeason>) => run(d1, startSeason(...args)),
  };

  const seed = "0123456789abcdef0123456789abcdef";
  const started = await quartermaster.startSeason({ member_id: "gm" }, { name: "Season 1", seed, now: NOW });

  return { database, quartermaster, started, seed };
}

test("the season start lists every member of the three lists in separate fields, one name per line, and the member explainer", async () => {
  const { database, quartermaster, started, seed } = await startedGuild(8, 8);

  try {
    const opening = await quartermaster.openingOrder("Season 1");
    const reply = seasonReply(started, "Season 1", seed, opening);

    assert.equal(reply.ok, true);
    assert.ok(opening !== null && reply.embed !== undefined);
    assert.ok(reply.text.length <= 1_950, `the reply is ${reply.text.length} characters`);
    assert.ok(reply.text.includes(`seed \`${seed}\``), "the seed stays in the reply");
    assert.ok(reply.text.includes(MEMBER_EXPLAINER), "the explainer is in the reply");
    assert.deepEqual(reply.embed.fields.map(field => field.name), ["Ordinary", "Prized", "Offspec"]);

    for (const [index, ledger] of (["ordinary", "prized", "offspec"] as const).entries()) {
      const names: readonly string[] = opening.ledgers[ledger];

      assert.equal(reply.embed.fields[index]?.inline, false);
      assert.equal(names.length, 9, "the GM and eight raiders");
      assert.equal(reply.embed.fields[index]?.value, names.map((name, turn) => `${turn + 1}. ${name}`).join("\n"), `${ledger} lists every member, one per line`);
    }

    assert.match(MEMBER_EXPLAINER, /Late joiners start at the back with zero credit/u);
    assert.match(MEMBER_EXPLAINER, /Higher credit wins\. Turn breaks a tie\./u);
    assert.match(MEMBER_EXPLAINER, /contested win sends the winner to the back/u);
    assert.match(MEMBER_EXPLAINER, /Credit and turn stay as they are/u);
    assert.match(MEMBER_EXPLAINER, /Legendary lists use each season's opening prized main-spec order, fixed for the season/u);
    assert.match(MEMBER_EXPLAINER, /Existing ownership and chain progress stay intact/u);
    assert.match(MEMBER_EXPLAINER, /record comes with you/u);
    assert.match(reply.embed.description, /opening Prized order also sets Legendary priority for this season/u);
  } finally {
    database.close();
  }
});

test("a big guild stays inside the Discord limits: each list is cut at a whole line, and the reprint gives one name per line", async () => {
  const { database, quartermaster, started, seed } = await startedGuild(120, 14);

  try {
    const opening = await quartermaster.openingOrder("Season 1");
    const reply = seasonReply(started, "Season 1", seed, opening);

    assert.ok(opening !== null && reply.embed !== undefined);
    assert.ok(reply.text.length <= 1_950, `the reply is ${reply.text.length} characters`);
    const embedLength = reply.embed.title.length + reply.embed.description.length + reply.embed.fields.reduce((sum, field) => sum + field.name.length + field.value.length, 0);

    assert.ok(embedLength <= 6_000, `the embed is ${embedLength} characters`);

    for (const field of reply.embed.fields) {
      assert.ok(field.value.length <= 1_024, `${field.name} is ${field.value.length} characters`);
      assert.match(field.value, /\n\+\d+ more$/u, "a cut list says how many names are left");
    }

    const prized = seasonShowReply("prized", opening);

    assert.ok(prized.length <= 1_950);
    assert.ok(prized.startsWith("**Season 1 · Prized opening order**\nFirst turn first · 121 members\n\n1. "));
    assert.ok(prized.includes(`\n1. ${opening.ledgers.prized[0]}\n2. ${opening.ledgers.prized[1]}\n`), "one turn per line, the first turn first");
    assert.match(prized, /\n\+\d+ more$/u, "a cut list says how many names are left");
    assert.equal(seasonShowReply("explainer", opening), MEMBER_EXPLAINER);
  } finally {
    database.close();
  }
});

test("styled letters in a name print as plain letters", () => {
  const opening = { season: "Season 1", ledgers: { prized: ["𝔞𝔩𝔡𝔢𝔯 𝔰𝔱𝔬𝔫𝔢", "Bramwell Möss"], ordinary: [], offspec: [] } };

  assert.ok(seasonShowReply("prized", opening).endsWith("\n1. alder stone\n2. Bramwell Möss"));
});

test("the reprint gives the order that the season opened with, after later wins and for a season that kept no order", async () => {
  const { database, quartermaster } = await startedGuild(5, 6);

  try {
    const before = seasonShowReply("ordinary", await quartermaster.openingOrder());

    database.prepare("UPDATE qm_accounts SET turn = turn + 10 WHERE ledger = 'ordinary' AND turn = 1").run();
    assert.equal(seasonShowReply("ordinary", await quartermaster.openingOrder()), before);
    assert.ok(before.startsWith("**Season 1 · Ordinary opening order**\nFirst turn first · 6 members\n\n1. "));

    database.prepare("UPDATE qm_seasons SET opening_order = NULL").run();
    assert.equal(seasonShowReply("ordinary", await quartermaster.openingOrder()), "No opening order is saved for the open season. Nothing to show.");
  } finally {
    database.close();
  }
});

test("only the GM draws the first season, and a refused start prints no order", async () => {
  const { database, quartermaster } = await startedGuild(2, 6);

  try {
    const refused = await quartermaster.startSeason({ member_id: "r0" }, { name: "Season 2", seed: "ff", now: NOW });

    assert.equal(refused.outcome, "not_authorized");
    assert.equal(seasonReply(refused, "Season 2", "ff", null).ok, false);
    assert.ok(!seasonReply(refused, "Season 2", "ff", null).text.includes("Opening order"));
  } finally {
    database.close();
  }
});

test("opening a later season states that Legendary lists follow the new opening prized main-spec order and keep ownership", () => {
  const next = seasonReply({
    outcome: "ok",
    value: {
      season: { id: 2, name: "Season 2", seed: "unused", started_at: NOW, ledger_revision: 0 },
      orders: new Map([["prized", ["r0"]], ["ordinary", ["r0"]], ["offspec", ["r0"]]]),
      from: "Season 1",
    },
  }, "Season 2", "unused", null);

  assert.equal(next.ok, true);
  assert.match(next.text, /No new draw\. Each ledger starts in the closing order of Season 1\./u);
  assert.match(next.text, /Legendary lists follow this season's opening prized main-spec order \(fixed for the season\)\. Existing ownership and chain progress stay intact\./u);
});

