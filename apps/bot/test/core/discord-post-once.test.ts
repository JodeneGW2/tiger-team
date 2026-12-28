import assert from "node:assert/strict";
import { effectTransport, type FakeMessageTransport } from "../fake-message-transport.ts";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  commitPostOnceResult,
  DISCORD_POST_MARKER_PREFIX,
  isPostOnceMessage,
  postOnce,
  PostOnceError,
  postOnceMarker,
  recoverPostOnce,
  withHiddenMarker,
  type PostOnceLedger,
  type PostOnceScanProgress,
} from "../../../../packages/core/src/discord/post-once.ts";
import {
  POST_ONCE_MAX_RECOVERY_PAGES,
  POST_ONCE_PAGE_SIZE,
  POST_ONCE_RECOVERY_LIMIT,
  type PostOnceAttempt,
} from "@tiger/core/lifecycle/post-once";
import { DiscordHttpError } from "../../../../packages/core/src/discord/client.ts";
import type { DiscordMessage, DiscordMessagePayload } from "@tiger/core/discord-message";
import * as Effect from "effect/Effect";
import { D1Failed } from "../../src/stores/d1.ts";
import { jobLedger } from "../../src/discord-rest.ts";
import { run, runPure } from "../run-effect.ts";
import { type Actor, JobsStore } from "../../src/stores/jobs-store.ts";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";

const BOT_ID = "100000000000000001";

const OTHER_USER_ID = "200000000000000002";

class MemoryLedger implements PostOnceLedger {
  result: string | null = null;
  attempts = new Map<string, PostOnceAttempt>();
  failNextWrite = false;
  failNextBegin = false;

  private key(jobKey: string, channelId: string): string {
    return `${jobKey}\u0000${channelId}`;
  }

  readResultRef(): Effect.Effect<string | null, Error> {
    return Effect.sync(() => this.result);
  }

  setResultRef(_jobId: string, resultRef: string): Effect.Effect<void, Error> {
    return Effect.suspend(() => {
      if (this.failNextWrite) {
        this.failNextWrite = false;

        return Effect.fail(new Error("simulated ledger interruption"));
      }

      this.result = resultRef;

      return Effect.void;
    });
  }

  readAttempt(jobKey: string, channelId: string): Effect.Effect<PostOnceAttempt | null, Error> {
    return Effect.sync(() => this.attempts.get(this.key(jobKey, channelId)) ?? null);
  }

  beginAttempt(jobKey: string, channelId: string, headBeforePost: string | null): Effect.Effect<void, Error> {
    return Effect.suspend(() => {
      if (this.failNextBegin) {
        this.failNextBegin = false;

        return Effect.fail(new Error("simulated begin failure"));
      }

      const attemptKey = this.key(jobKey, channelId);

      if (this.attempts.has(attemptKey)) return Effect.fail(new PostOnceError("unconfirmed", "attempt already recorded"));

      this.attempts.set(attemptKey, { headBeforePost, scanAfter: null, scanMatchId: null });

      return Effect.void;
    });
  }

  updateAttempt(jobKey: string, channelId: string, progress: PostOnceScanProgress): Effect.Effect<void, Error> {
    return Effect.suspend(() => {
      const attemptKey = this.key(jobKey, channelId);
      const current = this.attempts.get(attemptKey);

      if (current === undefined) return Effect.fail(new PostOnceError("unconfirmed", "attempt missing"));

      this.attempts.set(attemptKey, {
        headBeforePost: current.headBeforePost,
        scanAfter: progress.scanAfter,
        scanMatchId: progress.scanMatchId,
      });

      return Effect.void;
    });
  }

  clearAttempt(jobKey: string, channelId: string): Effect.Effect<void, Error> {
    return Effect.sync(() => { this.attempts.delete(this.key(jobKey, channelId)); });
  }
}

class MemoryChannel {
  readonly messages: DiscordMessage[] = [];
  readonly reads: { readonly limit: number; readonly after: string | undefined }[] = [];
  creates = 0;
  private sequence = 700_000_000_000_000_000n;

  nextId(): string {
    this.sequence += 1n;

    return String(this.sequence);
  }

  pushNoise(count: number, authorId = OTHER_USER_ID): void {
    for (let index = 0; index < count; index += 1) {
      this.messages.push({ id: this.nextId(), channel_id: "channel-1", author: { id: authorId }, content: `noise-${index}` });
    }
  }

  transport(readable = true): FakeMessageTransport {
    return {
      listMessages: async (_channelId, limit, options) => {
        this.reads.push({ limit, after: options?.after });

        if (options?.after !== undefined) {
          const floor = BigInt(options.after);

          return this.messages.filter(message => BigInt(message.id) > floor).slice(0, limit).reverse();
        }

        return [...this.messages].reverse().slice(0, limit);
      },
      createMessage: async (_channelId, payload) => {
        this.creates += 1;
        const message: DiscordMessage = { id: this.nextId(), channel_id: "channel-1", author: { id: BOT_ID }, content: payload.content, embeds: payload.embeds };
        this.messages.push(message);

        return message;
      },
      verifyHistoryReadable: async () => readable,
    };
  }
}

function postInput(message: DiscordMessagePayload = { embeds: [{ title: "Raid" }] }) {
  return {
    jobId: "job-1",
    jobKey: "raid-card:2026-12-13:19:45",
    channelId: "channel-1",
    message,
  } as const;
}

test("recovers an accepted post after ledger interruption without posting twice", async () => {
  const ledger = new MemoryLedger();
  ledger.failNextWrite = true;
  let created = 0;
  let listLimit = 0;
  let posted: DiscordMessage | undefined;

  const transport: FakeMessageTransport = {
    async listMessages(_channelId, limit) {
      listLimit = limit;

      return posted === undefined ? [] : [posted];
    },
    async createMessage(_channelId, payload) {
      created += 1;
      assert.ok(payload.embeds);

      const message: DiscordMessage = { id: "message-1", author: { id: BOT_ID }, content: payload.content, embeds: payload.embeds };
      posted = message;

      return message;
    },
    verifyHistoryReadable: async () => true,
  };

  await assert.rejects(
    runPure(postOnce(postInput(), { ledger, transport: effectTransport(transport), botUserId: BOT_ID })),
    /simulated ledger interruption/u,
  );
  assert.equal(created, 1);
  assert.equal(listLimit, POST_ONCE_RECOVERY_LIMIT);
  assert.equal(posted?.embeds?.[0]?.footer, undefined, "no visible marker in an embed footer");
  assert.ok(!(posted?.content ?? "").includes(DISCORD_POST_MARKER_PREFIX), "no visible marker in the content");
  assert.match(posted?.content ?? "", /^ \u2060[\u200B\u200C]{64}$/u, "only invisible characters were added");

  const recovered = await runPure(postOnce(postInput(), { ledger, transport: effectTransport(transport), botUserId: BOT_ID }));
  assert.equal(recovered, "channel-1:message-1");
  assert.equal(created, 1);
  assert.equal(ledger.result, "channel-1:message-1");
  assert.equal(ledger.attempts.size, 0, "cleared attempt after receipt saved");
});

