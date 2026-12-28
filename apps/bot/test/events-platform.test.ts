import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, Response as MiniflareResponse } from "miniflare";
import * as Schema from "effect/Schema";
import { dungeonOptions, decodeEventInput, eventSnapshotSchema, decodeEventSnapshot, type EventInput } from "../src/events-domain.ts";

type PlatformCall = { readonly action: "read" }
  | { readonly action: "wake" }
  | { readonly action: "expire" | "cutoff" }
  | { readonly action: "cancel"; readonly version?: number }
  | { readonly action: "create" | "peekCreate"; readonly event: EventInput; readonly actor: string }
  | { readonly action: "legacy"; readonly event: EventInput; readonly actor: string; readonly closed?: "ended" | "cancelled"; readonly cardId?: string }
  | { readonly action: "edit"; readonly event: EventInput; readonly version: number }
  | { readonly action: "signup"; readonly actor: string; readonly option: string | null; readonly now?: string };

const changedEventSchema = Schema.Struct({ event: eventSnapshotSchema });

const decodeChangedEvent = Schema.decodeUnknownSync(changedEventSchema);

const postedMessageSchema = Schema.Struct({ content: Schema.optional(Schema.String), embeds: Schema.optional(Schema.Array(Schema.Struct({ description: Schema.optional(Schema.String), footer: Schema.optional(Schema.Struct({ text: Schema.String })) }))), allowed_mentions: Schema.optional(Schema.Struct({ users: Schema.optional(Schema.Array(Schema.String)) })) });

