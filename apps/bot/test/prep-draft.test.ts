import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DISCORD_POST_MARKER_PREFIX, DiscordHttpError, hasPostMarker, PostOnceError, withHiddenMarker } from "@tiger/core/discord";
import { OUTPUT_TOKENS, PRIMARY_TEXT_MODEL } from "@tiger/core/text-model";
import { after, test, type TestContext } from "node:test";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { PROD_VARS } from "../prod-vars.ts";
import { generatePrepPlan } from "../src/prep-generation.ts";
import { isStructuredPlan, readStoredPlan, readPrepRoster, safePrepPlan } from "../src/prep-plan.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { PrepDraftStore } from "../src/stores/prep-draft-store.ts";
import { MemoryAuctionBucket } from "./auction-bucket.ts";
import { run } from "./run-effect.ts";

const CLOUDFLARE_STUB = "data:text/javascript,export class WorkflowEntrypoint{constructor(c,e){this.ctx=c;this.env=e;}}export const env={};";

const workflowHooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "cloudflare:workers") return { url: CLOUDFLARE_STUB, shortCircuit: true };

    return next(specifier, context);
  },
});

after(() => {
  workflowHooks.deregister();
});

const { runPrepDraftWorkflow } = await import("../src/prep-draft-workflow.ts");

const source = { title: "Boss guide", url: "https://example.com/boss", text: "Use an interrupt." };

const members = [
  { member_id: "tank", display_name: "stale-tank-alias", character_name: "Tank One", class: "warrior", spec: "protection", role: "tank" },
  { member_id: "healer", display_name: "stale-heal-alias", character_name: "Heal One", class: "priest", spec: "holy", role: "healer" },
  { member_id: "absent", display_name: "stale-absent-alias", character_name: "Absent One", class: "mage", spec: "frost", role: "ranged" },
];

function proposal(assignments: { readonly category: "tanks" | "interrupts" | "dispels" | "control" | "healing_cover"; readonly member_id: string; readonly backup_member_id: string | null }[]) {
  return { bosses: [{ boss: "Boss One", assignments, notes: ["Watch the first cast."], sources: [source.url, "https://unlisted.example"] }] };
}

test("prep draft keeps only active roster assignments and known sources", () => {
  const plan = safePrepPlan(proposal([
    { category: "tanks", member_id: "tank", backup_member_id: "absent" },
    { category: "interrupts", member_id: "absent", backup_member_id: null },
    { category: "healing_cover", member_id: "healer", backup_member_id: null },
    { category: "control", member_id: "outside", backup_member_id: null },
  ]), {
    bosses: ["Boss One"], roster: members,
    absences: [{ member_id: "absent", from_date: "2026-12-01", to_date: "2026-12-31" }], sources: [source],
  });

  assert.ok(plan);
  assert.match(plan.body, /Tank One/u);
  assert.match(plan.body, /Heal One/u);
  assert.doesNotMatch(plan.body, /Absent One|unlisted\.example|stale-/u);
  assert.doesNotMatch(plan.bossPlans["Boss One"] ?? "", /stale-/u);
  assert.equal(plan.removed.length, 3);
  assert.deepEqual([...plan.assignedMemberIds].sort(), ["healer", "tank"]);
  assert.match(plan.bossPlans["Boss One"] ?? "", /example\.com\/boss/u);
});

test("prep draft accepts a short roster and rejects invalid model output", () => {
  const input = { bosses: ["Boss One"], roster: members.slice(0, 1), absences: [], sources: [source] };
  const plan = safePrepPlan(proposal([{ category: "tanks", member_id: "tank", backup_member_id: null }]), input);

  assert.ok(plan);
  assert.match(plan.body, /Tank One/u);
  assert.equal(safePrepPlan("{bad json", input), null);
  assert.equal(safePrepPlan("{}", input), null);
});