for (const noise of [24, 25, 26, 99, 100, 125]) {
  test(`recovers an accepted post buried under ${noise} newer messages across pages without resending`, async () => {
    const channel = new MemoryChannel();
    channel.pushNoise(5);
    const ledger = new MemoryLedger();
    ledger.failNextWrite = true;
    const input = postInput({ content: `update-${noise}` });
    const transport = channel.transport();

    await assert.rejects(runPure(postOnce(input, { ledger, transport: effectTransport(transport), botUserId: BOT_ID })), /simulated ledger interruption/u);
    const firstMessage = channel.messages.at(-1);
    assert.ok(firstMessage);
    assert.equal(channel.creates, 1);

    channel.pushNoise(noise);

    const recovered = await runPure(postOnce(input, { ledger, transport: effectTransport(transport), botUserId: BOT_ID }));
    assert.equal(recovered, `channel-1:${firstMessage.id}`);
    assert.equal(channel.creates, 1);
    assert.equal(ledger.result, `channel-1:${firstMessage.id}`);
    assert.equal(ledger.attempts.size, 0);
  });
}

test("normal first send on a long channel reads only the newest page and posts once", async () => {
  const channel = new MemoryChannel();
  channel.pushNoise(500);
  const ledger = new MemoryLedger();
  const input = postInput({ content: "fresh announcement" });

  const ref = await runPure(postOnce(input, { ledger, transport: effectTransport(channel.transport()), botUserId: BOT_ID }));
  assert.equal(channel.creates, 1);
  assert.equal(channel.reads.length, 1);
  assert.deepEqual(channel.reads[0], { limit: POST_ONCE_RECOVERY_LIMIT, after: undefined });
  assert.equal(ledger.result, ref);
  assert.equal(ledger.attempts.size, 0);
});

test("resumes bounded forward recovery past the per-call page cap without sending twice", async () => {
  const channel = new MemoryChannel();
  const ledger = new MemoryLedger();
  ledger.failNextWrite = true;
  const input = postInput({ content: "buried deep" });
  const transport = channel.transport();

  await assert.rejects(runPure(postOnce(input, { ledger, transport: effectTransport(transport), botUserId: BOT_ID })), /simulated ledger interruption/u);
  const firstMessage = channel.messages.at(-1);
  assert.ok(firstMessage);

  const totalNoise = POST_ONCE_MAX_RECOVERY_PAGES * POST_ONCE_PAGE_SIZE + 50;
  channel.pushNoise(totalNoise);

  await assert.rejects(
    runPure(postOnce(input, { ledger, transport: effectTransport(transport), botUserId: BOT_ID })),
    error => error instanceof PostOnceError && error.reason === "incomplete",
  );
  assert.equal(channel.creates, 1, "incomplete recovery never resends");

  const savedAttempt = await runPure(ledger.readAttempt(input.jobKey, input.channelId));
  assert.ok(savedAttempt?.scanAfter !== null && savedAttempt?.scanAfter !== undefined);
  assert.equal(savedAttempt.scanMatchId, firstMessage.id);

  const recovered = await runPure(postOnce(input, { ledger, transport: effectTransport(transport), botUserId: BOT_ID }));
  assert.equal(recovered, `channel-1:${firstMessage.id}`);
  assert.equal(channel.creates, 1);
  assert.equal(ledger.attempts.size, 0);
});

test("ignores spoofed markers from other authors and recovers only the bot-authored message", async () => {
  const channel = new MemoryChannel();
  const input = postInput({ content: "authentic" });
  const marked = withHiddenMarker(input.message, `${DISCORD_POST_MARKER_PREFIX}${input.jobKey}`);

  channel.messages.push({ id: channel.nextId(), channel_id: "channel-1", author: { id: OTHER_USER_ID }, content: marked.content });
  channel.messages.push({ id: channel.nextId(), channel_id: "channel-1", content: marked.content });
  const ledger = new MemoryLedger();

  const postedRef = await runPure(postOnce(input, { ledger, transport: effectTransport(channel.transport()), botUserId: BOT_ID }));
  assert.equal(channel.creates, 1);
  assert.equal(postedRef, `channel-1:${channel.messages.at(-1)?.id}`);

  const retryLedger = new MemoryLedger();
  const retryInput = { ...input, jobId: "job-spoof", jobKey: "spoof-key" };
  const retryMarked = withHiddenMarker(retryInput.message, `${DISCORD_POST_MARKER_PREFIX}${retryInput.jobKey}`);
  await runPure(retryLedger.beginAttempt(retryInput.jobKey, retryInput.channelId, channel.messages.at(-1)?.id ?? null));
  channel.messages.push({ id: channel.nextId(), channel_id: "channel-1", author: { id: OTHER_USER_ID }, content: retryMarked.content });
  channel.messages.push({ id: channel.nextId(), channel_id: "channel-other", author: { id: BOT_ID }, content: retryMarked.content });

  await assert.rejects(
    runPure(postOnce(retryInput, { ledger: retryLedger, transport: effectTransport(channel.transport()), botUserId: BOT_ID })),
    error => error instanceof PostOnceError && error.reason === "unconfirmed",
  );
  assert.equal(channel.creates, 1, "unconfirmed retry never resends");

  const realId = channel.nextId();
  channel.messages.push({ id: realId, channel_id: "channel-1", author: { id: BOT_ID }, content: retryMarked.content });
  assert.equal(await runPure(postOnce(retryInput, { ledger: retryLedger, transport: effectTransport(channel.transport()), botUserId: BOT_ID })), `channel-1:${realId}`);
  assert.equal(channel.creates, 1);
});

test("rejects duplicate bot-authored markers without choosing one or resending", async () => {
  const channel = new MemoryChannel();
  const ledger = new MemoryLedger();
  const input = postInput({ content: "dup" });
  const marked = withHiddenMarker(input.message, `${DISCORD_POST_MARKER_PREFIX}${input.jobKey}`);

  await runPure(ledger.beginAttempt(input.jobKey, input.channelId, null));
  channel.messages.push({ id: channel.nextId(), channel_id: "channel-1", author: { id: BOT_ID }, content: marked.content });
  channel.pushNoise(POST_ONCE_PAGE_SIZE + 5);
  channel.messages.push({ id: channel.nextId(), channel_id: "channel-1", author: { id: BOT_ID }, content: marked.content });

  await assert.rejects(
    runPure(postOnce(input, { ledger, transport: effectTransport(channel.transport()), botUserId: BOT_ID })),
    error => error instanceof PostOnceError && error.reason === "duplicate",
  );
  assert.equal(channel.creates, 0);
  assert.equal(ledger.result, null);
});