test("the SQLite Durable Object keeps one final seat across concurrent RPC calls and promotes the first waiting member", async () => {
  const bundled = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../src", import.meta.url)),
      contents: `
        import { EventObject as BaseEventObject } from "./events-object.ts";
        import { EventStore } from "./events-store.ts";
        export class EventObject extends BaseEventObject {
          constructor(ctx, env) {
            const gate = { wait: null, release: null, started: false };
            super(ctx, { ...env, DB: { prepare(query) {
              const statement = env.DB.prepare(query);
              return { bind(...values) {
                const bound = statement.bind(...values);
                return { first: (...args) => bound.first(...args), all: (...args) => bound.all(...args), async run() {
                  if (query.startsWith("INSERT INTO event_index") && gate.wait) { gate.started = true; await gate.wait; }
                  return bound.run();
                } };
              } };
            } } });
            this.gate = gate;
          }
          failAlarmDelete() {
            const storage = this.ctx.storage;
            const remove = storage.deleteAlarm.bind(storage);
            storage.deleteAlarm = async () => { storage.deleteAlarm = remove; throw new Error("Synthetic alarm deletion failure"); };
          }
          holdIndex() { this.gate.started = false; this.gate.wait = new Promise(resolve => { this.gate.release = resolve; }); }
          releaseIndex() { this.gate.release?.(); this.gate.wait = null; }
          async inspectRemoval() {
            const store = new EventStore(this.ctx.storage.sql);
            return { state: store.deletion(), alarm: await this.ctx.storage.getAlarm(), indexStarted: this.gate.started,
              privateRows: this.ctx.storage.sql.exec("SELECT count(*) AS count FROM event_state").toArray()[0].count,
              receipts: store.postRefs("").length };
          }
          seedLegacy(id, input, actor, now, closed, cardId) {
            const store = new EventStore(this.ctx.storage.sql);
            const result = store.create(id, input, actor, now);
            const snapshot = { ...result.event, createThread: false,
              ...(closed === "cancelled" ? { status: "cancelled" } : {}),
              ...(closed === "ended" ? { endsAt: now } : {}) };
            this.ctx.storage.sql.exec("UPDATE event_state SET snapshot = ?, initial_input = ? WHERE id = 1",
              JSON.stringify(snapshot), JSON.stringify({ ...input, createThread: false }));
            if (cardId) {
              store.savePostRef(\`event:\${id}:card\`, \`\${input.channelId}:\${cardId}\`);
              store.setPostRef("card-controls", "open");
              store.delivered(snapshot.version);
            }
            return store.read();
          }
          expire(now, cutoff) {
            const store = new EventStore(this.ctx.storage.sql);
            this.ctx.storage.sql.exec("UPDATE event_state SET snapshot = ? WHERE id = 1", JSON.stringify({ ...store.read(), [cutoff ? "signupClosesAt" : "endsAt"]: now }));
            return store.read();
          }
        }
        export default {
          async fetch(request, env) {
            const { action, id, ...input } = await request.json();
            const object = env.EVENT_OBJECT.getByName(id);
            if (action === "fail-alarm-delete") { object.failAlarmDelete(); return Response.json({ ok: true }); }
            if (action === "hold-index") { object.holdIndex(); return Response.json({ ok: true }); }
            if (action === "release-index") { object.releaseIndex(); return Response.json({ ok: true }); }
            if (action === "inspect-removal") return Response.json(await object.inspectRemoval());
            if (action === "remove") {
              try { return Response.json(await object.remove(input.version)); } catch { return new Response(null, { status: 503 }); }
            }
            if (action === "legacy") return Response.json(await object.seedLegacy(id, input.event, input.actor, input.now, input.closed, input.cardId));
            if (action === "expire" || action === "cutoff") return Response.json(await object.expire(input.now, action === "cutoff"));
            if (action === "peekCreate") return Response.json(await object.peekCreate(id, input.event, input.actor));
            if (action === "create") return Response.json(await object.create(id, input.event, input.actor, input.now));
            if (action === "signup") return Response.json(await object.signup(input.actor, input.actor, input.option, input.now));
            if (action === "edit") return Response.json(await object.edit(input.event, input.version, input.now));
            if (action === "read") return Response.json(await object.read());
            if (action === "cancel") return Response.json(await object.transition("cancelled", input.now, input.version));
            if (action === "wake") {
              try { await object.wake(); } catch { return new Response(null, { status: 503 }); }
              return Response.json(await object.read());
            }
            return new Response(null, { status: 404 });
          }
        };
      `,
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    external: ["cloudflare:workers"],
    write: false,
  });

  const script = bundled.outputFiles[0]?.text;
  assert.ok(script);
  let message = 0;
  const guild = "200000000000000001";
  const owner = "400000000000000001";
  const bot = "100000000000000001";
  const staffRole = "600000000000000010";
  const botRole = "600000000000000020";
  const attendeeRole = "600000000000000001";
  const memberRoles = new Map<string, string[]>();
  const roleChanges: { readonly member: string; readonly role: string; readonly method: string }[] = [];
  const threads = new Map<string, Set<string>>();
  const archivedThreads = new Set<string>();
  const deletedCards = new Set<string>();
  const patches = new Map<string, unknown[]>();
  const edits = (id: string): readonly unknown[] => patches.get(id) ?? [];

  const roles = [
    { id: guild, name: "everyone", permissions: "0", position: 0, managed: false },
    { id: staffRole, name: "Staff", permissions: String(1n << 28n), position: 10, managed: false },
    { id: botRole, name: "Bot", permissions: String(1n << 28n), position: 20, managed: false },
    { id: attendeeRole, name: "Attendee", permissions: "0", position: 1, managed: false },
  ];

  let interceptPatch: (() => Promise<void>) | null = null;
  const lostReplies = new Set<"Reminder" | "LongReminder" | "CardDelete" | "RoleDelete" | "ThreadDelete" | "ThreadCreate" | "ThreadResource" | "RunReminder" | "MoveNotice">();
  let lostLongReminderReplies = 0;
  let wrongRecoveredParent = false;
  let threadStarts = 0;
  let blockedThreadMessages: string | null = null;
  const messageChannels = new Map<string, string>();
  const posts: ((typeof postedMessageSchema.Type) & { readonly id: string; readonly author?: { readonly id: string } })[] = [];

  const runtime = new Miniflare({
    workers: [{
      config: {
        name: "events-platform-test",
        compatibilityDate: "2026-09-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: script } } },
        exports: { EventObject: { type: "durable-object", storage: "sqlite" } },
        env: {
          EVENT_OBJECT: { type: "durable-object", worker: "events-platform-test", exportName: "EventObject" },
          DB: { type: "d1", name: "events-platform-test" },
          FORM_SECRET: { type: "text", value: "synthetic-events-platform-signing-key" },
          DISCORD_BOT_TOKEN: { type: "text", value: "synthetic-token" },
          DISCORD_GUILD_ID: { type: "text", value: "200000000000000001" },
          PUBLIC_SITE_ORIGIN: { type: "text", value: "https://events.example" },
        },
      },
      dev: { outboundService: { type: "fetcher", handler: async request => {
        const url = new URL(request.url);
        const path = url.pathname;

        if (path === "/api/v10/users/@me") return MiniflareResponse.json({ id: bot });

        if (path === `/api/v10/guilds/${guild}`) return MiniflareResponse.json({ owner_id: owner });
        const rolePath = new RegExp(`/guilds/${guild}/members/(\\d+)/roles/(\\d+)$`, "u").exec(path);

        if (rolePath?.[1] !== undefined && rolePath[2] !== undefined) {
          const member = rolePath[1];
          const role = rolePath[2];
          const current = memberRoles.get(member) ?? [];
          memberRoles.set(member, request.method === "PUT" ? [...new Set([...current, role])] : current.filter(id => id !== role));
          roleChanges.push({ member, role, method: request.method });

          return new MiniflareResponse(null, { status: 204 });
        }

        const memberPath = /\/members\/(\d+)$/u.exec(path);

        if (memberPath?.[1] !== undefined) return MiniflareResponse.json({ user: { id: memberPath[1], username: "Member" }, roles: memberPath[1] === bot ? [botRole] : memberPath[1] === owner ? [staffRole] : memberRoles.get(memberPath[1]) ?? [] });

        if (path === `/api/v10/guilds/${guild}/roles` && request.method === "GET") return MiniflareResponse.json(roles);

        if (path === `/api/v10/guilds/${guild}/roles` && request.method === "POST") {
          const payload = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, permissions: Schema.String }))(await request.json());
          const id = String((BigInt(Date.now()) - 1420070400000n) << 22n);
          roles.push({ id, ...payload, position: 1, managed: false });

          return MiniflareResponse.json({ id });
        }

        if (path.startsWith(`/api/v10/guilds/${guild}/roles/`) && request.method === "DELETE") {
          const index = roles.findIndex(role => path.endsWith(role.id));

          if (index < 0) return new MiniflareResponse(null, { status: 404 });
          roles.splice(index, 1);

          if (lostReplies.delete("RoleDelete")) return new MiniflareResponse(null, { status: 503 });

          return new MiniflareResponse(null, { status: 204 });
        }

        const threadResource = /^\/api\/v10\/channels\/(\d+)$/u.exec(path);

        if (threadResource?.[1] !== undefined && request.method === "GET") {
          return threads.has(threadResource[1]) ? MiniflareResponse.json({ id: threadResource[1], guild_id: guild, parent_id: wrongRecoveredParent ? "300000000000000002" : "300000000000000001", type: 11 }) : new MiniflareResponse(null, { status: 404 });
        }

        if (threadResource?.[1] !== undefined && request.method === "DELETE") {
          if (!threads.has(threadResource[1])) return new MiniflareResponse(null, { status: 404 });
          threads.delete(threadResource[1]);

          if (lostReplies.delete("ThreadResource")) return new MiniflareResponse(null, { status: 503 });

          return new MiniflareResponse(null, { status: 204 });
        }

        const threadMember = /\/channels\/(\d+)\/thread-members\/(\d+)$/u.exec(path);

        if (threadMember?.[1] !== undefined && threadMember[2] !== undefined) {
          const members = threads.get(threadMember[1]);

          if (archivedThreads.has(threadMember[1])) return MiniflareResponse.json({ code: 50083, message: "Thread is archived" }, { status: 400 });

          if (request.method === "PUT") members?.add(threadMember[2]);
          else {
            if (!members?.has(threadMember[2])) return new MiniflareResponse(null, { status: 404 });
            members.delete(threadMember[2]);

            if (lostReplies.delete("ThreadDelete")) return new MiniflareResponse(null, { status: 503 });
          }

          return new MiniflareResponse(null, { status: 204 });
        }

        const threadStart = /\/messages\/(\d+)\/threads$/u.exec(path);

        if (threadStart?.[1] !== undefined) {
          assert.equal(threads.has(threadStart[1]), false, "a source message gets one thread");
          threads.set(threadStart[1], new Set());
          threadStarts++;

          if (lostReplies.delete("ThreadCreate")) return new MiniflareResponse(null, { status: 503 });

          return MiniflareResponse.json({ id: threadStart[1] });
        }

        const card = /\/messages\/(\d+)$/u.exec(path);

        if (card?.[1] !== undefined && request.method === "GET") return MiniflareResponse.json(threads.has(card[1]) ? { id: card[1], thread: { id: card[1] } } : { id: card[1] });

        if (card?.[1] !== undefined && request.method === "DELETE") {
          if (deletedCards.has(card[1])) return new MiniflareResponse(null, { status: 404 });
          deletedCards.add(card[1]);

          if (lostReplies.delete("CardDelete")) return new MiniflareResponse(null, { status: 503 });

 return new MiniflareResponse(null, { status: 204 }); }

        if (request.method === "PATCH") {
          const payload = await request.clone().json();
          const thread = /\/channels\/(\d+)$/u.exec(path)?.[1];

          const target = thread ?? card?.[1];

          if (target !== undefined) patches.set(target, [...edits(target), payload]);

          if (thread !== undefined && threads.has(thread)) {
            const { archived } = Schema.decodeUnknownSync(Schema.Struct({ archived: Schema.optional(Schema.Boolean) }))(payload);

            if (archived === true) archivedThreads.add(thread);

            if (archived === false) archivedThreads.delete(thread);
          }
        }

        const messageChannel = /\/channels\/(\d+)\/messages$/u.exec(path)?.[1];

        if (request.method === "GET" && messageChannel !== undefined) {
          const channelPosts = posts.filter(post => messageChannels.get(post.id) === messageChannel);
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? "50") || 50));
          const after = url.searchParams.get("after");

          if (after !== null && /^\d+$/u.test(after)) {
            return MiniflareResponse.json(channelPosts.filter(post => BigInt(post.id) > BigInt(after)).slice(0, limit).reverse());
          }

          return MiniflareResponse.json(channelPosts.reverse().slice(0, limit));
        }

        const intercept = interceptPatch;

        if (request.method === "PATCH" && intercept !== null) {
          interceptPatch = null;
          await intercept();
        }

        const id = String(900000000000000000n + BigInt(++message));

        if (request.method === "POST") {
          const payload = Schema.decodeUnknownSync(postedMessageSchema)(await request.json());

          if (messageChannel === blockedThreadMessages) return new MiniflareResponse(null, { status: 403 });

          if (messageChannel !== undefined) archivedThreads.delete(messageChannel);

          posts.push({ id, author: { id: bot }, ...payload });

          if (messageChannel !== undefined) messageChannels.set(id, messageChannel);

          if (payload.content?.includes("this run moved to") && lostReplies.delete("MoveNotice")) return new MiniflareResponse(null, { status: 503 });

          if (payload.content?.includes("Dungeon thread reminder starts") && lostReplies.delete("RunReminder")) return new MiniflareResponse(null, { status: 503 });

          if (payload.content?.includes("Reminder test starts") && lostReplies.delete("Reminder")) return new MiniflareResponse(null, { status: 503 });

          if (payload.content?.includes("Full reminder starts") && lostReplies.delete("LongReminder")) {
            lostLongReminderReplies++;

            return new MiniflareResponse(null, { status: 503 });
          }
        }

        return MiniflareResponse.json({ id });
      } } },
    }],
  });

  try {
    const database = await runtime.getD1Database("DB");
    await database.exec("CREATE TABLE event_index (id TEXT PRIMARY KEY, channel_id TEXT, starts_at TEXT, status TEXT, created_at TEXT, ends_at TEXT, publish_at TEXT, indexed_version INTEGER, work_due_at INTEGER); CREATE TABLE members (id TEXT PRIMARY KEY, rank TEXT, left_at TEXT); CREATE TABLE event_calendar_sync (event_id TEXT)");
    const id = "abcdef0123456789";
    const now = new Date().toISOString();

    const event = decodeEventInput({
      title: "Concurrent signup test",
      startsAt: new Date(Date.now() + 86_400_000).toISOString(),
      endsAt: new Date(Date.now() + 90_000_000).toISOString(),
      timeZone: "America/Chicago",
      channelId: "300000000000000001",
      capacity: 1,
      status: "published",
      options: [{ id: "attend", label: "Attend", capacity: null }],
      reminderMinutes: [],
      repeat: null,
    });

    const raw = (action: string, target: string, version?: number) => runtime.dispatchFetch("http://events.local", {
      method: "POST", body: JSON.stringify({ action, id: target, now, version }),
    });

    const call = async (input: PlatformCall, objectId = id) => {
      const response = await runtime.dispatchFetch("http://events.local", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: objectId, now, ...input }),
      });

      assert.equal(response.status, 200);
      const result = await response.json();

      return ["read", "wake", "legacy", "expire", "cutoff"].includes(input.action)
        ? decodeEventSnapshot(result)
        : decodeChangedEvent(result).event;
    };

    const projectionId = "abcdef0000000001";
    await database.prepare("INSERT INTO event_index (id, channel_id, starts_at, status, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(projectionId, event.channelId, event.startsAt, event.status, now).run();
    const initialProjection = await call({ action: "create", event, actor: "400000000000000001" }, projectionId);

    const indexed = async () => Schema.decodeUnknownSync(Schema.Struct({ ends_at: Schema.String, publish_at: Schema.NullOr(Schema.String), indexed_version: Schema.Finite, status: Schema.String }))(await database.prepare("SELECT ends_at, publish_at, indexed_version, status FROM event_index WHERE id = ?").bind(projectionId).first());

    assert.equal((await indexed()).ends_at, initialProjection.endsAt, "creation fills the index before its reply");
    const editedProjection = await call({ action: "edit", event: { ...event, endsAt: new Date(Date.parse(event.endsAt) + 3_600_000).toISOString() }, version: initialProjection.version }, projectionId);
    assert.equal((await indexed()).ends_at, editedProjection.endsAt, "an edit updates the index before its reply");
    assert.equal((await indexed()).indexed_version, editedProjection.version);

    const recovered = await call({ action: "peekCreate", event, actor: "400000000000000001" }, projectionId);

    assert.deepEqual(recovered, editedProjection, "the original request recovers the current event through Worker RPC");
    assert.equal((await indexed()).indexed_version, editedProjection.version);

    const staleCancel = await raw("cancel", projectionId, initialProjection.version);

    assert.deepEqual(await staleCancel.json(), { status: 409, error: "This event changed. Reload it before saving." });
    assert.equal((await indexed()).status, "published");
    assert.equal((await indexed()).indexed_version, editedProjection.version);
    const cancelledProjection = await call({ action: "cancel", version: editedProjection.version }, projectionId);
    const repeatedCancel = await call({ action: "cancel", version: editedProjection.version }, projectionId);

    assert.equal(repeatedCancel.version, cancelledProjection.version);
    assert.equal((await indexed()).status, "cancelled", "cancellation updates the index before its reply");
    assert.equal((await indexed()).indexed_version, cancelledProjection.version);

    await call({ action: "create", event, actor: "400000000000000001" });
    await Promise.all(Array.from({ length: 20 }, (_, index) => call({ action: "signup", actor: String(400000000000000010n + BigInt(index)), option: "attend" })));
    const full = await call({ action: "read" });
    const confirmed = full.attendees.filter(attendee => attendee.status === "confirmed");
    const waiting = full.attendees.filter(attendee => attendee.status === "waiting");
    assert.equal(confirmed.length, 1);
    assert.equal(waiting.length, 19);
    const first = waiting[0];
    const current = confirmed[0];
    assert.ok(first && current);
    const withdrawn = await call({ action: "signup", actor: current.memberId, option: null });
    assert.deepEqual(withdrawn.attendees.filter(attendee => attendee.status === "confirmed").map(attendee => attendee.memberId), [first.memberId]);
    const other = await call({ action: "read" });
    assert.equal(other.attendees.length, 19);
    assert.equal(new Set(other.attendees.map(attendee => attendee.memberId)).size, 19);
    const deadline = Date.now() + 5000;
    let delivered = await call({ action: "read" });

    while (delivered.deliveryStatus !== "posted" && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
      delivered = await call({ action: "read" });
    }

    assert.equal(delivered.deliveryStatus, "posted", "the platform alarm posts the current Discord card");
    assert.ok(message >= 2, "delivery creates and updates the card through the local Discord fake");

    let patchStarted = (): void => {};

    let releasePatch = (): void => {};

    const started = new Promise<void>(resolve => { patchStarted = resolve; });
    const released = new Promise<void>(resolve => { releasePatch = resolve; });
    interceptPatch = async () => { patchStarted(); await released; };

    await call({ action: "signup", actor: "400000000000000080", option: "attend" });
    const inFlight = call({ action: "wake" });
    await started;
    await call({ action: "signup", actor: "400000000000000081", option: "attend" });
    releasePatch();
    await inFlight;
    const raceDeadline = Date.now() + 5000;
    let newest = await call({ action: "read" });

    while (newest.deliveryStatus !== "posted" && Date.now() < raceDeadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
      newest = await call({ action: "read" });
    }

    assert.equal(newest.deliveryStatus, "posted", "a signup during PATCH keeps its near-term alarm");
    assert.ok(newest.attendees.some(attendee => attendee.memberId === "400000000000000081"));

    const reminderId = "abcdef0123456788";
    const reminder = { ...event, title: "Reminder test", startsAt: new Date(Date.now() + 1_800_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString(), reminderMinutes: [60] };
    await call({ action: "create", event: reminder, actor: "400000000000000001" }, reminderId);
    lostReplies.add("Reminder");
    const lost = await raw("wake", reminderId);
    assert.equal(lost.status, 503, "a lost delivery result remains retryable");
    await call({ action: "wake" }, reminderId);
    await call({ action: "wake" }, reminderId);
    assert.equal(posts.filter(post => post.content?.includes("Reminder test starts")).length, 1, "retry recovers the posted reminder marker");

    const longReminderId = "bbcdef0123456789";
    const ending = " COMPLETE-END";
    const longMessage = "R".repeat(1000 - ending.length) + ending;
    const fullReminder = { ...reminder, title: "Full reminder", capacity: null, reminderMessage: longMessage, reminderMinutes: [] };
    await call({ action: "create", event: fullReminder, actor: owner }, longReminderId);

    for (let index = 0; index < 50; index++) await call({ action: "signup", actor: String(400000000000001000n + BigInt(index)), option: "attend" }, longReminderId);
    const fullSnapshot = await call({ action: "read" }, longReminderId);
    lostReplies.add("LongReminder");
    await call({ action: "edit", event: { ...fullReminder, reminderMinutes: [60] }, version: fullSnapshot.version }, longReminderId);
    const lostLongReminder = await raw("wake", longReminderId);
    assert.ok([200, 503].includes(lostLongReminder.status), "the alarm or the explicit wake can receive the injected failure");
    await call({ action: "wake" }, longReminderId);
    assert.equal(lostLongReminderReplies, 1, "the provider applied one post whose successful reply was lost");
    const fullPosts = posts.filter(post => post.embeds?.[0]?.description === longMessage);
    assert.equal(fullPosts.length, 1, "a full-length reminder recovers without a second post");
    assert.equal(fullPosts[0]?.allowed_mentions?.users?.length, 50);
    const fullStart = Math.floor(Date.parse(fullReminder.startsAt) / 1000);

    assert.ok(fullPosts[0]?.content?.includes(`starts <t:${fullStart}:R>, at <t:${fullStart}:t> your time (`), "the event timestamp remains complete");
    assert.ok((fullPosts[0]?.content?.length ?? 2001) <= 2000);

    const cancelledId = "abcdef0123456787";
    const beforeCancel = posts.length;
    await call({ action: "create", event: { ...reminder, title: "Cancelled reminder" }, actor: "400000000000000001" }, cancelledId);
    await call({ action: "cancel" }, cancelledId);
    await call({ action: "wake" }, cancelledId);
    assert.equal(posts.length, beforeCancel, "cancellation before delivery sends no card or reminder");

    const scheduledId = "abcdef0123456786";
    const scheduledPosts = posts.length;
    await call({ action: "create", event: { ...event, publishAt: new Date(Date.now() + 3_600_000).toISOString() }, actor: owner }, scheduledId);
    await call({ action: "wake" }, scheduledId);
    assert.equal(posts.length, scheduledPosts, "a scheduled publication creates no early Discord card");

    const earlyRead = await call({ action: "read" }, scheduledId);
    const laterAt = new Date(Date.now() + 1_800_000).toISOString();
    const postMoved = await call({ action: "edit", event: { ...event, publishAt: laterAt }, version: earlyRead.version }, scheduledId);
    assert.equal(postMoved.publishAt, laterAt);
    await call({ action: "wake" }, scheduledId);
    assert.equal(posts.length, scheduledPosts, "a new post time in the future still posts nothing");
    const dueAt = new Date(Date.now() - 1_000).toISOString();
    const postDue = await call({ action: "edit", event: { ...event, publishAt: dueAt }, version: postMoved.version }, scheduledId);
    assert.equal(postDue.publishAt, dueAt);
    const heldRead = await call({ action: "wake" }, scheduledId);
    assert.equal(heldRead.deliveryStatus, "posted", "a wake after the post time posts the card");
    assert.equal(posts.length, scheduledPosts + 1, "exactly one card is posted, whether the alarm or the wake found it first");
    await call({ action: "wake" }, scheduledId);
    assert.equal(posts.length, scheduledPosts + 1, "another wake posts no second card");
    const heldSignup = await call({ action: "signup", actor: "400000000000000081", option: "attend", now: new Date().toISOString() }, scheduledId);
    assert.equal(heldSignup.attendees.length, 1, "signups are open once the card is posted");

    const lateEditReply = await runtime.dispatchFetch("http://events.local", { method: "POST", body: JSON.stringify({ action: "edit", id: scheduledId, now, event: { ...event, publishAt: new Date(Date.now() + 3_600_000).toISOString() }, version: heldSignup.version }) });
    assert.deepEqual(await lateEditReply.json(), { error: "The post time cannot change after the event card was sent.", status: 409 }, "the post time is fixed once the card is posted");

    const dungeon = decodeEventInput({ ...event, kind: "dungeon", capacity: 5, options: dungeonOptions });
    const dungeonId = "fedcba0123456789";
    await call({ action: "create", event: dungeon, actor: owner }, dungeonId);
    const beforeThreads = threadStarts;
    const beforeCards = posts.length;
    lostReplies.add("ThreadCreate");
    const lostCreate = await raw("wake", dungeonId);
    assert.equal(lostCreate.status, 503);
    await Promise.all([call({ action: "wake" }, dungeonId), call({ action: "wake" }, dungeonId)]);
    assert.equal(threadStarts, beforeThreads + 1, "a lost create reply recovers the source thread");
    assert.equal(posts.length, beforeCards + 1, "one run has one signup card");
    const dungeonThread = posts.at(-1)?.id;
    assert.ok(dungeonThread);
    const tank = "400000000000000071";
    const waitingTank = "400000000000000072";
    await call({ action: "signup", actor: tank, option: "tank" }, dungeonId);
    const waitingSignup = await call({ action: "signup", actor: waitingTank, option: "tank" }, dungeonId);
    assert.equal(waitingSignup.attendees.find(person => person.memberId === waitingTank)?.status, "waiting");
    await call({ action: "wake" }, dungeonId);
    assert.deepEqual(threads.get(dungeonThread), new Set([tank, waitingTank]));
    await call({ action: "signup", actor: waitingTank, option: "dps" }, dungeonId);
    await call({ action: "wake" }, dungeonId);
    assert.equal(threadStarts, beforeThreads + 1, "a role change keeps the same thread");
    const idlePatches = edits(dungeonThread).length;
    await call({ action: "wake" }, dungeonId);
    assert.equal(edits(dungeonThread).length, idlePatches, "an unchanged run makes no thread update");
    archivedThreads.add(dungeonThread);
    await call({ action: "signup", actor: tank, option: null }, dungeonId);
    lostReplies.add("ThreadDelete");
    const lostArchivedDelete = await raw("wake", dungeonId);
    assert.equal(lostArchivedDelete.status, 503);
    archivedThreads.add(dungeonThread);
    await call({ action: "wake" }, dungeonId);
    assert.deepEqual(threads.get(dungeonThread), new Set([waitingTank]));
    assert.equal(archivedThreads.has(dungeonThread), false, "withdrawal reopens an idle active thread");
    archivedThreads.add(dungeonThread);
    await call({ action: "cancel" }, dungeonId);
    await call({ action: "wake" }, dungeonId);
    assert.equal(threads.get(dungeonThread)?.size, 0);
    assert.deepEqual(edits(dungeonThread).at(-1), { archived: true, locked: true });
    const closedPatches = edits(dungeonThread).length;
    await call({ action: "wake" }, dungeonId);
    assert.equal(edits(dungeonThread).length, closedPatches, "a closed run stays closed on another wake");

    const battleground = decodeEventInput({ ...event, kind: "battleground", capacity: 1, options: [{ id: "player", label: "Player", capacity: null }] });
    const battlegroundId = "badcba0123456787";
    const pvpThreads = threadStarts;
    const pvpCards = posts.length;
    await call({ action: "create", event: battleground, actor: owner }, battlegroundId);
    await call({ action: "wake" }, battlegroundId);
    const pvpThread = posts.at(-1)?.id;
    assert.ok(pvpThread);
    await call({ action: "signup", actor: tank, option: "player" }, battlegroundId);
    await call({ action: "signup", actor: waitingTank, option: "player" }, battlegroundId);
    await call({ action: "wake" }, battlegroundId);
    await call({ action: "wake" }, battlegroundId);
    assert.deepEqual(threads.get(pvpThread), new Set([tank, waitingTank]));
    assert.equal(threadStarts, pvpThreads + 1);
    assert.equal(posts.length, pvpCards + 1);
    await call({ action: "cancel" }, battlegroundId);
    await call({ action: "wake" }, battlegroundId);
    assert.equal(threads.get(pvpThread)?.size, 0);
    assert.deepEqual(edits(pvpThread).at(-1), { archived: true, locked: true });

    const runReminderId = "dabdcba0123456789";
    const runReminder = decodeEventInput({ ...dungeon, title: "Dungeon thread reminder", startsAt: reminder.startsAt, endsAt: reminder.endsAt, reminderMinutes: [] });
    await call({ action: "create", event: runReminder, actor: owner }, runReminderId);
    await call({ action: "wake" }, runReminderId);
    const runReminderThread = posts.at(-1)?.id;
    assert.ok(runReminderThread);
    await call({ action: "signup", actor: tank, option: "tank" }, runReminderId);
    await call({ action: "signup", actor: waitingTank, option: "tank" }, runReminderId);
    await call({ action: "wake" }, runReminderId);
    const runBeforeReminder = await call({ action: "read" }, runReminderId);
    await call({ action: "edit", event: { ...runReminder, reminderMinutes: [30] }, version: runBeforeReminder.version }, runReminderId);
    archivedThreads.add(runReminderThread);
    blockedThreadMessages = runReminderThread;
    const failedThreadReminder = await raw("wake", runReminderId);
    assert.equal(failedThreadReminder.status, 503, "a thread failure remains retryable instead of sending to #lfg");
    assert.equal(posts.filter(post => post.content?.includes("Dungeon thread reminder starts")).length, 0);
    blockedThreadMessages = null;
    lostReplies.add("RunReminder");
    const lostRunReminder = await raw("wake", runReminderId);
    assert.equal(lostRunReminder.status, 503, "a lost thread reminder reply remains retryable");
    await call({ action: "wake" }, runReminderId);
    await call({ action: "wake" }, runReminderId);
    const dungeonReminders = posts.filter(post => post.content?.includes("Dungeon thread reminder starts"));
    assert.equal(dungeonReminders.length, 1, "thread history recovers one reminder after a lost reply");
    assert.equal(messageChannels.get(dungeonReminders[0]?.id ?? ""), runReminderThread, "dungeon reminders post only in the run thread");
    assert.deepEqual(dungeonReminders[0]?.allowed_mentions?.users, [tank], "only confirmed dungeon players are mentioned");
    assert.equal(archivedThreads.has(runReminderThread), false, "the reminder opens an archived active thread");

    const missingThreadReminderId = "dabdcba0123456788";
    const missingThreadReminder = decodeEventInput({ ...runReminder, title: "Missing thread reminder", reminderMinutes: [30] });
    await call({ action: "create", event: missingThreadReminder, actor: owner }, missingThreadReminderId);
    lostReplies.add("ThreadCreate");
    const missingThreadSend = await raw("wake", missingThreadReminderId);
    assert.equal(missingThreadSend.status, 503);
    assert.equal(posts.filter(post => post.content?.includes("Missing thread reminder starts")).length, 0, "a missing thread never sends a reminder in #lfg");
    const missingThreadCard = posts.at(-1)?.id;
    assert.ok(missingThreadCard);
    await call({ action: "wake" }, missingThreadReminderId);
    const recoveredThreadReminder = posts.find(post => post.content?.includes("Missing thread reminder starts"));
    assert.ok(recoveredThreadReminder);
    assert.equal(messageChannels.get(recoveredThreadReminder.id), missingThreadCard, "the reminder uses the recovered source thread");

    const pvpReminderId = "badbcba0123456789";
    const pvpReminder = decodeEventInput({ ...battleground, title: "Battleground thread reminder", startsAt: reminder.startsAt, endsAt: reminder.endsAt, reminderMinutes: [] });
    await call({ action: "create", event: pvpReminder, actor: owner }, pvpReminderId);
    await call({ action: "wake" }, pvpReminderId);
    const pvpReminderThread = posts.at(-1)?.id;
    assert.ok(pvpReminderThread);
    await call({ action: "signup", actor: tank, option: "player" }, pvpReminderId);
    await call({ action: "signup", actor: waitingTank, option: "player" }, pvpReminderId);
    await call({ action: "wake" }, pvpReminderId);
    const pvpBeforeReminder = await call({ action: "read" }, pvpReminderId);
    await call({ action: "edit", event: { ...pvpReminder, reminderMinutes: [30] }, version: pvpBeforeReminder.version }, pvpReminderId);
    archivedThreads.add(pvpReminderThread);
    await call({ action: "wake" }, pvpReminderId);
    await call({ action: "wake" }, pvpReminderId);
    const pvpReminders = posts.filter(post => post.content?.includes("Battleground thread reminder starts"));
    assert.equal(pvpReminders.length, 1);
    assert.equal(messageChannels.get(pvpReminders[0]?.id ?? ""), pvpReminderThread, "battleground reminders post only in the run thread");
    assert.deepEqual(pvpReminders[0]?.allowed_mentions?.users, [tank], "waiting battleground players are not mentioned");
    assert.equal(archivedThreads.has(pvpReminderThread), false);

    const movedId = "dabdcba0123456711";
    const moved = decodeEventInput({ ...dungeon, title: "Moved run", startsAt: reminder.startsAt, endsAt: reminder.endsAt, reminderMinutes: [] });
    await call({ action: "create", event: moved, actor: owner }, movedId);
    await call({ action: "wake" }, movedId);
    const movedThread = posts.at(-1)?.id;
    assert.ok(movedThread);
    await call({ action: "signup", actor: tank, option: "tank" }, movedId);
    await call({ action: "signup", actor: waitingTank, option: "tank" }, movedId);
    await call({ action: "wake" }, movedId);
    const movedNotices = () => posts.filter(post => post.content?.includes("this run moved to"));
    assert.equal(movedNotices().length, 0, "the first delivery only records the start");
    const movedStart = new Date(Date.now() + 7_200_000);
    const movedBefore = await call({ action: "read" }, movedId);
    await call({ action: "edit", event: { ...moved, startsAt: movedStart.toISOString(), endsAt: new Date(movedStart.getTime() + 3_600_000).toISOString() }, version: movedBefore.version }, movedId);
    await call({ action: "wake" }, movedId);
    await call({ action: "wake" }, movedId);
    assert.equal(movedNotices().length, 1, "two passes after one move post one notice");
    const notice = movedNotices()[0];
    assert.equal(messageChannels.get(notice?.id ?? ""), movedThread, "the notice goes to the run thread");
    assert.ok(notice?.content?.includes(`<t:${Math.floor(movedStart.getTime() / 1000)}:F>`), "the notice has the Discord timestamp");
    assert.match(notice?.content ?? "", /organizer time: \w{3}, \w{3} \d+, \d+:\d{2}\s?[AP]M C[SD]T/u);
    assert.deepEqual(notice?.allowed_mentions?.users, [tank], "only confirmed attendees are mentioned");

    const movedAgain = await call({ action: "read" }, movedId);
    await call({ action: "edit", event: { ...moved, title: "Moved run renamed", startsAt: movedStart.toISOString(), endsAt: new Date(movedStart.getTime() + 3_600_000).toISOString() }, version: movedAgain.version }, movedId);
    await call({ action: "wake" }, movedId);
    assert.equal(movedNotices().length, 1, "a change that keeps the start posts no notice");
    const movedLater = new Date(movedStart.getTime() + 3_600_000);
    const movedLast = await call({ action: "read" }, movedId);
    await call({ action: "edit", event: { ...moved, title: "Moved run renamed", startsAt: movedLater.toISOString(), endsAt: new Date(movedLater.getTime() + 3_600_000).toISOString() }, version: movedLast.version }, movedId);
    await call({ action: "wake" }, movedId);
    assert.equal(movedNotices().length, 2, "a second move posts a second notice");

    const retryId = "dabdcba0123456722";
    const retryRun = decodeEventInput({ ...dungeon, title: "Retry move run", startsAt: reminder.startsAt, endsAt: reminder.endsAt, reminderMinutes: [] });
    await call({ action: "create", event: retryRun, actor: owner }, retryId);
    await call({ action: "wake" }, retryId);
    await call({ action: "signup", actor: tank, option: "tank" }, retryId);
    await call({ action: "wake" }, retryId);
    const noticesBefore = movedNotices().length;
    const retryStart = new Date(Date.now() + 10_800_000);
    const retryEnd = new Date(retryStart.getTime() + 3_600_000);
    const retryRead = await call({ action: "read" }, retryId);
    await call({ action: "edit", event: { ...retryRun, startsAt: retryStart.toISOString(), endsAt: retryEnd.toISOString() }, version: retryRead.version }, retryId);
    lostReplies.add("MoveNotice");
    await call({ action: "wake" }, retryId);
    assert.equal(movedNotices().length, noticesBefore + 1, "the notice was posted and the reply was lost");
    const retryAgain = await call({ action: "read" }, retryId);
    await call({ action: "edit", event: { ...retryRun, title: "Retry move run renamed", startsAt: retryStart.toISOString(), endsAt: retryEnd.toISOString() }, version: retryAgain.version }, retryId);
    await call({ action: "wake" }, retryId);
    await call({ action: "wake" }, retryId);
    assert.equal(movedNotices().length, noticesBefore + 1, "an edit at a new version after the lost reply posts no second notice");

    const blockedId = "dabdcba0123456733";
    const blockedRun = decodeEventInput({ ...dungeon, title: "Blocked move run", startsAt: reminder.startsAt, endsAt: reminder.endsAt, reminderMinutes: [] });
    await call({ action: "create", event: blockedRun, actor: owner }, blockedId);
    await call({ action: "wake" }, blockedId);
    const blockedThread = posts.at(-1)?.id;
    assert.ok(blockedThread);
    await call({ action: "signup", actor: tank, option: "tank" }, blockedId);
    await call({ action: "wake" }, blockedId);
    const blockedStart = new Date(Date.now() + 14_400_000);
    const blockedRead = await call({ action: "read" }, blockedId);
    await call({ action: "edit", event: { ...blockedRun, startsAt: blockedStart.toISOString(), endsAt: new Date(blockedStart.getTime() + 3_600_000).toISOString() }, version: blockedRead.version }, blockedId);
    const noticesBlocked = movedNotices().length;
    blockedThreadMessages = blockedThread;
    await call({ action: "wake" }, blockedId);
    blockedThreadMessages = null;
    await call({ action: "wake" }, blockedId);
    await call({ action: "wake" }, blockedId);
    assert.equal(movedNotices().length, noticesBlocked, "no notice is posted after the permanent failure, also when the thread opens again");

    const legacyDungeon = "fedcba0123456788";
    const oldCard = String(900000000000000000n + BigInt(++message));
    posts.push({ id: oldCard });
    messageChannels.set(oldCard, event.channelId);
    await call({ action: "legacy", event: dungeon, actor: owner, cardId: oldCard }, legacyDungeon);
    const beforeLegacyThreads = threadStarts;
    const readsBefore = threads.size;
    assert.equal((await call({ action: "read" }, legacyDungeon)).createThread, true);
    assert.equal(threads.size, readsBefore, "reads do not open a thread");
    await call({ action: "wake" }, legacyDungeon);
    const oldCards = posts.length;
    assert.equal(threadStarts, beforeLegacyThreads + 1, "the next wake opens a thread for an old active run");
    assert.ok(threads.has(oldCard), "the thread attaches to the old posted signup card");
    await call({ action: "signup", actor: tank, option: "tank" }, legacyDungeon);
    await call({ action: "wake" }, legacyDungeon);
    assert.ok(threads.get(oldCard)?.has(tank));
    archivedThreads.add(oldCard);
    await call({ action: "expire" }, legacyDungeon);
    await call({ action: "wake" }, legacyDungeon);
    assert.equal(threads.get(oldCard)?.size, 0);
    assert.deepEqual(edits(oldCard).at(-1), { archived: true, locked: true });
    assert.equal(posts.length, oldCards, "backfill and end keep the original card");
    const closedThreads = threadStarts;

    for (const [index, closed] of ["ended", "cancelled"].entries()) {
      const closedId = `fedcba012345678${index + 6}`;
      assert.ok(closed === "ended" || closed === "cancelled");
      await call({ action: "legacy", event: dungeon, actor: owner, closed }, closedId);
      await call({ action: "wake" }, closedId);
    }

    assert.equal(threadStarts, closedThreads, "old ended and cancelled runs do not open threads");

    const roleEvent1 = "abcdef0123456785";
    const roleEvent2 = "abcdef0123456784";
    const attendee = "400000000000000090";
    const roleInput = { ...event, capacity: null, attendeeRole: { mode: "existing", roleId: attendeeRole }, createThread: true } as const;
    await call({ action: "create", event: roleInput, actor: owner }, roleEvent1);
    await call({ action: "create", event: roleInput, actor: owner }, roleEvent2);
    await call({ action: "signup", actor: attendee, option: "attend" }, roleEvent1);
    await call({ action: "signup", actor: attendee, option: "attend" }, roleEvent2);
    await Promise.all([call({ action: "wake" }, roleEvent1), call({ action: "wake" }, roleEvent2)]);
    assert.ok(memberRoles.get(attendee)?.includes(attendeeRole));
    assert.equal(roleChanges.filter(change => change.member === attendee && change.method === "PUT").length, 1, "two event objects share one role coordinator");
    assert.equal([...threads.values()].filter(members => members.has(attendee)).length, 2, "confirmed members join both event threads");
    await call({ action: "signup", actor: attendee, option: null }, roleEvent1);
    lostReplies.add("ThreadDelete");
    const lostThread = await raw("wake", roleEvent1);
    assert.equal(lostThread.status, 503);
    await call({ action: "wake" }, roleEvent1);
    assert.ok(memberRoles.get(attendee)?.includes(attendeeRole), "withdrawing one event preserves a role claimed by another");
    assert.equal([...threads.values()].filter(members => members.has(attendee)).length, 1);
    await call({ action: "signup", actor: attendee, option: null }, roleEvent2);
    await call({ action: "wake" }, roleEvent2);
    assert.equal(memberRoles.get(attendee)?.includes(attendeeRole), false);
    assert.equal([...threads.values()].filter(members => members.has(attendee)).length, 0);
    memberRoles.set(attendee, [attendeeRole]);
    await call({ action: "signup", actor: attendee, option: "attend" }, roleEvent1);
    await call({ action: "wake" }, roleEvent1);
    const optionalThread = [...threads].find(([, members]) => members.has(attendee))?.[0];
    assert.ok(optionalThread);
    archivedThreads.add(optionalThread);
    const optionalEvent = await call({ action: "read" }, roleEvent1);
    await call({ action: "edit", event: { ...roleInput, createThread: false }, version: optionalEvent.version }, roleEvent1);
    await call({ action: "wake" }, roleEvent1);
    assert.equal(threads.get(optionalThread)?.size, 0, "turning off a general event thread removes its members after auto-archive");
    assert.deepEqual(edits(optionalThread).at(-1), { archived: true, locked: true });
    await call({ action: "signup", actor: attendee, option: null }, roleEvent1);
    await call({ action: "wake" }, roleEvent1);
    assert.ok(memberRoles.get(attendee)?.includes(attendeeRole), "a manual grant between signup cycles is preserved");

    const cleanupId = "abcdef0123456783";
    const cleanupMember = "400000000000000092";
    const beforeCleanup = posts.length;
    await call({ action: "create", event: { ...roleInput, autoDelete: true }, actor: owner }, cleanupId);
    await call({ action: "signup", actor: cleanupMember, option: "attend" }, cleanupId);
    await call({ action: "wake" }, cleanupId);
    const cleanupMessage = posts[beforeCleanup];
    assert.ok(cleanupMessage);
    await call({ action: "cancel" }, cleanupId);
    lostReplies.add("CardDelete");
    const lostCleanup = await raw("wake", cleanupId);
    assert.equal(lostCleanup.status, 503);
    assert.ok(memberRoles.get(cleanupMember)?.includes(attendeeRole), "the lost card reply interrupts attendance cleanup");
    await call({ action: "wake" }, cleanupId);
    await call({ action: "wake" }, cleanupId);
    assert.ok(deletedCards.has(cleanupMessage.id), "cleanup removes only the saved event card");
    assert.equal(memberRoles.get(cleanupMember)?.includes(attendeeRole), false, "a confirmed missing card does not block role removal");
    assert.equal([...threads.values()].some(members => members.has(cleanupMember)), false);
    assert.equal((await call({ action: "read" }, cleanupId)).status, "cancelled", "cleanup keeps event history");

    const cutoffId = "abcdef0123456782";
    const cutoffChannel = "300000000000000099";
    await call({ action: "create", event: { ...event, channelId: cutoffChannel, signupClosesAt: new Date(Date.now() + 60_000).toISOString() }, actor: owner }, cutoffId);
    await call({ action: "wake" }, cutoffId);
    const cutoffCard = posts.find(post => messageChannels.get(post.id) === cutoffChannel);
    assert.ok(cutoffCard);
    await call({ action: "cutoff" }, cutoffId);
    await call({ action: "wake" }, cutoffId);
    const controls = Schema.decodeUnknownSync(Schema.Struct({ components: Schema.Array(Schema.Struct({ components: Schema.Array(Schema.Struct({ disabled: Schema.Boolean })) })) }))(edits(cutoffCard.id).at(-1));
    assert.ok(controls.components.every(row => row.components.every(button => button.disabled)), "cutoff refreshes controls without a signup or edit");

    const temporaryId = "abcdef0123456781";
    const temporaryMember = "400000000000000091";
    await call({ action: "create", event: { ...event, attendeeRole: { mode: "temporary" } }, actor: owner }, temporaryId);
    await call({ action: "signup", actor: temporaryMember, option: "attend" }, temporaryId);
    await call({ action: "wake" }, temporaryId);
    await call({ action: "wake" }, temporaryId);
    const temporary = roles.filter(role => role.name === `tiger-event-${temporaryId}`);
    assert.equal(temporary.length, 1, "temporary role creation is stable across retries");
    const temporaryRoleId = temporary[0]?.id;
    assert.ok(temporaryRoleId);
    assert.ok(memberRoles.get(temporaryMember)?.includes(temporaryRoleId));
    await call({ action: "cancel" }, temporaryId);
    lostReplies.add("RoleDelete");
    const lostRole = await raw("wake", temporaryId);
    assert.equal(lostRole.status, 503);
    await call({ action: "wake" }, temporaryId);
    assert.equal(roles.some(role => role.id === temporaryRoleId), false, "cancellation removes the temporary role after releasing its claims");
    assert.equal(memberRoles.get(temporaryMember)?.includes(temporaryRoleId), false);

    const changedRoleEvent = "abcdef0123456780";
    await call({ action: "create", event: { ...event, attendeeRole: { mode: "temporary" } }, actor: owner }, changedRoleEvent);
    await call({ action: "signup", actor: temporaryMember, option: "attend" }, changedRoleEvent);
    await call({ action: "wake" }, changedRoleEvent);
    const changedRole = roles.find(role => role.name === `tiger-event-${changedRoleEvent}`);
    assert.ok(changedRole);
    changedRole.name = "Manually changed role";
    const changedSnapshot = await call({ action: "read" }, changedRoleEvent);
    await call({ action: "edit", event: { ...event, attendeeRole: { mode: "none" } }, version: changedSnapshot.version }, changedRoleEvent);
    await call({ action: "wake" }, changedRoleEvent);
    assert.ok(roles.some(role => role.id === changedRole.id), "cleanup preserves a temporary role that staff changed");
    assert.equal(memberRoles.get(temporaryMember)?.includes(changedRole.id), false, "disabling attendee roles removes the event claim while preserving the changed role");

    const retainedRoleEvent = "bbcdef0123456780";
    await call({ action: "create", event: { ...event, attendeeRole: { mode: "temporary" } }, actor: owner }, retainedRoleEvent);
    await call({ action: "signup", actor: temporaryMember, option: "attend" }, retainedRoleEvent);
    await call({ action: "wake" }, retainedRoleEvent);
    const retainedRole = roles.find(role => role.name === `tiger-event-${retainedRoleEvent}`);
    assert.ok(retainedRole);
    const retainedSnapshot = await call({ action: "read" }, retainedRoleEvent);
    await call({ action: "edit", event: { ...event, attendeeRole: { mode: "existing", roleId: retainedRole.id } }, version: retainedSnapshot.version }, retainedRoleEvent);
    await call({ action: "wake" }, retainedRoleEvent);
    assert.ok(roles.some(role => role.id === retainedRole.id), "selecting the same role as an existing role transfers its ownership");
    await call({ action: "cancel" }, retainedRoleEvent);
    await call({ action: "wake" }, retainedRoleEvent);
    assert.ok(roles.some(role => role.id === retainedRole.id), "cancelling the event does not delete the existing role");
    assert.equal(memberRoles.get(temporaryMember)?.includes(retainedRole.id), false);


    const removalState = Schema.Struct({ state: Schema.NullOr(Schema.Literals(["pending", "complete"])), alarm: Schema.NullOr(Schema.Finite), indexStarted: Schema.Boolean, privateRows: Schema.Finite, receipts: Schema.Finite });
    const deletingId = "ddddddddddddddd1";
    const deletingInput = decodeEventInput({ ...event, kind: "battleground", options: [{ id: "player", label: "Player", capacity: null }], reminderMinutes: [] });
    await call({ action: "create", event: deletingInput, actor: owner }, deletingId);
    await call({ action: "signup", actor: owner, option: "player" }, deletingId);
    await call({ action: "wake" }, deletingId);
    const deletionCard = posts.at(-1)?.id;
    assert.ok(deletionCard);
    const cancelledRun = await call({ action: "cancel" }, deletingId);
    lostReplies.add("ThreadResource");
    assert.equal((await raw("remove", deletingId, cancelledRun.version)).status, 503);
    const pendingRemoval = Schema.decodeUnknownSync(removalState)(await (await raw("inspect-removal", deletingId)).json());
    assert.equal(pendingRemoval.state, "pending");
    assert.ok(pendingRemoval.alarm !== null, "pending cleanup keeps a durable watchdog even after index removal");
    assert.ok(pendingRemoval.receipts > 0, "a lost cleanup reply retains the receipt for retry");
    assert.equal(await (await raw("read", deletingId)).json(), null, "pending private data is hidden from ordinary reads");
    assert.equal(await database.prepare("SELECT id FROM event_index WHERE id = ?").bind(deletingId).first(), null);
    lostReplies.add("CardDelete");
    assert.equal((await raw("wake", deletingId)).status, 503);
    assert.equal((await raw("wake", deletingId)).status, 200);
    const completedRemoval = Schema.decodeUnknownSync(removalState)(await (await raw("inspect-removal", deletingId)).json());
    assert.deepEqual({ state: completedRemoval.state, alarm: completedRemoval.alarm, privateRows: completedRemoval.privateRows, receipts: completedRemoval.receipts }, { state: "complete", alarm: null, privateRows: 0, receipts: 0 });
    assert.equal(threads.has(deletionCard), false);
    assert.equal(deletedCards.has(deletionCard), true);
    assert.deepEqual(await (await raw("remove", deletingId, cancelledRun.version)).json(), { removed: true });
    const staleCreate = await runtime.dispatchFetch("http://events.local", { method: "POST", body: JSON.stringify({ action: "create", id: deletingId, now, event: deletingInput, actor: owner }) });
    assert.equal(Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Finite }))(await staleCreate.json()).status, 410);
    assert.equal(await database.prepare("SELECT id FROM event_index WHERE id = ?").bind(deletingId).first(), null);

    const lostThreadId = "ddddddddddddddd4";
    await call({ action: "create", event: deletingInput, actor: owner }, lostThreadId);
    lostReplies.add("ThreadCreate");
    assert.equal((await raw("wake", lostThreadId)).status, 503);
    const lostThreadCard = posts.at(-1)?.id;
    assert.ok(lostThreadCard);
    assert.equal(threads.has(lostThreadCard), true);
    deletedCards.add(lostThreadCard);
    const lostThreadCancelled = await call({ action: "cancel" }, lostThreadId);
    wrongRecoveredParent = true;
    assert.equal((await raw("remove", lostThreadId, lostThreadCancelled.version)).status, 503);
    assert.equal(threads.has(lostThreadCard), true, "a recovered thread in the wrong parent is never deleted");
    wrongRecoveredParent = false;
    assert.equal((await raw("remove", lostThreadId, lostThreadCancelled.version)).status, 200);
    assert.equal(threads.has(lostThreadCard), false, "the source message ID recovers an orphan thread even if the card is gone");

    const alarmFailureId = "ddddddddddddddd3";
    await call({ action: "create", event: deletingInput, actor: owner }, alarmFailureId);
    const alarmCancelled = await call({ action: "cancel" }, alarmFailureId);
    await raw("fail-alarm-delete", alarmFailureId);
    assert.equal((await raw("remove", alarmFailureId, alarmCancelled.version)).status, 503);
    const alarmFailure = Schema.decodeUnknownSync(removalState)(await (await raw("inspect-removal", alarmFailureId)).json());

    assert.equal(alarmFailure.state, "complete", "a final alarm failure cannot strand a private pending snapshot");
    assert.equal(alarmFailure.privateRows, 0);
    assert.equal(alarmFailure.receipts, 0);
    assert.equal(await (await raw("read", alarmFailureId)).json(), null);
    assert.deepEqual(await (await raw("remove", alarmFailureId, alarmCancelled.version)).json(), { removed: true });

    const racingId = "ddddddddddddddd2";
    await call({ action: "create", event: deletingInput, actor: owner }, racingId);
    await raw("hold-index", racingId);
    const racingCancel = raw("cancel", racingId);

    for (let attempt = 0; attempt < 100; attempt++) {
      if (Schema.decodeUnknownSync(removalState)(await (await raw("inspect-removal", racingId)).json()).indexStarted) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }

    assert.equal(Schema.decodeUnknownSync(removalState)(await (await raw("inspect-removal", racingId)).json()).indexStarted, true);
    let removalFinished = false;

    const racingRemoval = raw("remove", racingId, 2).then(response => { removalFinished = true;

      return response; });

    for (let attempt = 0; attempt < 100; attempt++) {
      if (Schema.decodeUnknownSync(removalState)(await (await raw("inspect-removal", racingId)).json()).state === "pending") break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }

    assert.equal(removalFinished, false, "deletion waits for the in-flight index update");
    await raw("release-index", racingId);
    await racingCancel;
    assert.equal((await racingRemoval).status, 200);
    assert.equal(await database.prepare("SELECT id FROM event_index WHERE id = ?").bind(racingId).first(), null, "the old transition cannot restore the deleted index");


  } finally {
    await runtime.dispose();
  }
});