test("prep draft drops repeated duties and members with no main character, and names members in notes", () => {
  const unknown = { member_id: "701000000000000001", display_name: "Alder", character_name: null, class: null, spec: null, role: null };
  const input = { bosses: ["Boss One"], roster: [...members.slice(0, 1), unknown], absences: [], sources: [source] };

  const plan = safePrepPlan({ bosses: [{ boss: "Boss One", assignments: [
    { category: "tanks", member_id: "tank", backup_member_id: null },
    { category: "tanks", member_id: "tank", backup_member_id: null },
    { category: "interrupts", member_id: unknown.member_id, backup_member_id: null },
  ], notes: [`Ask ${unknown.member_id} to add a main character.`], sources: [] }] }, input);

  assert.ok(plan);
  assert.equal(plan.body.match(/tanks: Tank One/gu)?.length, 1);
  assert.doesNotMatch(plan.body, /interrupts/u);
  assert.match(plan.body, /Ask no character linked \(Alder\) to add a main character\./u);
  assert.doesNotMatch(plan.body, /701000000000000001/u);
  assert.deepEqual(plan.assignedMemberIds, ["tank"]);
});

test("prep generation keeps its cost options and filters untrusted assignments", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    const result = await run(d1, generatePrepPlan({
      AI_GATEWAY_NAME: "default", AI_PREP_MODEL: PRIMARY_TEXT_MODEL,
      AI: { async run(model, input, options) {
        assert.equal(model, PRIMARY_TEXT_MODEL);
        assert.ok("messages" in input);
        assert.doesNotMatch(JSON.stringify(input.messages), /stale-tank-alias/u);
        assert.match(JSON.stringify(input.messages), /Tank One/u);
        assert.equal(input.reasoning_effort, "low");
        assert.equal(input.max_tokens, OUTPUT_TOKENS);
        assert.equal(options.gateway.metadata.feature, "prep-draft");
        assert.equal(options.gateway.collectLog, false);

        return { choices: [{ message: { content: JSON.stringify(proposal([
          { category: "tanks", member_id: "tank", backup_member_id: "absent" },
          { category: "interrupts", member_id: "outside", backup_member_id: null },
        ])) } }] };
      } },
    }, { id: "test-prep", raidId: 1, actorId: "lead", now: "2026-10-07T12:00:00Z" }, {
      raid: { id: 1, instance: "Test", title: "Test", starts_at: "2026-12-02T02:00:00Z", ends_at: "2026-12-02T04:00:00Z", status: "open" },
      bosses: ["Boss One"], roster: members, absences: [{ member_id: "absent", from_date: "2026-12-01", to_date: "2026-12-31" }], sources: [source],
    }));

    assert.deepEqual(result?.assignedMemberIds, ["tank"]);
    assert.equal(result?.removed.length, 2);
    assert.doesNotMatch(result?.body ?? "", /unlisted\.example/u);
  } finally { database.close(); }
});

function seedStaleAliases(database: ReturnType<typeof openMigratedDatabase>["database"]): void {
  database.prepare(`INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES
    ('one', 'stale-one', 'raider', '[]', '2026-09-01T00:00:00Z'),
    ('two', 'stale-two', 'raider', '[]', '2026-09-01T00:00:00Z'),
    ('three', 'stale-three', 'raider', '[]', '2026-09-01T00:00:00Z')`).run();
  database.prepare(`INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES
    (1, 'one', 'Alpha', 'Main', 'warrior', 'protection', 'tank', 1),
    (2, 'one', 'Alpha', 'Alt', 'mage', 'frost', 'ranged', 0),
    (3, 'two', 'Beta', 'Main', 'priest', 'holy', 'healer', 1),
    (4, 'two', 'Beta', 'Alt', 'druid', 'balance', 'ranged', 0)`).run();
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (1, '2026-12-13T02:00:00Z', '2026-12-13T04:00:00Z', 'Hyjal Summit', 20, 'planned', 'Hyjal')").run();
  database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'Boss One', 1, 'progress')").run();
  database.prepare(`INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES
    (1, 'one', 2, 'in', '2026-12-10T00:00:00Z'),
    (1, 'two', NULL, 'in', '2026-12-10T00:00:00Z'),
    (1, 'three', NULL, 'late', '2026-12-10T00:00:00Z')`).run();
}