test("clears attempt on definite 4xx refusal and keeps attempt fail-closed on 408, 429, 500, and malformed ack", async () => {
  const input = postInput({ content: "refusal-test" });

  const refusalLedger = new MemoryLedger();
  let calls = 0;

  const refusalTransport: FakeMessageTransport = {
    async listMessages() { return []; },
    async createMessage() {
      calls += 1;

      if (calls === 1) throw new DiscordHttpError(403, 50013);

      return { id: "700000000000000050", author: { id: BOT_ID } };
    },
    verifyHistoryReadable: async () => true,
  };

  await assert.rejects(runPure(postOnce(input, { ledger: refusalLedger, transport: effectTransport(refusalTransport), botUserId: BOT_ID })), error => error instanceof DiscordHttpError && error.status === 403 && error.code === 50013);
  assert.equal(refusalLedger.attempts.size, 0);
  assert.equal(await runPure(postOnce(input, { ledger: refusalLedger, transport: effectTransport(refusalTransport), botUserId: BOT_ID })), "channel-1:700000000000000050");
  assert.equal(calls, 2);

  const failures: readonly (() => DiscordMessage)[] = [
    () => { throw new DiscordHttpError(408, null); },
    () => { throw new DiscordHttpError(429, null); },
    () => { throw new DiscordHttpError(500, null); },
    () => { throw new TypeError("socket closed"); },
    () => ({ id: "700000000000000099", channel_id: "wrong-channel" }),
  ];

  for (const [index, fail] of failures.entries()) {
    const ledger = new MemoryLedger();
    let sent = 0;

    const transport: FakeMessageTransport = {
      async listMessages() { return []; },
      async createMessage() {
        sent += 1;

        return fail();
      },
      verifyHistoryReadable: async () => true,
    };

    const current = { ...input, jobId: `amb-${index}`, jobKey: `amb-${index}` };
    await assert.rejects(runPure(postOnce(current, { ledger, transport: effectTransport(transport), botUserId: BOT_ID })));
    assert.equal(ledger.attempts.size, 1, `failure ${index} keeps attempt`);
    await assert.rejects(
      runPure(postOnce(current, { ledger, transport: effectTransport(transport), botUserId: BOT_ID })),
      error => error instanceof PostOnceError && error.reason === "unconfirmed",
    );
    assert.equal(sent, 1, `failure ${index} never resends on retry`);
  }
});

test("beginAttempt failure or crash before POST never issues a duplicate send", async () => {
  const input = postInput({ content: "begin-guard" });
  const ledger = new MemoryLedger();
  ledger.failNextBegin = true;
  let creates = 0;

  const transport: FakeMessageTransport = {
    async listMessages() { return []; },
    async createMessage() {
      creates += 1;

      return { id: "700000000000000077" };
    },
    verifyHistoryReadable: async () => true,
  };

  await assert.rejects(runPure(postOnce(input, { ledger, transport: effectTransport(transport), botUserId: BOT_ID })), /simulated begin failure/u);
  assert.equal(creates, 0);

  await runPure(ledger.beginAttempt(input.jobKey, input.channelId, null));
  await assert.rejects(
    runPure(postOnce(input, { ledger, transport: effectTransport(transport), botUserId: BOT_ID })),
    error => error instanceof PostOnceError && error.reason === "unconfirmed",
  );
  assert.equal(creates, 0);
});

test("stores recovery result_ref in the D1 posting row and migration 169 creates durable tables", async () => {
  const { database, d1 } = openMigratedDatabase();
  const actor: Actor = { member_id: "member-1" };
  const jobId = "job-d1";
  const now = "2026-09-14T01:00:00Z";

  await run(d1, Effect.flatMap(JobsStore, store => store.create(actor, {
    id: jobId,
    job_key: "raid-card:2026-12-13:19:45",
    kind: "post_raid_card",
    payload: "{}",
    now,
  })));
  await run(d1, Effect.flatMap(JobsStore, store => store.markEnqueued(actor, { id: jobId, now })));
  const claimed = await run(d1, Effect.flatMap(JobsStore, store => store.claim(actor, { id: jobId, now })));
  assert.equal(claimed?.state, "running");
  assert.equal(claimed?.attempts, 1);
  assert.equal(
    (await run(d1, Effect.flatMap(JobsStore, store => store.startPosting(actor, { id: jobId, attempt: 1, now }))))?.state,
    "posting",
  );
  let hasPosted = false;
  let createCount = 0;
  let posted: DiscordMessage = { id: "message-d1" };

  const transport: FakeMessageTransport = {
    async listMessages() {
      return hasPosted ? [posted] : [];
    },
    async createMessage(_channelId, payload) {
      createCount += 1;
      assert.equal(database.prepare("SELECT COUNT(*) AS n FROM post_once_attempts WHERE job_key = ? AND channel_id = ?").get(input.jobKey, input.channelId)?.["n"], 1);
      assert.ok(payload.embeds);
      posted = { id: "message-d1", author: { id: BOT_ID }, content: payload.content, embeds: payload.embeds };
      hasPosted = true;

      return posted;
    },
    verifyHistoryReadable: async () => true,
  };

  const ledger = jobLedger(actor, jobId, 1, () => now);

  const input = {
    jobId,
    jobKey: "raid-card:2026-12-13:19:45",
    channelId: "channel-d1",
    message: { embeds: [{ title: "Raid" }] },
  } as const;

  const post = () => run(d1, Effect.mapError(
    postOnce(input, { ledger, transport: effectTransport(transport), botUserId: BOT_ID }),
    cause => new D1Failed({ operation: "test.post", cause }),
  ));

  assert.equal(await post(), "channel-d1:message-d1");
  assert.equal((await run(d1, Effect.flatMap(JobsStore, store => store.get(actor, { id: jobId }))))?.result_ref, "channel-d1:message-d1");
  assert.equal(createCount, 1);

  database
    .prepare("UPDATE jobs SET result_ref = NULL WHERE id = ?")
    .run(jobId);

  assert.equal(await post(), "channel-d1:message-d1");
  assert.equal(createCount, 1);
  assert.equal(
    (await run(d1, Effect.flatMap(JobsStore, store => store.get(actor, { id: jobId }))))?.result_ref,
    "channel-d1:message-d1",
  );
  database.close();

  const dir = fileURLToPath(new URL("../../../../packages/core/migrations/", import.meta.url));
  const files = readdirSync(dir).filter(file => file.endsWith(".sql")).sort();
  const upgraded = new DatabaseSync(":memory:");

  for (const file of files) {
    upgraded.exec(readFileSync(join(dir, file), "utf8"));
  }

  assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'post_once_attempts'").get());
  assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'post_once_receipts'").get());
  upgraded.close();
});

test("keeps the text and adds the hidden marker after it, within Discord's limit", async () => {
  const ledger = new MemoryLedger();
  let sent: DiscordMessagePayload | undefined;

  const transport: FakeMessageTransport = {
    async listMessages() {
      return [];
    },
    async createMessage(_channelId, payload) {
      sent = payload;

      return { id: "message-2" };
    },
    verifyHistoryReadable: async () => true,
  };

  await runPure(postOnce(postInput({ content: "Raid tonight at 8." }), { ledger, transport: effectTransport(transport), botUserId: BOT_ID }));
  assert.match(sent?.content ?? "", /^Raid tonight at 8\. \u2060[\u200B\u200C]{64}$/u);

  ledger.result = null;
  await runPure(postOnce({ ...postInput({ content: "x".repeat(2_000) }), jobId: "job-2", jobKey: "job-2" }, { ledger, transport: effectTransport(transport), botUserId: BOT_ID }));
  assert.equal(sent?.content?.length, 2_000, "long text is shortened to leave room for the marker");
});

