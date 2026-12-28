import assert from "node:assert/strict";
import { test } from "node:test";
import * as Effect from "effect/Effect";
import { JobsStore } from "../src/stores/jobs-store.ts";
import { memberProfile, setProfileSettings } from "../src/domain/member-commands.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";
import { processRaidCommandJob } from "../src/raid-commands.ts";
import { queueDirectMessage } from "../src/raid-post-queue.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import { run } from "./run-effect.ts";

const actor = { member_id: "310000000000000001" };

const now = "2026-12-12T12:00:00Z";

function setup() {
  const { database, d1 } = openMigratedDatabase();

  database.prepare("INSERT INTO members (id, display_name, joined_at) VALUES (?, 'Member', ?)").run(actor.member_id, now);

  return {
    database,
    d1,
    data: {
      profile: (...args: Parameters<typeof memberProfile>) => run(d1, memberProfile(...args)),
      setProfileSettings: (...args: Parameters<typeof setProfileSettings>) => run(d1, setProfileSettings(...args)),
    },
  };
}

test("surveys start on, a saved Off survives unrelated edits and a rejoin, and On reverses it", async t => {
  const { data, database } = setup();

  t.after(() => database.close());
  assert.equal((await data.profile(actor))?.surveyOptIn, true);
  assert.deepEqual(await data.setProfileSettings(actor, { surveyOptIn: false }), { outcome: "saved", timezone: null, surveyOptIn: false, signupReminders: true });
  assert.deepEqual(await data.setProfileSettings(actor, { timezone: "America/Chicago" }), { outcome: "saved", timezone: "America/Chicago", surveyOptIn: false, signupReminders: true });
  assert.equal((await data.profile(actor))?.surveyOptIn, false);
  database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(now, actor.member_id);
  assert.deepEqual(await data.setProfileSettings(actor, { surveyOptIn: true }), { outcome: "not_member" });
  database.prepare("UPDATE members SET left_at = NULL WHERE id = ?").run(actor.member_id);
  assert.equal((await data.profile(actor))?.surveyOptIn, false);
  assert.deepEqual(await data.setProfileSettings(actor, { surveyOptIn: true }), { outcome: "saved", timezone: "America/Chicago", surveyOptIn: true, signupReminders: true });
  assert.equal((await data.profile(actor))?.surveyOptIn, true);
});

for (const reason of ["legacy", "left", "off", "expired", "missing", "approved", "gm-prompt", "gm-replacement"]) {
  test(`queued survey delivery checks the current recipient and campaign (${reason})`, async t => {
    const { database, data, d1 } = setup();
    const prompt = reason === "gm-prompt" || reason === "gm-replacement";
    const suffix = reason === "gm-replacement" ? ":1" : "";
    const id = prompt ? `survey-gm:example:${actor.member_id}${suffix}` : reason === "legacy" ? `survey:2026-12:${actor.member_id}` : `survey-invite:example:${actor.member_id}`;
    const env = { DB: d1, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "200000000000000001", DISCORD_BOT_TOKEN: "test", JOBS: { async send() {} } };

    t.after(() => database.close());
    database.prepare(`INSERT INTO survey_campaigns (id,kind,period,title,questions,created_by,created_at,updated_at,state,sent_at,expires_at)
      VALUES ('example','monthly','2026-12','Test','[{}]',?,?,?, ?,?,?)`).run(actor.member_id, now, now, prompt ? "draft" : "open", now, "2027-01-01T00:00:00.000Z");

    if (prompt) database.exec("UPDATE members SET rank = 'gm'");
    else database.prepare("INSERT INTO survey_recipients (campaign_id, member_id) VALUES ('example', ?)").run(actor.member_id);
    await run(env, queueDirectMessage(env, { jobId: id, userId: actor.member_id, fallbackChannelId: null }, { content: "Invitation" }, now));

    if (reason === "off") await data.setProfileSettings(actor, { surveyOptIn: false });

    if (reason === "left") database.prepare("UPDATE members SET left_at = ? WHERE id = ?").run(now, actor.member_id);

    if (reason === "missing") database.exec("DELETE FROM survey_recipients");

    if (reason === "expired") database.exec("UPDATE survey_campaigns SET expires_at = '2026-12-11T12:00:00.000Z'");

    const job = await run(d1, Effect.flatMap(JobsStore, store => store.get(actor, { id })));
    const allowed = reason === "approved";

    assert.ok(job);
    await run(env, processRaidCommandJob(job, env, withDiscordGlobalLimit(async (_url, init) => {
      assert.ok(allowed, "No Discord requests expected");

      return Response.json(init?.method === "GET" ? [] : { id: "910000000000000009" });
    }, createDiscordGlobalLimit()), () => new Date(now)));
    const result = await run(d1, Effect.flatMap(JobsStore, store => store.get(actor, { id })));

    assert.equal(result?.state, "done");

    assert.equal(result?.result_ref !== null, allowed);
  });
}
