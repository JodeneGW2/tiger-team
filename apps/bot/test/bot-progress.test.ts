import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { AGENT_TOOLS } from "../src/agent-tool-registry.ts";
import * as Effect from "effect/Effect";
import { PROGRESS_AFTER_MS, PROGRESS_EDIT_GAP_MS, progressAfterMs, progressReporter, toolLine, withProgress } from "../src/bot-progress.ts";
import { runPure } from "./run-effect.ts";

function reporter(state: { messageId?: string | null; text?: string | null; afterMs?: number } = {}, failures: { post?: number; edit?: number } = {}) {
  const log: string[] = [];
  const last: Record<"line", string | null> = { line: null };
  const seen: Record<"id", string | null> = { id: state.messageId ?? null };
  let postFailures = failures.post ?? 0;
  let editFailures = failures.edit ?? 0;

  const value = progressReporter({
    currentLine: Effect.sync(() => last.line),
    post: text => Effect.suspend(() => {
      log.push(`post ${text}`);

      if (postFailures-- > 0) return Effect.fail(new Error("Discord is down"));
      seen.id = "message-1";

      return Effect.succeed("message-1");
    }),
    edit: (messageId, text) => Effect.suspend(() => {
      log.push(`edit ${messageId} ${text}`);

      return editFailures-- > 0 ? Effect.fail(new Error("Discord is down")) : Effect.void;
    }),
    save: (messageId, text) => Effect.sync(() => { log.push(`save ${messageId} ${text}`); }),
  }, { startedMs: 1_000, afterMs: state.afterMs, messageId: state.messageId ?? null, text: state.text ?? null });

  return { value, log, last, seen };
}

test("combined tools describe the requested change without exposing the arguments", () => {
  assert.equal(toolLine("read_source", '{"handle":"file1","sheet":"private"}', ""), "Reading the file.");
  assert.equal(toolLine("read_source", '{"handle":"web1-1"}', ""), "Reading the link.");
  assert.equal(toolLine("cancel_run", '{"raid":7,"reason":"private"}', ""), "Cancelling the raid night.");
  assert.equal(toolLine("review_loot_items", '{"item":"Fixture Blade"}', ""), "Updating the prized list.");
  assert.equal(toolLine("list_roles", '{"policy":true}', ""), "Checking the rank rules.");
  assert.equal(toolLine("channel_permissions", '{"memberId":"123"}', ""), "Checking who can see what.");
  assert.equal(toolLine("pin_message", '{}', ""), "Pinning the message.");
  assert.equal(toolLine("pin_message", '{"action":"unpin"}', ""), "Unpinning the message.");
});

test("every tool of the agent loop has a short line without tool names, and none shows a fallback", () => {
  const quiet = new Set(["react", "post_gif", "read_skill", "discover_capabilities"]);

  for (const name of Object.keys(AGENT_TOOLS)) {
    const line = toolLine(name, "{}", "");

    if (quiet.has(name)) {
      assert.equal(line, null, `${name} is quiet`);
      continue;
    }

    assert.ok(line !== null && /^[A-Z][^_]{3,119}\.$/u.test(line), `${name}: ${line}`);
  }

  assert.equal(toolLine("not_a_tool", "{}", ""), null);
});

test("the line shows a short plain name only when the member said it", () => {
  const said = "Is Tamsin around? And what does a Flask of the Titans cost?";

  assert.equal(toolLine("find_member", '{"name":"Tamsin"}', said), "Looking up Tamsin in the guild.");
  assert.equal(toolLine("ah_price", '{"item":"Flask of the Titans"}', said), "Checking the auction house price of Flask of the Titans.");
  assert.equal(toolLine("find_member", '{"name":"Bob"}', said), "Looking up a guild member.", "a name the member did not say stays hidden");
  assert.equal(toolLine("guild_runs", '{"period":"drafts"}', said), "Checking the draft runs and events.");
  assert.equal(toolLine("guild_runs", '{"period":"toString"}', said), "Checking the upcoming runs and events.");
  assert.equal(toolLine("conversation", '{"scope":"macros"}', said), "Looking for your macros.");
  assert.equal(toolLine("conversation", '{"query":"private"}', said), "Looking through earlier requests.");
  assert.equal(toolLine("read_channel_context", '{"query":"private"}', said), "Searching the older messages here.");
  assert.equal(toolLine("conversation", "{}", said), "Reading our earlier chat.");
  assert.equal(toolLine("guild_facts", '{"topic":"roster"}', said), "Checking the raid roster.");

  for (const bad of ["@everyone", "https://example.com/secret?token=abc", "123456789012345678", "long ".repeat(10), "<#1234>"]) {
    assert.equal(toolLine("find_member", JSON.stringify({ name: bad }), `${said} ${bad}`), "Looking up a guild member.", bad);
  }

  for (const args of ['{"name":42}', '{"name":null}', "not json", "[1]"]) {
    assert.equal(toolLine("find_member", args, said), "Looking up a guild member.", args);
  }

  assert.equal(toolLine("web_search", '{"query":"a private question"}', said), "Searching the web.");
});

