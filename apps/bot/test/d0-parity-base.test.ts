import assert from "node:assert/strict";
import { test } from "node:test";
import { measureRoundDParity, type RoundDParityReport } from "./d-parity.ts";

const ROUND_D_BASE_PARITY: RoundDParityReport = {
  p1_queue_first_try: {
    discord: [
      "GET /channels/:channel/messages?limit=25",
      "POST /channels/:channel/messages",
    ],
    outcome: "acked:done:1",
  },
  p2_queue_retry_first: {
    discord: [
      "GET /channels/:channel/messages?limit=25",
    ],
    outcome: "retried:created:1",
  },
  p2_queue_retry_second: {
    discord: [
      "GET /channels/:channel/messages?limit=25",
      "POST /channels/:channel/messages",
    ],
    outcome: "acked:done:2",
  },
  p3_queue_attempt_limit: {
    discord: [],
    outcome: "acked:failed:6",
  },
  p3_scheduled_expiry: {
    discord: [],
    outcome: "failed:6",
  },
  p4_event_create_draft: {
    discord: [],
    outcome: "draft:v1",
  },
  p4_event_publish: {
    discord: [],
    outcome: "published:v2",
  },
  p4_event_card_post: {
    discord: [
      "GET /channels/:channel/messages?limit=25",
      "POST /channels/:channel/messages",
      "PATCH /channels/:channel/messages/:message",
    ],
    outcome: "cardPosted=true",
  },
  p4_event_signup: {
    discord: [],
    outcome: "attendees=1",
  },
  p4_event_withdraw: {
    discord: [],
    outcome: "attendees=0",
  },
  p4_event_alarm_pass: {
    discord: [
      "PATCH /channels/:channel/messages/:message",
    ],
    outcome: "delivery=posted",
  },
  p4_raid_withdraw_obligation: {
    discord: [],
    outcome: "outcome=released:attendees=0",
  },
  p4_raid_alarm_pass: {
    discord: [
      "PATCH /channels/:channel/messages/:message",
    ],
    outcome: "delivery=posted",
  },
  p5_card_no_answer: {
    discord: [
      "GET /channels/:channel/messages?limit=25",
      "POST /channels/:channel/messages",
      "POST /channels/:channel/messages",
      "POST /channels/:channel/messages",
      "GET /channels/:channel/messages?limit=100&after=0",
      "GET /channels/:officers/messages?limit=25",
      "POST /channels/:officers/messages",
    ],
    outcome: "posted=false:unconfirmed=true",
  },
  p5_card_confirm_in_channel: {
    discord: [
      "GET /users/@me",
      "GET /channels/:channel/messages?limit=100",
    ],
    outcome: "posted=true:unconfirmed=false",
  },
  p5_card_repost: {
    discord: [
      "GET /channels/:channel/messages?limit=25",
      "POST /channels/:channel/messages",
      "PATCH /channels/:channel/messages/:message",
    ],
    outcome: "posted=true:unconfirmed=false",
  },
  p6_work_order_create: {
    discord: [],
    outcome: "200:open",
  },
  p6_work_order_claim: {
    discord: [],
    outcome: "200:claimed",
  },
  p6_work_order_ready: {
    discord: [],
    outcome: "200:ready",
  },
  p6_work_order_complete: {
    discord: [],
    outcome: "200:completed",
  },
  p6_work_order_cancel: {
    discord: [],
    outcome: "200:cancelled",
  },
  p6_work_order_expire: {
    discord: [],
    outcome: "200:expired",
  },
  p7_reminder_lost_reply: {
    discord: [
      "GET /channels/:channel/messages?limit=25",
      "POST /channels/:channel/messages",
    ],
    outcome: "open:1:false",
  },
  p7_reminder_recovery: {
    discord: [
      "GET /channels/:channel/messages?limit=100&after=0",
    ],
    outcome: "sent:1:true",
  },
};

test("Round D P1 to P7 keep ordered Discord calls and outcomes equal to base", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});

  const actual = await measureRoundDParity();

  assert.deepEqual(actual, ROUND_D_BASE_PARITY);
});