test("still recovers a post made with the old footer marker", async () => {
  const ledger = new MemoryLedger();
  let created = 0;

  const transport: FakeMessageTransport = {
    async listMessages() {
      return [{ id: "message-old", author: { id: BOT_ID }, embeds: [{ footer: { text: `${DISCORD_POST_MARKER_PREFIX}raid-card:2026-12-13:19:45` } }] }];
    },
    async createMessage() {
      created += 1;

      return { id: "unexpected" };
    },
    verifyHistoryReadable: async () => true,
  };

  assert.equal(await runPure(postOnce(postInput(), { ledger, transport: effectTransport(transport), botUserId: BOT_ID })), "channel-1:message-old");
  assert.equal(created, 0);
});

test("resolves readBotUserId lazily only when a marker candidate appears and caches it", async () => {
  const channel = new MemoryChannel();
  const ledger = new MemoryLedger();
  let identityCalls = 0;

  const readBotUserId = Effect.sync(() => {
    identityCalls += 1;

    return BOT_ID;
  });

  await runPure(postOnce(postInput({ content: "first" }), { ledger, transport: effectTransport(channel.transport()), readBotUserId }));
  assert.equal(identityCalls, 0, "fresh send with no marker candidates does not query bot identity");

  ledger.result = null;
  await runPure(postOnce(postInput({ content: "first" }), { ledger, transport: effectTransport(channel.transport()), readBotUserId }));
  assert.equal(identityCalls, 1, "marker recovery resolves bot identity once");
});

test("saves partial scan progress when a later recovery page throws a read error", async () => {
  const ledger = new MemoryLedger();
  const input = postInput({ content: "mid-scan-error" });
  const marked = withHiddenMarker(input.message, `${DISCORD_POST_MARKER_PREFIX}${input.jobKey}`);
  await runPure(ledger.beginAttempt(input.jobKey, input.channelId, "700000000000000000"));
  let pageCalls = 0;
  let creates = 0;

  const transport: FakeMessageTransport = {
    async listMessages() {
      pageCalls += 1;

      if (pageCalls === 1) {
        return [
          { id: "700000000000000001", author: { id: BOT_ID }, content: marked.content },
          ...Array.from({ length: POST_ONCE_PAGE_SIZE - 1 }, (_, index) => ({ id: String(700_000_000_000_000_002n + BigInt(index)), author: { id: OTHER_USER_ID }, content: "noise" })),
        ];
      }

      if (pageCalls === 2) {
        throw new DiscordHttpError(503, null);
      }

      return [];
    },
    async createMessage() {
      creates += 1;

      return { id: "unexpected" };
    },
    verifyHistoryReadable: async () => true,
  };

  await assert.rejects(runPure(postOnce(input, { ledger, transport: effectTransport(transport), botUserId: BOT_ID })), error => error instanceof DiscordHttpError && error.status === 503);
  assert.equal(creates, 0);
  assert.deepEqual(await runPure(ledger.readAttempt(input.jobKey, input.channelId)), {
    headBeforePost: "700000000000000000",
    scanAfter: "700000000000000100",
    scanMatchId: "700000000000000001",
  });

  assert.equal(await runPure(postOnce(input, { ledger, transport: effectTransport(transport), botUserId: BOT_ID })), "channel-1:700000000000000001");
  assert.equal(creates, 0);
});

test("migration 169 marks pre-upgrade in-flight posts as legacy without blocking fresh posts", async () => {
  const dir = fileURLToPath(new URL("../../../../packages/core/migrations/", import.meta.url));
  const files = readdirSync(dir).filter(file => file.endsWith(".sql")).sort();
  const upgraded = new DatabaseSync(":memory:");

  for (const file of files) {
    if (file === "169_post_once_attempts.sql") {
      upgraded.prepare(
        "INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)",
      ).run("job-posting", "raid-card:legacy-posting", "raid_command_post", JSON.stringify({ channel_id: "300000000000000001", message: { content: "hi" } }), "posting", 1, "2026-12-16T00:00:00Z", "2026-12-16T00:00:00Z");
      upgraded.prepare(
        "INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)",
      ).run("job-retried", "raid-card:legacy-retried", "raid_command_post", JSON.stringify({ recipient_id: "400000000000000001", fallback_channel_id: "300000000000000002", message: { content: "hi" } }), "created", 1, "2026-12-16T00:00:00Z", "2026-12-16T00:00:00Z");
      upgraded.prepare(
        "INSERT INTO jobs (id, job_key, kind, payload, state, attempts, result_ref, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)",
      ).run("job-fresh", "raid-card:fresh", "raid_command_post", JSON.stringify({ channel_id: "300000000000000001", message: { content: "hi" } }), "created", 0, "2026-12-16T00:00:00Z", "2026-12-16T00:00:00Z");
      upgraded.prepare(
        "INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, status, attempts, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)",
      ).run("rem-legacy", "400000000000000001", "900000000000000001", "c1", "300000000000000001", "900000000000000001", "body", "2026-12-16T00:00:00Z", "UTC", 1, "2026-12-16T00:00:00Z");
      upgraded.prepare(
        "INSERT INTO member_reminders (id, member_id, request_id, call_id, channel_id, message_id, body, due_at, time_zone, status, attempts, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)",
      ).run("rem-fresh", "400000000000000001", "900000000000000002", "c2", "300000000000000001", "900000000000000002", "body", "2026-12-17T00:00:00Z", "UTC", 0, "2026-12-16T00:00:00Z");
      upgraded.prepare(
        "INSERT INTO patchbot_items (id, title, summary, url, published_at, state, result_ref, created_at) VALUES (?, 't', 's', 'https://example.test/1', '2026-12-16T00:00:00Z', 'pending', NULL, '2026-12-16T00:00:00Z')",
      ).run("pb-legacy");
      upgraded.prepare(
        "INSERT INTO gear_deliveries (key, interaction_id, kind, actor_id, payload, thread_ref, result_ref, state, created_at, updated_at) VALUES (?, 'i1', 'loot-review', '400000000000000001', '{}', '300000000000000010', NULL, 'pending', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z')",
      ).run("gear-legacy");
      upgraded.prepare(
        "INSERT INTO gear_deliveries (key, interaction_id, kind, actor_id, payload, thread_ref, result_ref, state, created_at, updated_at) VALUES (?, 'i2', 'loot-review', '400000000000000001', '{}', NULL, NULL, 'waiting', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z')",
      ).run("gear-fresh");
      upgraded.prepare(
        "INSERT INTO forever_news_days (day, created_at, summary_parts, summary_done_at) VALUES ('2026-12-15', '2026-12-15T23:50:00Z', '[{\"content\":\"p1\"},{\"content\":\"p2\"}]', NULL), ('2026-12-14', '2026-12-14T23:50:00Z', 'not-json', NULL)",
      ).run();
      upgraded.prepare(
        "INSERT INTO forever_news_posts (job_id, result_ref, created_at) VALUES ('news-summary:2026-12-15:1', '300:1', '2026-12-16T00:00:00Z')",
      ).run();
      upgraded.prepare(
        "INSERT INTO reviews (id, kind, subject_id, draft, final, status, discord_message, publication_message, created_at) VALUES (10, 'raid', '100', 'd', NULL, 'draft', NULL, NULL, '2026-12-16T00:00:00Z'), (11, 'raid', '101', 'd', 'f', 'draft', '300:1', NULL, '2026-12-16T00:00:00Z'), (12, 'raid', '102', 'd', 'f', 'published', '300:2', '300:3', '2026-12-16T00:00:00Z')",
      ).run();
      upgraded.prepare(
        "INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('raid_tools_guide_run', '{}', '2026-12-16T00:00:00Z', 'maintenance'), ('professions_guide_run', '{}', '2026-12-16T00:00:00Z', 'maintenance'), ('professions_guide', '300:9', '2026-12-16T00:00:00Z', 'maintenance')",
      ).run();
    }

    upgraded.exec(readFileSync(join(dir, file), "utf8"));
  }

  const seeded = upgraded.prepare("SELECT job_key, channel_id, origin FROM post_once_attempts ORDER BY job_key, channel_id").all();
  assert.deepEqual(
    seeded.map(row => ({ job_key: row["job_key"], channel_id: row["channel_id"], origin: row["origin"] })),
    [
      { job_key: "gear-legacy", channel_id: "*", origin: "legacy" },
      { job_key: "news-summary:2026-12-15:2", channel_id: "*", origin: "legacy" },
      { job_key: "patchbot:pb-legacy", channel_id: "*", origin: "legacy" },
      { job_key: "raid-card:legacy-posting", channel_id: "*", origin: "legacy" },
      { job_key: "raid-card:legacy-retried", channel_id: "*", origin: "legacy" },
      { job_key: "raid-card:legacy-retried:fallback", channel_id: "*", origin: "legacy" },
      { job_key: "raid-review-draft:10", channel_id: "*", origin: "legacy" },
      { job_key: "raid-review-reminder:100", channel_id: "*", origin: "legacy" },
      { job_key: "raid-review-reminder:101", channel_id: "*", origin: "legacy" },
      { job_key: "raid-review:11", channel_id: "*", origin: "legacy" },
      { job_key: "raid-tools-guide", channel_id: "*", origin: "legacy" },
      { job_key: "reminder:rem-legacy", channel_id: "300000000000000001", origin: "legacy" },
    ],
  );
  upgraded.close();
});

