import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { PROD_VARS } from "../prod-vars.ts";
import { digest } from "../src/alert-webhook.ts";
import { replyToReport } from "../scripts/reply-to-report.ts";

const channel = PROD_VARS.DISCORD_ADDON_REPORT_CHANNEL_ID;

const self = PROD_VARS.DISCORD_APPLICATION_ID;

const member = "200000000000000001";

const firstSeen = "2026-12-24T10:00:00Z";

const idAt = (minutes: number, step = 0) => String((BigInt(Date.parse(firstSeen) + minutes * 60_000 - 1_420_070_400_000) << 22n) + BigInt(step));

const reportId = idAt(-1);

interface Message {
  readonly id: string;
  readonly channel_id: string;
  readonly content: string | null;
  readonly author: { readonly id: string; readonly bot?: boolean | null };
  readonly message_reference?: { readonly type?: number; readonly message_id: string | null } | null;
}

const report: Message = { id: reportId, channel_id: channel, content: "synthetic report", author: { id: member } };

const botReply = (id: string, content: string, to = reportId): Message => ({ id, channel_id: channel, content, author: { id: self, bot: true }, message_reference: { message_id: to } });

async function issue(change: Readonly<Record<string, string>> = {}) {
  const tags = { incident_source: "tiger-team-addon-report", environment: "production", report_key: await digest(reportId), ...change };

  return { firstSeen, event: { tags: [...Object.entries(tags).map(([key, value]) => ({ key, value })), { key: "other", value: null }] } };
}

function discord(messages: readonly Message[]) {
  const posts: unknown[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);

    if (url.pathname.endsWith("/users/@me")) return Response.json({ id: self });
    assert.equal(url.pathname, `/api/v10/channels/${channel}/messages`);

    if (init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)));

      return Response.json(botReply("400000000000000009", "sent"));
    }

    const before = url.searchParams.get("before");
    const after = url.searchParams.get("after");
    const limit = Number(url.searchParams.get("limit"));
    const sorted = messages.toSorted((left, right) => (BigInt(left.id) < BigInt(right.id) ? -1 : 1));

    const page = before === null
      ? sorted.filter(message => BigInt(message.id) > BigInt(after ?? 0)).slice(0, limit)
      : sorted.filter(message => BigInt(message.id) < BigInt(before)).slice(-limit);

    return Response.json(page.reverse());
  };

  return { posts, transport };
}

test("the bot replies to the exact report and pings only its author", async () => {
  const { posts, transport } = discord([{ ...report, id: idAt(-2) }, report, { ...report, id: idAt(5) }]);
  const url = await replyToReport({ issue: await issue(), kind: "fixed", body: "Fixed. @everyone update.\n" }, transport);
  assert.equal(url, `https://discord.com/channels/${PROD_VARS.DISCORD_GUILD_ID}/${channel}/400000000000000009`);
  assert.deepEqual(posts, [{
    content: "Fixed. @everyone update.\n-# Fix is live",
    message_reference: { message_id: reportId, fail_if_not_exists: true },
    allowed_mentions: { parse: [], replied_user: true },
    flags: 4,
    nonce: `f-${reportId}`,
    enforce_nonce: true,
  }]);
});

test("each kind goes out once, and chat replies or other reports do not count", async () => {
  const chatter = Array.from({ length: 120 }, (_, index) => ({ ...report, id: idAt(1, index) }));

  const old = [report, ...chatter, botReply(idAt(2), "Which stone?\n-# Question about this report"), botReply(idAt(3), "chat reply"), botReply(idAt(4), "Done.\n-# Fix is live", idAt(1)),
    { ...botReply(idAt(5), "Done.\n-# Fix is live"), message_reference: { type: 1, message_id: reportId } }];

  const { posts, transport } = discord(old);
  await assert.rejects(replyToReport({ issue: await issue(), kind: "question", body: "Which stone?" }, transport), /already sent/u);
  assert.equal(posts.length, 0);
  await replyToReport({ issue: await issue(), kind: "fixed", body: "Done." }, transport);
  assert.equal(posts.length, 1);
});

test("a wrong issue, kind, text or missing report sends nothing", async () => {
  const { posts, transport } = discord([report]);
  const good = { issue: await issue(), kind: "fixed", body: "Done." };

  for (const input of [
    { ...good, kind: "other" }, { ...good, body: " " }, { ...good, body: "x".repeat(2_000) },
    { ...good, issue: await issue({ incident_source: "tiger-team-quartermaster" }) },
    { ...good, issue: await issue({ environment: "test" }) },
    { ...good, issue: await issue({ report_key: await digest(idAt(-3)) }) },
  ]) await assert.rejects(replyToReport(input, transport));
  assert.equal(posts.length, 0);
});

test("a bot post is never the report", async () => {
  const { posts, transport } = discord([{ ...report, author: { id: member, bot: true } }]);
  await assert.rejects(replyToReport({ issue: await issue(), kind: "fixed", body: "Done." }, transport), /not in the channel/u);
  assert.equal(posts.length, 0);
});

test("a report that Sentry received a day late is found behind later messages", async () => {
  const late = { ...report, id: idAt(-24 * 60) };
  const chatter = Array.from({ length: 250 }, (_, index) => ({ ...report, id: idAt(-60, index) }));
  const { posts, transport } = discord([late, ...chatter]);
  await replyToReport({ issue: await issue({ report_key: await digest(late.id) }), kind: "update", body: "Known." }, transport);
  assert.equal(posts.length, 1);
});

test("empty Discord fields in other messages do not block a reply", async () => {
  const system: Message = { id: idAt(-2), channel_id: channel, content: null, author: { id: member, bot: null }, message_reference: null };
  const { posts, transport } = discord([system, report, { ...system, id: idAt(1), message_reference: { message_id: null } }]);
  await replyToReport({ issue: await issue(), kind: "fixed", body: "Done." }, transport);
  assert.equal(posts.length, 1);
});

test("the CLI never prints its input", () => {
  for (const input of ["PRIVATE_SENTINEL", '{"extra":{"report":"PRIVATE_SENTINEL"}', '{"firstSeen":"PRIVATE_SENTINEL","event":1}']) {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/reply-to-report.ts", import.meta.url)), "fixed", "/dev/null"], { input, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_SENTINEL/u);
  }
});