test("prep plan names the signed-up character, the main when unassigned, and labels a member with no character", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedStaleAliases(database);
    const roster = await run(d1, readPrepRoster(1));
    const by = (id: string) => roster.find(member => member.member_id === id);

    assert.deepEqual([by("one")?.character_name, by("one")?.class, by("one")?.spec], ["Alpha Alt", "mage", "frost"]);
    assert.deepEqual([by("two")?.character_name, by("two")?.class], ["Beta Main", "priest"]);
    assert.deepEqual([by("three")?.character_name, by("three")?.class], [null, null]);

    const plan = safePrepPlan({ bosses: [{ boss: "Boss One", assignments: [
      { category: "control", member_id: "one", backup_member_id: "two" },
    ], notes: ["Ask three to link a character."], sources: [] }] }, { bosses: ["Boss One"], roster, absences: [], sources: [] });

    assert.ok(plan);
    assert.match(plan.body, /control: Alpha Alt \(backup: Beta Main\)/u);
    assert.match(plan.body, /Ask no character linked \(stale-three\) to link a character\./u);
    assert.doesNotMatch(plan.body, /stale-(one|two)/u);
    assert.doesNotMatch(plan.bossPlans["Boss One"] ?? "", /stale-(one|two)/u);
  } finally { database.close(); }
});

test("a confirmed proposal names the character it seats", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedStaleAliases(database);
    database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_by, confirmed_at) VALUES ('p1', 1, 'one', 'confirmed', '2026-12-20T00:00:00Z', '2026-12-11T00:00:00Z', 'one', '2026-12-11T01:00:00Z')").run();
    database.prepare(`INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES
      ('p1', 1, 'one', 1, 'tank', 'main', 1, 'in', '2026-12-10T00:00:00Z'),
      ('p1', 1, 'two', 4, 'tank', 'main', 2, 'in', '2026-12-10T00:00:00Z')`).run();
    const roster = await run(d1, readPrepRoster(1));

    assert.deepEqual(roster.map(member => [member.character_name, member.class, member.role]), [["Alpha Main", "warrior", "tank"], ["Beta Alt", "druid", "tank"]]);
  } finally { database.close(); }
});

function seedSocialMember(database: ReturnType<typeof openMigratedDatabase>["database"]): void {
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('social', 'social-member', 'member', '[]', '2026-09-01T00:00:00Z')").run();
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (9, 'social', 'Willow', 'Dale', 'priest', 'holy', 'healer', 1)").run();
  database.prepare("UPDATE raids SET is_optional = 1 WHERE id = 1").run();
}

test("the prep roster from signups keeps raid ranks only, even for an optional raid", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedStaleAliases(database);
    seedSocialMember(database);
    database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, 'social', 9, 'in', '2026-12-10T00:00:00Z')").run();

    assert.deepEqual((await run(d1, readPrepRoster(1))).map(member => member.member_id), ["one", "three", "two"]);
  } finally { database.close(); }
});

test("the prep roster from a confirmed proposal keeps raid ranks only, even for an optional raid", async () => {
  const { database, d1 } = openMigratedDatabase();

  try {
    seedStaleAliases(database);
    seedSocialMember(database);
    database.prepare("INSERT INTO raid_roster_proposals (id, raid_id, created_by, status, expires_at, created_at, confirmed_by, confirmed_at) VALUES ('p1', 1, 'one', 'confirmed', '2026-12-20T00:00:00Z', '2026-12-11T00:00:00Z', 'one', '2026-12-11T01:00:00Z')").run();
    database.prepare(`INSERT INTO raid_roster_proposal_members (proposal_id, raid_id, member_id, character_id, role, seat_kind, seat_order, expected_state, expected_updated_at) VALUES
      ('p1', 1, 'one', 1, 'tank', 'main', 1, 'in', '2026-12-10T00:00:00Z'),
      ('p1', 1, 'social', 9, 'healer', 'main', 2, 'in', '2026-12-10T00:00:00Z')`).run();

    assert.deepEqual((await run(d1, readPrepRoster(1))).map(member => member.member_id), ["one"]);
  } finally { database.close(); }
});

