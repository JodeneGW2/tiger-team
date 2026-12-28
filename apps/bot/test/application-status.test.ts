import assert from "node:assert/strict";
import { test } from "node:test";
import { POSTING_VERSION } from "@tiger/core/application";
import { run } from "./run-effect.ts";
import { getApplication } from "../src/domain/application.ts";
import type { ApplicationRecord } from "../src/stores/application-store.ts";
import { receiptPage, statusCanChange } from "../src/application-pages.ts";
import { openMigratedDatabase } from "../../../packages/core/test/data-test-adapter.ts";

const GUILD_ID = "100000000000000002";

const INVITE = "https://discord.gg/synthetic-invite";

const STATUS_URL = "https://tiger.example/apply/status?t=1.signature";

interface RowState {
  readonly status: string;
  readonly threadId?: string;
  readonly joinedAt?: string;
  readonly message?: string;
}

async function applicationIn(state: RowState): Promise<ApplicationRecord> {
  const { database, d1 } = openMigratedDatabase();

  database.prepare(`
    INSERT INTO applications (id, discord_user_id, discord_username, answers, followup, followup_source, posting_version, status, created_at, thread_id, joined_at, decision_message)
    VALUES (1, '300000000000000001', 'applicant', '{}', 'Follow-up', 'fallback', ?, ?, '2026-09-14T18:00:00.000Z', ?, ?, ?)
  `).run(POSTING_VERSION, state.status, state.threadId ?? null, state.joinedAt ?? null, state.message ?? null);

  const record = await run(d1, getApplication({ member_id: "status-test" }, { id: 1 }));

  database.close();
  assert.ok(record);

  return record;
}

test("the status page shows each state and offers the saved link", async () => {
  const waiting = await applicationIn({ status: "awaiting_join" });
  const waitingPage = receiptPage(waiting, GUILD_ID, INVITE, false, STATUS_URL, true);

  assert.ok(waitingPage.includes("Your application"), "a later visit is titled as a status page");
  assert.ok(waitingPage.includes(INVITE));
  assert.ok(waitingPage.includes("You applied with the Discord account &quot;applicant&quot;. Join our Discord with that same account"), "the page names the account to join with");
  assert.ok(waitingPage.includes("Save this link to check your application later:"));
  assert.ok(waitingPage.includes(STATUS_URL.replace("&", "&amp;")));
  assert.equal(statusCanChange(waiting), true);

  const threaded = await applicationIn({ status: "open", threadId: "700000000000000001", joinedAt: "2026-09-14T18:05:00.000Z" });

  assert.ok(receiptPage(threaded, GUILD_ID, INVITE, false).includes(`https://discord.com/channels/${GUILD_ID}/700000000000000001`));
  assert.equal(statusCanChange(threaded), false, "nothing to wait for once the thread exists");
});

test("results the applicant cannot get in Discord are shown on the status page", async () => {
  const lapsed = receiptPage(await applicationIn({ status: "unclaimed" }), GUILD_ID, INVITE, false);

  assert.ok(lapsed.includes("because the Discord account &quot;applicant&quot; didn"));
  assert.ok(lapsed.includes('href="/apply"'), "the applicant can apply again");

  const declined = receiptPage(await applicationIn({ status: "declined", message: "We need a second healer with raid experience." }), GUILD_ID, INVITE, false);

  assert.ok(declined.includes("Your application was not accepted at this time."));
  assert.ok(declined.includes("We need a second healer with raid experience."), "the officer's own message is shown");

  const accepted = await applicationIn({ status: "accepted", message: "Welcome aboard." });
  const acceptedPage = receiptPage(accepted, GUILD_ID, INVITE, false);

  assert.ok(acceptedPage.includes("Your application was accepted for a trial."));
  assert.ok(acceptedPage.includes("The <span class=\"guild\">Tiger Team</span> addon is mandatory for raids"), "the page says that the addon is mandatory");
  assert.ok(acceptedPage.includes("https://tigerteam.gg/addon"), "the page links the addon");
  assert.equal(declined.includes("tigerteam.gg/addon"), false, "a declined applicant gets no addon line");
  assert.ok(acceptedPage.includes("Join our Discord with the account you applied with, &quot;applicant&quot;, to get your roles and next steps."));
  assert.ok(acceptedPage.includes(INVITE));
  assert.equal(statusCanChange(accepted), false);
});

test("a decision for an applicant with a thread points to the thread", async () => {
  const declined = receiptPage(await applicationIn({ status: "declined", threadId: "700000000000000001", joinedAt: "2026-09-14T18:05:00.000Z", message: "Private reason." }), GUILD_ID, INVITE, false);

  assert.ok(declined.includes("Open your application thread"));
  assert.equal(declined.includes("Private reason."), false, "the thread is where a member reads the decision");
});