test("nothing is posted before five seconds; then one post, saved at once", async () => {
  const { value, log, seen } = reporter();

  await runPure(value.tick(1_000 + PROGRESS_AFTER_MS - 1));
  assert.deepEqual(log, []);

  await runPure(value.tick(1_000 + PROGRESS_AFTER_MS));
  assert.deepEqual(log, ["post On it.", "save message-1 On it."]);
  assert.equal(seen.id, "message-1");

  await runPure(value.tick(1_000 + PROGRESS_AFTER_MS + 10 * PROGRESS_EDIT_GAP_MS));
  assert.equal(log.length, 2);
});

test("an edit needs a new phase and the gap since the last write; the Discord edit rate is kept", async () => {
  const { value, log, last } = reporter();
  const first = 1_000 + PROGRESS_AFTER_MS;

  await runPure(value.tick(first));
  last.line = "Reading the signups and the roster of the raid.";
  await runPure(value.tick(first + PROGRESS_EDIT_GAP_MS - 1));
  assert.equal(log.filter(line => line.startsWith("edit")).length, 0, "too soon");

  await runPure(value.tick(first + PROGRESS_EDIT_GAP_MS));
  assert.deepEqual(log.filter(line => line.startsWith("edit")), ["edit message-1 Reading the signups and the roster of the raid."]);

  last.line = "Searching the web.";
  await runPure(value.tick(first + PROGRESS_EDIT_GAP_MS + 100));
  assert.equal(log.filter(line => line.startsWith("edit")).length, 1, "one edit in each gap");
});

test("a failed post or edit is tried again at the next tick and never throws", async () => {
  const { value, log, last, seen } = reporter({}, { post: 1, edit: 1 });
  const first = 1_000 + PROGRESS_AFTER_MS;

  await runPure(value.tick(first));
  assert.equal(seen.id, null, "the post failed");
  await runPure(value.tick(first + 1_000));
  assert.equal(seen.id, "message-1");

  last.line = "Checking the guild notes.";
  await runPure(value.tick(first + 1_000 + PROGRESS_EDIT_GAP_MS));
  await runPure(value.tick(first + 1_000 + PROGRESS_EDIT_GAP_MS + 1_000));
  assert.equal(log.filter(line => line.startsWith("edit")).length, 2, "the edit failed once, then applied");
});

test("a restarted run edits the message that an earlier try posted, and never posts another", async () => {
  const { value, log, last, seen } = reporter({ messageId: "message-0", text: "On it." });

  last.line = "Reading the link.";
  await runPure(value.tick(1_000 + PROGRESS_AFTER_MS));

  assert.deepEqual(log, ["edit message-0 Reading the link.", "save message-0 Reading the link."]);
  assert.equal(seen.id, "message-0");
});