const WF_NOW = "2026-12-19T18:00:00.000Z";

const WF_GUILD = "200000000000000001";

const WF_APP = "100000000000000099";

const WF_CHANNEL = "300000000000000011";

const WF_LEAD = "400000000000000001";

const WF_RAIDER = "400000000000000002";

const WF_SECRET = "synthetic-prep-draft-wf-secret-32";

const decodePostedBody = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.optional(Schema.String) }));

function openWorkflowFixture(draftId: string, pages = 1) {
  const { database, d1 } = openMigratedDatabase();
  database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Lead', 'officer', '[\"raid_lead\"]', ?), (?, 'Raider', 'raider', '[]', ?)").run(WF_LEAD, WF_NOW, WF_RAIDER, WF_NOW);
  database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (1, ?, 'Alpha', 'Tank', 'warrior', 'protection', 'tank', 1)").run(WF_RAIDER);
  database.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status, title) VALUES (1, '2026-12-23T02:00:00.000Z', '2026-12-23T04:00:00.000Z', 'Hyjal Summit', 20, 'planned', 'Hyjal')").run();
  database.prepare("INSERT INTO raid_bosses (raid_id, boss, position, status) VALUES (1, 'Boss One', 1, 'progress')").run();
  database.prepare("INSERT INTO signups (raid_id, member_id, character_id, state, updated_at) VALUES (1, ?, 1, 'in', ?)").run(WF_RAIDER, WF_NOW);
  database.prepare("INSERT INTO prep_ai_drafts (id, raid_id, actor_id, status, created_at, updated_at) VALUES (?, 1, ?, 'pending', ?, ?)").run(draftId, WF_LEAD, WF_NOW, WF_NOW);

  const env = {
    ...PROD_VARS,
    AH_FILES: new MemoryAuctionBucket(),
    DB: d1,
    DISCORD_BOT_TOKEN: "tok",
    DISCORD_APPLICATION_ID: WF_APP,
    DISCORD_GUILD_ID: WF_GUILD,
    DISCORD_RAID_LEADERSHIP_CHANNEL_ID: WF_CHANNEL,
    FORM_SECRET: WF_SECRET,
    PUBLIC_SITE_ORIGIN: "https://example.test",
    ASSETS: { async fetch() { return Response.json(Array.from({ length: pages }, () => ({ title: "Guide", url: "/guide", text: "Interrupt first cast." }))); } },
    FILES: { async get() { return { async text() { return "Guild tactics"; } }; } },
    AI_PREP_MODEL: PRIMARY_TEXT_MODEL,
    AI: {
      async run() {
        return {
          choices: [{
            message: {
              content: JSON.stringify({
                bosses: [{ boss: "Boss One", assignments: [{ category: "tanks", member_id: WF_RAIDER, backup_member_id: null }], notes: [], sources: [] }],
              }),
            },
          }],
        };
      },
    },
  };

  const memo = new Map<string, unknown>();

  const step = {
    async do<A>(name: string, a: (() => Promise<A>) | Readonly<Record<string, Readonly<Record<string, string | number>> | string>>, b?: () => Promise<A>): Promise<A> {
      if (memo.has(name)) {
        // SAFETY: step caches the return value of each step name from its prior execution.
        return memo.get(name) as A;
      }

      const fn = b !== undefined ? b : Predicate.isFunction(a) ? a : (() => { throw new Error("Missing step callback"); });
      const value = await fn();
      memo.set(name, value);

      return value;
    },
    async sleep() {},
    async sleepUntil() {},
    async waitForEvent(): Promise<never> { throw new Error("unused"); },
  };

  const event = { payload: { id: draftId, raidId: 1, actorId: WF_LEAD, now: WF_NOW }, timestamp: new Date(WF_NOW), instanceId: `prep-${draftId}` };

  const invoke = (instanceId = event.instanceId) => {
    // SAFETY: step implements the step.do overloads used by runPrepDraftWorkflow.
    return runPrepDraftWorkflow(env, { ...event, instanceId }, step as Parameters<typeof runPrepDraftWorkflow>[2]);
  };

  const replace = () => { database.prepare("UPDATE prep_ai_drafts SET workflow_id = ? WHERE id = ?").run(`prep-${draftId}-1`, draftId); };

  const draft = () => ({ ...database.prepare("SELECT status, body, message_id FROM prep_ai_drafts WHERE id = ?").get(draftId) });

  return { database, env, invoke, memo, replace, draft };
}