test("legacy attempt recovers a buried post across pages and fails closed with legacy_unconfirmed when absent", async () => {
  const channel = new MemoryChannel();
  const input = postInput({ content: "legacy-post" });
  const marked = withHiddenMarker(input.message, `${DISCORD_POST_MARKER_PREFIX}${input.jobKey}`);
  const realId = channel.nextId();
  channel.messages.push({ id: realId, channel_id: "channel-1", author: { id: BOT_ID }, content: marked.content });
  channel.pushNoise(125);

  const ledger = new MemoryLedger();
  ledger.attempts.set(`${input.jobKey}\u0000${input.channelId}`, { headBeforePost: null, scanAfter: null, scanMatchId: null, origin: "legacy" });

  assert.equal(await runPure(postOnce(input, { ledger, transport: effectTransport(channel.transport()), botUserId: BOT_ID })), `channel-1:${realId}`);
  assert.equal(channel.creates, 0, "legacy recovery never resends");
  assert.equal(ledger.attempts.size, 0);

  const missingLedger = new MemoryLedger();
  const missingInput = { ...input, jobId: "job-legacy-missing", jobKey: "legacy-missing" };
  missingLedger.attempts.set(`${missingInput.jobKey}\u0000${missingInput.channelId}`, { headBeforePost: null, scanAfter: null, scanMatchId: null, origin: "legacy" });

  await assert.rejects(
    runPure(postOnce(missingInput, { ledger: missingLedger, transport: effectTransport(channel.transport()), botUserId: BOT_ID })),
    error => error instanceof PostOnceError && error.reason === "legacy_unconfirmed",
  );
  assert.equal(channel.creates, 0, "absent legacy post does not guess and send");
});

test("recoverPostOnce returns null with no receipt or attempt and recovers without calling createMessage", async () => {
  const channel = new MemoryChannel();
  const ledger = new MemoryLedger();
  const input = postInput({ content: "recover-only" });

  assert.equal(await runPure(recoverPostOnce(input, { ledger, transport: effectTransport(channel.transport()), botUserId: BOT_ID })), null);
  assert.equal(channel.creates, 0);

  const marked = withHiddenMarker(input.message, `${DISCORD_POST_MARKER_PREFIX}${input.jobKey}`);
  await runPure(ledger.beginAttempt(input.jobKey, input.channelId, null));
  const postedId = channel.nextId();
  channel.messages.push({ id: postedId, channel_id: "channel-1", author: { id: BOT_ID }, content: marked.content });
  channel.pushNoise(35);

  const recovered = await runPure(recoverPostOnce(input, { ledger, transport: effectTransport(channel.transport()), botUserId: BOT_ID }));
  assert.equal(recovered, `channel-1:${postedId}`);
  assert.equal(channel.creates, 0);
  assert.equal(ledger.result, `channel-1:${postedId}`);
  assert.equal(ledger.attempts.size, 0);
});

interface RecordingHarness {
  readonly calls: string[];
  readonly ledger: PostOnceLedger;
  readonly transport: FakeMessageTransport;
}

function createRecordingHarness(
  baseLedger: PostOnceLedger,
  baseTransport: FakeMessageTransport,
): RecordingHarness {
  const calls: string[] = [];

  const ledger: PostOnceLedger = {
    readResultRef: jobId => Effect.suspend(() => {
      calls.push(`ledger.readResultRef(${jobId})`);

      return baseLedger.readResultRef(jobId);
    }),
    setResultRef: (jobId, resultRef) => Effect.suspend(() => {
      calls.push(`ledger.setResultRef(${jobId},${resultRef})`);

      return baseLedger.setResultRef(jobId, resultRef);
    }),
    readAttempt: (jobKey, channelId) => Effect.suspend(() => {
      calls.push(`ledger.readAttempt(${jobKey},${channelId})`);

      return baseLedger.readAttempt(jobKey, channelId);
    }),
    beginAttempt: (jobKey, channelId, headBeforePost) => Effect.suspend(() => {
      calls.push(`ledger.beginAttempt(${jobKey},${channelId},${String(headBeforePost)})`);

      return baseLedger.beginAttempt(jobKey, channelId, headBeforePost);
    }),
    updateAttempt: (jobKey, channelId, progress) => Effect.suspend(() => {
      calls.push(
        `ledger.updateAttempt(${jobKey},${channelId},${String(progress.scanAfter)},${String(progress.scanMatchId)})`,
      );

      return baseLedger.updateAttempt(jobKey, channelId, progress);
    }),
    clearAttempt: (jobKey, channelId) => Effect.suspend(() => {
      calls.push(`ledger.clearAttempt(${jobKey},${channelId})`);

      return baseLedger.clearAttempt(jobKey, channelId);
    }),
  };

  const transport: FakeMessageTransport = {
    async listMessages(channelId, limit, options) {
      const cursor = options?.after === undefined ? "" : `,after=${options.after}`;
      calls.push(`transport.listMessages(${channelId},${limit}${cursor})`);

      return baseTransport.listMessages(channelId, limit, options);
    },
    async createMessage(channelId, payload) {
      calls.push(`transport.createMessage(${channelId})`);

      return baseTransport.createMessage(channelId, payload);
    },
    async verifyHistoryReadable(channelId) {
      calls.push(`transport.verifyHistoryReadable(${channelId})`);

      return baseTransport.verifyHistoryReadable(channelId);
    },
  };

  return { calls, ledger, transport };
}