test("the end of the answer waits for a post that is in flight and keeps the message, so the final answer can replace it", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const releases: (() => void)[] = [];
  const gate = new Promise<void>(resolve => { releases.push(resolve); });
  const answered = new Promise<void>(resolve => { releases.push(resolve); });
  const log: string[] = [];

  const value = progressReporter({
    currentLine: Effect.succeed(null),
    post: () => Effect.promise(async () => {
      log.push("posting");
      await gate;
      log.push("posted");

      return "message-9";
    }),
    edit: () => Effect.sync(() => { log.push("edited"); }),
    save: () => Effect.sync(() => { log.push("saved"); }),
  }, { startedMs: 0, messageId: null, text: null });

  const done = runPure(withProgress(value, Effect.promise(async () => {
    await answered;

    return "answer";
  })));

  await nextTurn();
  t.mock.timers.tick(1_000);
  await nextTurn();
  await nextTurn();
  assert.deepEqual(log, ["posting"]);
  releases[1]?.();
  await nextTurn();
  releases[0]?.();
  assert.equal(await done, "answer");
  assert.deepEqual(log, ["posting", "posted", "saved"]);

  await runPure(value.tick(PROGRESS_AFTER_MS * 10));
  assert.deepEqual(log, ["posting", "posted", "saved"], "a stopped reporter does nothing");
  assert.equal(await runPure(value.stop), "message-9");
});

test("a reporter that starts after the final reply was delivered never writes to the message", async () => {
  const log: string[] = [];

  const value = progressReporter({
    currentLine: Effect.succeed("Checking the guild notes."),
    post: () => Effect.sync(() => {
      log.push("posted");

      return "message-9";
    }),
    edit: () => Effect.sync(() => { log.push("edited"); }),
    save: () => Effect.sync(() => { log.push("saved"); }),
  }, { startedMs: 0, messageId: "message-1", text: null, delivered: true });

  await runPure(value.tick(PROGRESS_AFTER_MS * 10));
  assert.deepEqual(log, [], "the message holds the answer");
  assert.equal(await runPure(value.stop), "message-1");
});

test("the progress delay is 30 seconds unless BOT_PROGRESS_AFTER_MS sets a positive whole number", () => {
  assert.equal(PROGRESS_AFTER_MS, 30_000);
  assert.equal(progressAfterMs(undefined), 30_000);
  assert.equal(progressAfterMs("5000"), 5_000);

  for (const bad of ["", "0", "-5", "1.5", "soon"]) assert.equal(progressAfterMs(bad), 30_000, bad);
});

test("a reporter with a short delay posts its line after that delay", async () => {
  const { value, log } = reporter({ afterMs: 5_000 });

  await runPure(value.tick(1_000 + 4_999));
  assert.deepEqual(log, []);

  await runPure(value.tick(1_000 + 5_000));
  assert.deepEqual(log, ["post On it.", "save message-1 On it."]);
});

test("a failing progress tick logs a controlled recovery code without leaking raw error text", async t => {
  const warnings: string[] = [];
  const errors: string[] = [];
  t.mock.method(console, "warn", (line: string) => { warnings.push(String(line)); });
  t.mock.method(console, "error", (line: string) => { errors.push(String(line)); });

  const secret = "SECRET_MARKER_PROGRESS_42";

  const value = progressReporter({
    currentLine: Effect.succeed("Working on it."),
    post: () => Effect.fail(new Error(`private failure ${secret}`)),
    edit: () => Effect.void,
    save: () => Effect.void,
  }, { startedMs: 0, messageId: null, text: null });

  await runPure(value.tick(PROGRESS_AFTER_MS));
  assert.equal(warnings.length, 1);
  assert.deepEqual(JSON.parse(warnings[0] ?? "{}"), {
    event: "bot_progress_recovery",
    operation: "progress_tick",
    code: "unknown",
  });
  assert.equal(warnings.join("\n").includes(secret), false);
  assert.equal(errors.length, 0);

  const defectSecret = "SECRET_MARKER_PROGRESS_DEFECT_99";

  const defectReporter = progressReporter({
    currentLine: Effect.succeed("Working on it."),
    post: () => Effect.die(new Error(`defect ${defectSecret}`)),
    edit: () => Effect.void,
    save: () => Effect.void,
  }, { startedMs: 0, messageId: null, text: null });

  await runPure(defectReporter.tick(PROGRESS_AFTER_MS));
  assert.equal(errors.length, 1);
  assert.equal(JSON.parse(errors[0] ?? "{}").event, "progress_tick");
  assert.equal(JSON.parse(errors[0] ?? "{}").outcome, "defect");
  assert.equal(errors.join("\n").includes(defectSecret), false);
});