test("guild documents survive a full site source list", async t => {
  const fixture = openWorkflowFixture("dr-sources", 65);
  fixture.database.exec("INSERT INTO kb_docs (id, title, source, audience, body_r2_key) VALUES ('d1', 'Boss', 'guild', 'public', 'boss.md')");
  t.mock.method(globalThis, "fetch", async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => Response.json(init?.method === "POST" ? { id: "500000000000000001", channel_id: WF_CHANNEL } : []));
  await fixture.invoke();
  const gathered = Schema.decodeUnknownSync(Schema.Struct({ sources: Schema.Array(Schema.Struct({ text: Schema.String })) }))(fixture.memo.get("gather prep sources"));
  const stored = readStoredPlan(String(fixture.database.prepare("SELECT boss_plans FROM prep_ai_drafts WHERE id = 'dr-sources'").get()?.["boss_plans"]));
  assert.ok(isStructuredPlan(stored));
  assert.deepEqual(stored.bosses[0]?.assignments, [{ category: "tanks", primary: { id: WF_RAIDER, name: "Alpha Tank" }, backup: null }]);
  assert.equal(gathered.sources.length, 65);
  assert.equal(gathered.sources[0]?.text, "Guild tactics");
  fixture.database.close();
});

function mockDraftMessages(t: TestContext, post: (init?: RequestInit) => Response, list = (_url: URL) => Response.json([])) {
  return t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.pathname.endsWith(`/channels/${WF_CHANNEL}/messages`)) {
      if (method === "GET") return list(url);

      if (method === "POST") return post(init);
    }

    return Response.json({});
  });
}