test("records exact ledger and transport call order for first send, existing receipt, recent match, recheck, and create failures", async () => {
  const input = {
    jobId: "job-order",
    jobKey: "order-key",
    channelId: "channel-1",
    message: { content: "ordered" },
  } as const;

  const marked = withHiddenMarker(input.message, `${DISCORD_POST_MARKER_PREFIX}${input.jobKey}`);

  {
    const channel = new MemoryChannel();
    channel.pushNoise(2);
    const baseLedger = new MemoryLedger();
    const harness = createRecordingHarness(baseLedger, channel.transport());
    const ref = await runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID }));
    assert.equal(ref, "channel-1:700000000000000003");
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-order)",
      "ledger.readAttempt(order-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_RECOVERY_LIMIT})`,
      "ledger.beginAttempt(order-key,channel-1,700000000000000002)",
      "ledger.readResultRef(job-order)",
      "transport.createMessage(channel-1)",
      "ledger.setResultRef(job-order,channel-1:700000000000000003)",
      "ledger.clearAttempt(order-key,channel-1)",
    ]);
  }

  {
    const baseLedger = new MemoryLedger();
    baseLedger.result = "channel-1:existing";
    const channel = new MemoryChannel();
    const harness = createRecordingHarness(baseLedger, channel.transport());
    const ref = await runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID }));
    assert.equal(ref, "channel-1:existing");
    assert.deepEqual(harness.calls, ["ledger.readResultRef(job-order)"]);
  }

  {
    const channel = new MemoryChannel();
    const existingId = channel.nextId();
    channel.messages.push({ id: existingId, channel_id: "channel-1", author: { id: BOT_ID }, content: marked.content });
    const baseLedger = new MemoryLedger();
    const harness = createRecordingHarness(baseLedger, channel.transport());
    const ref = await runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID }));
    assert.equal(ref, `channel-1:${existingId}`);
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-order)",
      "ledger.readAttempt(order-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_RECOVERY_LIMIT})`,
      `ledger.setResultRef(job-order,channel-1:${existingId})`,
    ]);
  }

  {
    const baseLedger = new MemoryLedger();
    let reads = 0;

    const read = baseLedger.readResultRef.bind(baseLedger);
    baseLedger.readResultRef = () => Effect.suspend(() => ++reads === 2 ? Effect.succeed("channel-1:winner") : read());

    const channel = new MemoryChannel();
    const harness = createRecordingHarness(baseLedger, channel.transport());
    const ref = await runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID }));
    assert.equal(ref, "channel-1:winner");
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-order)",
      "ledger.readAttempt(order-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_RECOVERY_LIMIT})`,
      "ledger.beginAttempt(order-key,channel-1,null)",
      "ledger.readResultRef(job-order)",
      "ledger.clearAttempt(order-key,channel-1)",
    ]);
  }

  {
    const baseLedger = new MemoryLedger();
    let reads = 0;

    const read = baseLedger.readResultRef.bind(baseLedger);
    baseLedger.readResultRef = () => Effect.suspend(() => ++reads === 2 ? Effect.fail(new Error("recheck boom")) : read());

    const channel = new MemoryChannel();
    const harness = createRecordingHarness(baseLedger, channel.transport());
    await assert.rejects(
      runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })),
      /recheck boom/u,
    );
    assert.equal(channel.creates, 0);
    assert.equal(await runPure(baseLedger.readAttempt(input.jobKey, input.channelId)), null);
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-order)",
      "ledger.readAttempt(order-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_RECOVERY_LIMIT})`,
      "ledger.beginAttempt(order-key,channel-1,null)",
      "ledger.readResultRef(job-order)",
      "ledger.clearAttempt(order-key,channel-1)",
    ]);
  }

  {
    const baseLedger = new MemoryLedger();

    const refuseTransport: FakeMessageTransport = {
      async listMessages() { return []; },
      async createMessage() { throw new DiscordHttpError(403, 50013); },
      verifyHistoryReadable: async () => true,
    };

    const harness = createRecordingHarness(baseLedger, refuseTransport);
    await assert.rejects(
      runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })),
      error => error instanceof DiscordHttpError && error.status === 403,
    );
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-order)",
      "ledger.readAttempt(order-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_RECOVERY_LIMIT})`,
      "ledger.beginAttempt(order-key,channel-1,null)",
      "ledger.readResultRef(job-order)",
      "transport.createMessage(channel-1)",
      "ledger.clearAttempt(order-key,channel-1)",
    ]);
  }

  {
    const baseLedger = new MemoryLedger();

    const failTransport: FakeMessageTransport = {
      async listMessages() { return []; },
      async createMessage() { throw new DiscordHttpError(500, null); },
      verifyHistoryReadable: async () => true,
    };

    const harness = createRecordingHarness(baseLedger, failTransport);
    await assert.rejects(
      runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })),
      error => error instanceof DiscordHttpError && error.status === 500,
    );
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-order)",
      "ledger.readAttempt(order-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_RECOVERY_LIMIT})`,
      "ledger.beginAttempt(order-key,channel-1,null)",
      "ledger.readResultRef(job-order)",
      "transport.createMessage(channel-1)",
    ]);
  }
});