test("prep draft workflow posts once with the job marker, recovers a lost reply past 25 messages, and uses the receipt on retry", async t => {
  const fixture = openWorkflowFixture("dr-lost");

  t.after(() => fixture.database.close());

  const messages: { readonly id: string; readonly channel_id: string; readonly author: { readonly id: string }; readonly content: string }[] = [];
  let postCount = 0;
  let loseNextReply = true;

  const discord = mockDraftMessages(t, init => {
    postCount += 1;
    const body = decodePostedBody(JSON.parse(String(init?.body ?? "{}")));
    const id = String(950_000_000_000_000_000n + BigInt(postCount));
    messages.push({ id, channel_id: WF_CHANNEL, author: { id: WF_APP }, content: body.content ?? "" });

    if (loseNextReply) {
      loseNextReply = false;

      return Response.json({ message: "Gateway Timeout" }, { status: 503 });
    }

    return Response.json({ id, channel_id: WF_CHANNEL });
  }, url => {
    const afterId = url.searchParams.get("after");
    const limit = Number(url.searchParams.get("limit") ?? "25");
    const filtered = afterId === null ? messages : messages.filter(item => BigInt(item.id) > BigInt(afterId));

    return Response.json((afterId === null ? filtered.slice(-limit) : filtered.slice(0, limit)).reverse());
  });

  await assert.rejects(() => fixture.invoke(), error => error instanceof DiscordHttpError && error.status === 503);
  assert.equal(postCount, 1);
  assert.equal(hasPostMarker({ id: messages[0]?.id ?? "", content: messages[0]?.content ?? "" }, `${DISCORD_POST_MARKER_PREFIX}prep-draft-card:dr-lost`), true);
  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'prep-draft-card:dr-lost'").get()?.["n"], 1);

  messages.push({ id: "950000000000009000", channel_id: WF_CHANNEL, author: { id: WF_LEAD }, content: withHiddenMarker({ content: "spoof" }, `${DISCORD_POST_MARKER_PREFIX}prep-draft-card:dr-lost`).content ?? "" });

  for (let index = 0; index < 30; index += 1) {
    messages.push({ id: String(950_000_000_000_009_001n + BigInt(index)), channel_id: WF_CHANNEL, author: { id: WF_LEAD }, content: `later ${index}` });
  }

  const recovered = await fixture.invoke();
  const firstPost = discord.mock.calls.find(call => call.arguments[1]?.method === "POST");
  assert.match(String(firstPost?.arguments[1]?.body), /"custom_id":"tiger-team:command:prep:pub:dr-lost_1:/u, "the card button names the revision that it shows");

  assert.equal(recovered.status, "ready");
  assert.equal(postCount, 1, "forward recovery sends no second POST");
  assert.equal(fixture.database.prepare("SELECT message_id FROM prep_ai_drafts WHERE id = 'dr-lost'").get()?.["message_id"], "950000000000000001");
  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'prep-draft-card:dr-lost'").get()?.["n"], 0);
  assert.equal(fixture.database.prepare("SELECT result_ref FROM post_once_receipts WHERE job_key = 'prep-draft-card:dr-lost'").get()?.["result_ref"], `${WF_CHANNEL}:950000000000000001`);

  const callsBeforeReceiptReplay = discord.mock.callCount();
  const replay = openWorkflowFixture("dr-receipt");

  t.after(() => { replay.database.close(); });
  replay.database.prepare("INSERT INTO post_once_receipts (job_key, result_ref, updated_at) VALUES ('prep-draft-card:dr-receipt', ?, ?)").run(`${WF_CHANNEL}:950000000000000077`, WF_NOW);
  const replayed = await replay.invoke();

  assert.equal(replayed.status, "ready");
  const replayCalls = discord.mock.calls.slice(callsBeforeReceiptReplay).map(call => call.arguments[1]?.method);
  assert.deepEqual(replayCalls, ["PATCH"], "a saved receipt sends no second POST and rewrites the card");
  assert.equal(replay.database.prepare("SELECT message_id FROM prep_ai_drafts WHERE id = 'dr-receipt'").get()?.["message_id"], "950000000000000077");
});

test("prep draft workflow refusal clears the attempt row and unconfirmed 503 never double-posts", async t => {
  const refusedFixture = openWorkflowFixture("dr-refuse");
  const unconfirmedFixture = openWorkflowFixture("dr-unconf");

  t.after(() => {
    refusedFixture.database.close();
    unconfirmedFixture.database.close();
  });

  let mode: "403" | "ok" | "503_no_write" = "403";
  let postAttempts = 0;

  mockDraftMessages(t, () => {
    postAttempts += 1;

    if (mode === "403") return Response.json({ message: "Missing Permissions", code: 50013 }, { status: 403 });

    if (mode === "503_no_write") return Response.json({ message: "Service Unavailable" }, { status: 503 });

    return Response.json({ id: "960000000000000001", channel_id: WF_CHANNEL });
  });

  await assert.rejects(() => refusedFixture.invoke(), error => error instanceof DiscordHttpError && error.status === 403);
  assert.equal(refusedFixture.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'prep-draft-card:dr-refuse'").get()?.["n"], 0, "403 refusal clears attempt row");

  mode = "ok";
  const recoveredRefusal = await refusedFixture.invoke();

  assert.equal(recoveredRefusal.status, "ready");
  assert.equal(postAttempts, 2);

  mode = "503_no_write";
  postAttempts = 0;
  await assert.rejects(() => unconfirmedFixture.invoke(), error => error instanceof DiscordHttpError && error.status === 503);
  assert.equal(postAttempts, 1);
  assert.equal(unconfirmedFixture.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'prep-draft-card:dr-unconf'").get()?.["n"], 1);

  mode = "ok";
  await assert.rejects(() => unconfirmedFixture.invoke(), error => error instanceof PostOnceError && error.reason === "unconfirmed");
  assert.equal(postAttempts, 1, "unconfirmed attempt never sends a second POST");
});

test("a legacy preparation_draft_start attempt row does not block posting the prep draft card", async t => {
  const fixture = openWorkflowFixture("dr-legacy");

  t.after(() => fixture.database.close());

  fixture.database.prepare("INSERT INTO post_once_attempts (job_key, channel_id, origin, updated_at) VALUES ('prep-draft:dr-legacy', '*', 'legacy', ?)").run(WF_NOW);

  let postCount = 0;

  mockDraftMessages(t, () => {
    postCount += 1;

    return Response.json({ id: "970000000000000001", channel_id: WF_CHANNEL });
  });

  const result = await fixture.invoke();

  assert.equal(result.status, "ready");
  assert.equal(postCount, 1);
  assert.equal(fixture.database.prepare("SELECT message_id FROM prep_ai_drafts WHERE id = 'dr-legacy'").get()?.["message_id"], "970000000000000001");
  assert.equal(fixture.database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = 'prep-draft:dr-legacy' AND channel_id = '*' AND origin = 'legacy'").get()?.["n"], 1);
});

const PENDING = { status: "pending", body: null, message_id: null };

test("a replaced workflow run posts no card and saves no plan", async t => {
  const fixture = openWorkflowFixture("dr-old");

  t.after(() => fixture.database.close());
  let posts = 0;

  mockDraftMessages(t, () => {
    posts += 1;

    return Response.json({ id: "980000000000000001", channel_id: WF_CHANNEL });
  });
  fixture.replace();
  await fixture.invoke();

  assert.equal(posts, 0);
  assert.deepEqual(fixture.draft(), PENDING);
});

test("a run that is replaced while it posts saves neither its plan nor its failure", async t => {
  const planned = openWorkflowFixture("dr-planned");
  const failed = openWorkflowFixture("dr-failed");

  t.after(() => {
    planned.database.close();
    failed.database.close();
  });
  failed.env.AI.run = async () => ({ choices: [{ message: { content: "not a plan" } }] });
  let current = planned;

  mockDraftMessages(t, () => {
    current.replace();

    return Response.json({ id: "980000000000000002", channel_id: WF_CHANNEL });
  });
  await planned.invoke();
  assert.deepEqual(planned.draft(), PENDING);
  current = failed;
  assert.equal((await failed.invoke()).status, "failed");
  assert.deepEqual(failed.draft(), PENDING);
});

const decodeCard = Schema.decodeUnknownSync(Schema.Struct({
  content: Schema.String,
  embeds: Schema.Array(Schema.Struct({ description: Schema.String })),
  components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ label: Schema.String })) })),
}));

function mockDraftCard(t: TestContext, onPost: () => void, patchStatus: () => number = () => 200) {
  const cards: ReturnType<typeof decodeCard>[] = [];
  const counts = { posts: 0, patches: 0 };
  const messageId = "980000000000000003";

  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const { pathname } = new URL(String(input instanceof Request ? input.url : input));

    if (init?.method === "POST" && pathname.endsWith(`/channels/${WF_CHANNEL}/messages`)) {
      counts.posts += 1;
      cards.push(decodeCard(JSON.parse(String(init.body))));
      onPost();

      return Response.json({ id: messageId, channel_id: WF_CHANNEL });
    }

    if (init?.method === "PATCH" && pathname.endsWith(`/channels/${WF_CHANNEL}/messages/${messageId}`)) {
      const status = patchStatus();

      if (status !== 200) return Response.json({ message: "Internal Server Error" }, { status });
      counts.patches += 1;
      cards.push(decodeCard(JSON.parse(String(init.body))));

      return Response.json({ id: messageId, channel_id: WF_CHANNEL });
    }

    return Response.json([]);
  });

  const shown = () => {
    const card = cards.at(-1);
    assert.ok(card);

    return { content: card.content, description: card.embeds[0]?.description ?? "", buttons: card.components.flatMap(row => row.components.map(button => button.label)) };
  };

  return { counts, messageId, shown };
}