test("records exact ledger and transport call order for recovery, verification, progress saves, and recoverPostOnce", async () => {
  const input = {
    jobId: "job-rec",
    jobKey: "rec-key",
    channelId: "channel-1",
    message: { content: "recovery" },
  } as const;

  const marked = withHiddenMarker(input.message, `${DISCORD_POST_MARKER_PREFIX}${input.jobKey}`);

  {
    const baseLedger = new MemoryLedger();
    const channel = new MemoryChannel();
    const harness = createRecordingHarness(baseLedger, channel.transport());
    assert.equal(await runPure(recoverPostOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })), null);
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
    ]);
  }

  {
    const baseLedger = new MemoryLedger();
    baseLedger.attempts.set(`${input.jobKey}\u0000${input.channelId}`, {
      headBeforePost: "not-a-snowflake",
      scanAfter: null,
      scanMatchId: null,
    });
    const channel = new MemoryChannel();
    const harness = createRecordingHarness(baseLedger, channel.transport());
    await assert.rejects(
      runPure(recoverPostOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })),
      error => error instanceof PostOnceError && error.reason === "stalled" && error.message === "Post-once recovery cursor is invalid",
    );
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
    ]);
  }

  {
    const channel = new MemoryChannel();
    const matchedId = channel.nextId();
    channel.messages.push({ id: matchedId, channel_id: "channel-1", author: { id: BOT_ID }, content: marked.content });
    channel.pushNoise(120);
    const baseLedger = new MemoryLedger();
    await runPure(baseLedger.beginAttempt(input.jobKey, input.channelId, "700000000000000000"));
    const harness = createRecordingHarness(baseLedger, channel.transport());
    const ref = await runPure(recoverPostOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID }));
    assert.equal(ref, `channel-1:${matchedId}`);
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000000)`,
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000100)`,
      `ledger.setResultRef(job-rec,channel-1:${matchedId})`,
      "ledger.clearAttempt(rec-key,channel-1)",
    ]);
  }

  {
    const channel = new MemoryChannel();
    const matchedId = channel.nextId();
    channel.messages.push({ id: matchedId, channel_id: "channel-1", author: { id: BOT_ID }, content: marked.content });
    channel.pushNoise(POST_ONCE_PAGE_SIZE - 1);
    const baseLedger = new MemoryLedger();
    await runPure(baseLedger.beginAttempt(input.jobKey, input.channelId, "700000000000000000"));
    const harness = createRecordingHarness(baseLedger, channel.transport(true));
    const ref = await runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID }));
    assert.equal(ref, `channel-1:${matchedId}`);
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000000)`,
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000100)`,
      "transport.verifyHistoryReadable(channel-1)",
      `ledger.setResultRef(job-rec,channel-1:${matchedId})`,
      "ledger.clearAttempt(rec-key,channel-1)",
    ]);
  }

  {
    const channel = new MemoryChannel();
    const matchedId = channel.nextId();
    channel.messages.push({ id: matchedId, channel_id: "channel-1", author: { id: BOT_ID }, content: marked.content });
    channel.pushNoise(POST_ONCE_PAGE_SIZE - 1);
    const baseLedger = new MemoryLedger();
    await runPure(baseLedger.beginAttempt(input.jobKey, input.channelId, "700000000000000000"));
    const harness = createRecordingHarness(baseLedger, channel.transport(false));
    await assert.rejects(
      runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })),
      error => error instanceof PostOnceError && error.reason === "unreadable",
    );
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000000)`,
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000100)`,
      "transport.verifyHistoryReadable(channel-1)",
      `ledger.updateAttempt(rec-key,channel-1,700000000000000100,${matchedId})`,
    ]);
  }

  {
    const baseLedger = new MemoryLedger();
    await runPure(baseLedger.beginAttempt(input.jobKey, input.channelId, "700000000000000000"));
    let pageCalls = 0;

    const midErrorTransport: FakeMessageTransport = {
      async listMessages() {
        pageCalls += 1;

        if (pageCalls === 1) {
          return [
            { id: "700000000000000001", author: { id: BOT_ID }, content: marked.content },
            ...Array.from({ length: POST_ONCE_PAGE_SIZE - 1 }, (_, index) => ({
              id: String(700_000_000_000_000_002n + BigInt(index)),
              author: { id: OTHER_USER_ID },
              content: "noise",
            })),
          ];
        }

        throw new DiscordHttpError(503, null);
      },
      async createMessage() { return { id: "unexpected" }; },
      verifyHistoryReadable: async () => true,
    };

    const harness = createRecordingHarness(baseLedger, midErrorTransport);
    await assert.rejects(
      runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })),
      error => error instanceof DiscordHttpError && error.status === 503,
    );
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000000)`,
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000100)`,
      "ledger.updateAttempt(rec-key,channel-1,700000000000000100,700000000000000001)",
    ]);
  }

  {
    const channel = new MemoryChannel();
    const matchedId = channel.nextId();
    channel.messages.push({ id: matchedId, channel_id: "channel-1", author: { id: BOT_ID }, content: marked.content });
    channel.pushNoise(POST_ONCE_MAX_RECOVERY_PAGES * POST_ONCE_PAGE_SIZE);
    const baseLedger = new MemoryLedger();
    await runPure(baseLedger.beginAttempt(input.jobKey, input.channelId, "700000000000000000"));
    const harness = createRecordingHarness(baseLedger, channel.transport());
    await assert.rejects(
      runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })),
      error => error instanceof PostOnceError && error.reason === "incomplete",
    );
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
      ...Array.from({ length: POST_ONCE_MAX_RECOVERY_PAGES }, (_, index) => {
        const after = String(700_000_000_000_000_000n + BigInt(index * POST_ONCE_PAGE_SIZE));

        return `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=${after})`;
      }),
      `ledger.updateAttempt(rec-key,channel-1,700000000000001000,${matchedId})`,
    ]);
  }

  {
    const baseLedger = new MemoryLedger();
    await runPure(baseLedger.beginAttempt(input.jobKey, input.channelId, "700000000000000100"));

    const stalledWithMatch: FakeMessageTransport = {
      async listMessages() {
        return [
          { id: "700000000000000099", author: { id: BOT_ID }, content: marked.content },
          ...Array.from({ length: POST_ONCE_PAGE_SIZE - 1 }, () => ({
            id: "700000000000000100",
            author: { id: OTHER_USER_ID },
            content: "same",
          })),
        ];
      },
      async createMessage() { return { id: "unexpected" }; },
      verifyHistoryReadable: async () => true,
    };

    const harness = createRecordingHarness(baseLedger, stalledWithMatch);
    await assert.rejects(
      runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })),
      error => error instanceof PostOnceError && error.reason === "stalled" && error.message === "Post-once recovery pagination did not advance",
    );
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000100)`,
      "ledger.updateAttempt(rec-key,channel-1,null,700000000000000099)",
    ]);
  }

  {
    const baseLedger = new MemoryLedger();
    await runPure(baseLedger.beginAttempt(input.jobKey, input.channelId, "700000000000000100"));

    const stalledNoProgress: FakeMessageTransport = {
      async listMessages() {
        return Array.from({ length: POST_ONCE_PAGE_SIZE }, () => ({
          id: "700000000000000100",
          author: { id: OTHER_USER_ID },
          content: "same",
        }));
      },
      async createMessage() { return { id: "unexpected" }; },
      verifyHistoryReadable: async () => true,
    };

    const harness = createRecordingHarness(baseLedger, stalledNoProgress);
    await assert.rejects(
      runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })),
      error => error instanceof PostOnceError && error.reason === "stalled",
    );
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000100)`,
    ]);
  }

  {
    const channel = new MemoryChannel();
    channel.messages.push({ id: channel.nextId(), channel_id: "channel-1", author: { id: BOT_ID }, content: marked.content });
    channel.pushNoise(POST_ONCE_PAGE_SIZE);
    channel.messages.push({ id: channel.nextId(), channel_id: "channel-1", author: { id: BOT_ID }, content: marked.content });
    const baseLedger = new MemoryLedger();
    await runPure(baseLedger.beginAttempt(input.jobKey, input.channelId, "700000000000000000"));
    const harness = createRecordingHarness(baseLedger, channel.transport());
    await assert.rejects(
      runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })),
      error => error instanceof PostOnceError && error.reason === "duplicate",
    );
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000000)`,
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000100)`,
    ]);
  }

  {
    const channel = new MemoryChannel();
    const baseLedger = new MemoryLedger();
    baseLedger.attempts.set(`${input.jobKey}\u0000${input.channelId}`, {
      headBeforePost: null,
      scanAfter: null,
      scanMatchId: null,
      origin: "legacy",
    });
    const harness = createRecordingHarness(baseLedger, channel.transport());
    await assert.rejects(
      runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })),
      error => error instanceof PostOnceError && error.reason === "legacy_unconfirmed",
    );
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=0)`,
    ]);
  }
});

test("records exact call order for page-limit failure, best-effort update failure, clearAttempt failure, verify throw, and short-page progress save", async () => {
  const input = {
    jobId: "job-rec",
    jobKey: "rec-key",
    channelId: "channel-1",
    message: { content: "recovery" },
  } as const;

  const marked = withHiddenMarker(input.message, `${DISCORD_POST_MARKER_PREFIX}${input.jobKey}`);

  {
    const channel = new MemoryChannel();
    const matchedId = channel.nextId();
    channel.messages.push({ id: matchedId, channel_id: "channel-1", author: { id: BOT_ID }, content: marked.content });
    channel.pushNoise(POST_ONCE_MAX_RECOVERY_PAGES * POST_ONCE_PAGE_SIZE);
    const baseLedger = new MemoryLedger();
    await runPure(baseLedger.beginAttempt(input.jobKey, input.channelId, "700000000000000000"));

    baseLedger.updateAttempt = () => Effect.fail(new Error("page limit update failed"));

    const harness = createRecordingHarness(baseLedger, channel.transport());
    await assert.rejects(
      runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })),
      error => error instanceof Error && !(error instanceof PostOnceError) && error.message === "page limit update failed",
    );
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
      ...Array.from({ length: POST_ONCE_MAX_RECOVERY_PAGES }, (_, index) => {
        const after = String(700_000_000_000_000_000n + BigInt(index * POST_ONCE_PAGE_SIZE));

        return `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=${after})`;
      }),
      `ledger.updateAttempt(rec-key,channel-1,700000000000001000,${matchedId})`,
    ]);
  }

  {
    const channel = new MemoryChannel();
    const matchedId = channel.nextId();
    channel.messages.push({ id: matchedId, channel_id: "channel-1", author: { id: BOT_ID }, content: marked.content });
    channel.pushNoise(POST_ONCE_PAGE_SIZE - 1);
    const baseLedger = new MemoryLedger();
    await runPure(baseLedger.beginAttempt(input.jobKey, input.channelId, "700000000000000000"));

    baseLedger.updateAttempt = () => Effect.fail(new Error("best-effort update failed"));

    const harness = createRecordingHarness(baseLedger, channel.transport(false));
    await assert.rejects(
      runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })),
      error => error instanceof PostOnceError && error.reason === "unreadable",
    );
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000000)`,
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000100)`,
      "transport.verifyHistoryReadable(channel-1)",
      `ledger.updateAttempt(rec-key,channel-1,700000000000000100,${matchedId})`,
    ]);
  }

  {
    const channel = new MemoryChannel();
    const baseLedger = new MemoryLedger();

    baseLedger.clearAttempt = () => Effect.fail(new Error("clear attempt failed"));

    const harness = createRecordingHarness(baseLedger, channel.transport());
    const ref = await runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID }));
    assert.equal(ref, "channel-1:700000000000000001");
    assert.equal(baseLedger.result, "channel-1:700000000000000001");
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_RECOVERY_LIMIT})`,
      "ledger.beginAttempt(rec-key,channel-1,null)",
      "ledger.readResultRef(job-rec)",
      "transport.createMessage(channel-1)",
      "ledger.setResultRef(job-rec,channel-1:700000000000000001)",
      "ledger.clearAttempt(rec-key,channel-1)",
    ]);
  }

  {
    const channel = new MemoryChannel();
    const matchedId = channel.nextId();
    channel.messages.push({ id: matchedId, channel_id: "channel-1", author: { id: BOT_ID }, content: marked.content });
    channel.pushNoise(POST_ONCE_PAGE_SIZE - 1);
    const baseLedger = new MemoryLedger();
    await runPure(baseLedger.beginAttempt(input.jobKey, input.channelId, "700000000000000000"));
    const baseTransport = channel.transport();

    const failingVerifyTransport: FakeMessageTransport = {
      ...baseTransport,
      async verifyHistoryReadable() {
        throw new DiscordHttpError(503, null);
      },
    };

    const harness = createRecordingHarness(baseLedger, failingVerifyTransport);
    await assert.rejects(
      runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })),
      error => error instanceof DiscordHttpError && error.status === 503,
    );
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000000)`,
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000100)`,
      "transport.verifyHistoryReadable(channel-1)",
      `ledger.updateAttempt(rec-key,channel-1,700000000000000100,${matchedId})`,
    ]);
    assert.deepEqual(await runPure(baseLedger.readAttempt(input.jobKey, input.channelId)), {
      headBeforePost: "700000000000000000",
      scanAfter: "700000000000000100",
      scanMatchId: matchedId,
    });
  }

  {
    const channel = new MemoryChannel();
    channel.pushNoise(POST_ONCE_PAGE_SIZE + 5);
    const baseLedger = new MemoryLedger();
    await runPure(baseLedger.beginAttempt(input.jobKey, input.channelId, "700000000000000000"));
    const harness = createRecordingHarness(baseLedger, channel.transport());
    await assert.rejects(
      runPure(postOnce(input, { ledger: harness.ledger, transport: effectTransport(harness.transport), botUserId: BOT_ID })),
      error => error instanceof PostOnceError && error.reason === "unconfirmed",
    );
    assert.deepEqual(harness.calls, [
      "ledger.readResultRef(job-rec)",
      "ledger.readAttempt(rec-key,channel-1)",
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000000)`,
      `transport.listMessages(channel-1,${POST_ONCE_PAGE_SIZE},after=700000000000000100)`,
      "ledger.updateAttempt(rec-key,channel-1,700000000000000100,null)",
    ]);
    assert.deepEqual(await runPure(baseLedger.readAttempt(input.jobKey, input.channelId)), {
      headBeforePost: "700000000000000000",
      scanAfter: "700000000000000100",
      scanMatchId: null,
    });
  }
});

test("commitPostOnceResult validates inputs and writes resultRef through the ledger", async () => {
  const ledger = new MemoryLedger();

  await runPure(commitPostOnceResult(
    { jobId: "job-commit", resultRef: "channel-1:700000000000000123" },
    { ledger },
  ));
  assert.equal(ledger.result, "channel-1:700000000000000123");

  await assert.rejects(
    runPure(commitPostOnceResult({ jobId: "", resultRef: "channel-1:700000000000000124" }, { ledger })),
    /A post-once job ID and result reference are required/u,
  );
  await assert.rejects(
    runPure(commitPostOnceResult({ jobId: "job-commit", resultRef: "" }, { ledger })),
    /A post-once job ID and result reference are required/u,
  );
  assert.equal(ledger.result, "channel-1:700000000000000123");
});

test("checks one fetched message against a job key without scanning history", () => {
  const marked = withHiddenMarker({ content: "Page" }, postOnceMarker("forum:1"));

  assert.equal(postOnceMarker("forum:1"), `${DISCORD_POST_MARKER_PREFIX}forum:1`);
  assert.equal(isPostOnceMessage({ id: "1", content: marked.content ?? "" }, "forum:1"), true);
  assert.equal(isPostOnceMessage({ id: "1", content: marked.content ?? "" }, "forum:2"), false);
  assert.equal(isPostOnceMessage({ id: "1", content: "Page" }, "forum:1"), false);
});