const UNUSABLE_PLAN = { choices: [{ message: { content: "not a plan" } }] };

test("a replacement run that saves a plan rewrites the failure card of the replaced run", async t => {
  const fixture = openWorkflowFixture("dr-card-plan");

  t.after(() => fixture.database.close());
  const good = fixture.env.AI.run;
  fixture.env.AI.run = async () => UNUSABLE_PLAN;
  const card = mockDraftCard(t, fixture.replace);

  await fixture.invoke();
  assert.match(card.shown().content, /couldn't make a prep draft/u);
  assert.deepEqual(fixture.draft(), PENDING);

  fixture.env.AI.run = good;
  fixture.memo.clear();
  await fixture.invoke("prep-dr-card-plan-1");

  assert.equal(card.counts.posts, 1);
  assert.equal(fixture.draft()["message_id"], card.messageId);
  assert.match(card.shown().content, /^Draft by assistant\nHyjal · /u);
  assert.match(card.shown().description, /tanks: Alpha Tank/u);
  assert.deepEqual(card.shown().buttons, ["Approve", "Edit", "Discard"]);
});

test("a replacement run that fails removes the plan and buttons of the replaced run", async t => {
  const fixture = openWorkflowFixture("dr-card-fail");

  t.after(() => fixture.database.close());
  const card = mockDraftCard(t, fixture.replace);

  await fixture.invoke();
  assert.equal(card.shown().buttons.length, 3);

  fixture.env.AI.run = async () => UNUSABLE_PLAN;
  fixture.memo.clear();
  await fixture.invoke("prep-dr-card-fail-1");

  assert.equal(fixture.draft()["status"], "failed");
  assert.match(card.shown().content, /couldn't make a prep draft/u);
  assert.equal(card.shown().description, "Draft status");
  assert.deepEqual(card.shown().buttons, []);
});

test("a failed card edit is retried, and never replaces the card of a newer revision", async t => {
  const retried = openWorkflowFixture("dr-card-retry");
  const edited = openWorkflowFixture("dr-card-edited");

  t.after(() => {
    retried.database.close();
    edited.database.close();
  });
  let status = 500;
  const card = mockDraftCard(t, () => {}, () => status);

  await assert.rejects(() => retried.invoke());
  await assert.rejects(() => edited.invoke());
  assert.equal(retried.draft()["status"], "ready");
  status = 200;
  await retried.invoke();
  assert.equal(card.counts.patches, 1);

  edited.database.exec("UPDATE prep_ai_drafts SET revision = 2 WHERE id = 'dr-card-edited'");
  await edited.invoke();
  assert.equal(card.counts.patches, 1);
});

test("a late start job does not take the run ID back from the replacement run", async t => {
  const fixture = openWorkflowFixture("dr-restart");

  t.after(() => fixture.database.close());

  await run(fixture.env.DB, Effect.flatMap(PrepDraftStore, store => Effect.gen(function* () {
    assert.equal(yield* store.claimStalledRestart({ id: "dr-restart", workflowId: "prep-dr-restart-1", expectedUpdatedAt: WF_NOW, now: WF_NOW }), true);
    yield* store.recordWorkflowId("dr-restart", "prep-dr-restart");
  })));
  assert.equal(fixture.database.prepare("SELECT workflow_id FROM prep_ai_drafts WHERE id = 'dr-restart'").get()?.["workflow_id"], "prep-dr-restart-1");
});
