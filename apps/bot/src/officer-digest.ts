import { Temporal } from "@js-temporal/polyfill";
import type { DiscordMessagePayload } from "@tiger/core/discord";
import { GUILD_TIME_ZONE } from "@tiger/core/raid-schedule";
import * as Effect from "effect/Effect";
import { plainName } from "./bot-log.ts";
import { FIELD_LIMIT, bullets, fitRows } from "./discord-format.ts";
import { D1Failed } from "./stores/d1.ts";
import { HealthStore } from "./stores/health-store.ts";
import { JobsStore, type Actor } from "./stores/jobs-store.ts";

export type OfficerDigestStores = HealthStore | JobsStore;

const SYSTEM_ACTOR: Actor = { member_id: "officer-digest" };

const DIGEST_HOUR = 9;

const STUCK_MINUTES = 15;

const RAID_SEATS = 20;

export interface OfficerDigestEnv {
  readonly JOBS: { send(input: { readonly id: string }): Promise<void> };
  readonly DISCORD_BOT_LOG_CHANNEL_ID?: string;
}

export interface NextRaid {
  readonly title: string;
  readonly startsAt: string;
  readonly signedUp: number;
  readonly reserves: number;
  readonly absent: number;
}

export interface DigestFacts {
  readonly date: string;
  readonly applicationsOpen: number;
  readonly oldestApplicationDays: number | null;
  readonly rosterProposals: number;
  readonly trialReviews: number;
  readonly returnedMembers: number;
  readonly failedJobs: number;
  readonly stuckJobs: number;
  readonly nextRaid: NextRaid | null;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function digestMessage(facts: DigestFacts): DiscordMessagePayload | null {
  const day = Temporal.PlainDate.from(facts.date).toLocaleString("en-US", { weekday: "long", month: "long", day: "numeric" });

  const actions = [
    ...facts.applicationsOpen === 0 ? [] : [`${plural(facts.applicationsOpen, "application", "applications")} to review${facts.oldestApplicationDays === null ? "" : ` · oldest ${plural(facts.oldestApplicationDays, "day", "days")}`}`],
    ...facts.rosterProposals === 0 ? [] : [`${plural(facts.rosterProposals, "roster proposal", "roster proposals")} to confirm`],
    ...facts.trialReviews === 0 ? [] : [`${plural(facts.trialReviews, "trial review", "trial reviews")} open`],
    ...facts.returnedMembers === 0 ? [] : [`${plural(facts.returnedMembers, "returned member", "returned members")} to restore`],
  ];

  const alerts = [
    ...facts.failedJobs === 0 ? [] : [`${plural(facts.failedJobs, "job", "jobs")} failed in the last 24 hours`],
    ...facts.stuckJobs === 0 ? [] : [`${plural(facts.stuckJobs, "job", "jobs")} stuck over ${STUCK_MINUTES} minutes`],
  ];

  if (actions.length === 0 && alerts.length === 0) return null;

  const nextRaid = facts.nextRaid;
  const seconds = nextRaid === null ? 0 : Math.floor(Date.parse(nextRaid.startsAt) / 1_000);

  const raid = nextRaid === null
    ? "No raid is scheduled."
    : [
      `**${plainName(nextRaid.title)}**`,
      `<t:${seconds}:F> · <t:${seconds}:R>`,
      [
        `${nextRaid.signedUp} of ${RAID_SEATS} seats`,
        ...nextRaid.reserves === 0 ? [] : [plural(nextRaid.reserves, "reserve", "reserves")],
        ...nextRaid.absent === 0 ? [] : [`${nextRaid.absent} absent`],
      ].join(" · "),
    ].join("\n");

  return {
    embeds: [{
      title: `Officer digest · ${day}`,
      fields: [
        { name: "To do", value: actions.length === 0 ? "Nothing is waiting." : fitRows(bullets(actions), FIELD_LIMIT), inline: false },
        ...alerts.length === 0 ? [] : [{ name: "Jobs", value: fitRows(bullets(alerts), FIELD_LIMIT), inline: false }],
        { name: "Next raid", value: raid, inline: false },
      ],
    }],
    allowed_mentions: { parse: [] },
  };
}

export function readDigestFacts(now: string): Effect.Effect<DigestFacts, D1Failed, HealthStore> {
  return Effect.gen(function* () {
    const instant = Temporal.Instant.from(now);
    const date = instant.toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString();
    const dayAgo = instant.subtract({ hours: 24 }).toString();
    const stuckSince = instant.subtract({ minutes: STUCK_MINUTES }).toString();

    const store = yield* HealthStore;
    const summary = yield* store.readDigestSummary(now);
    let nextRaid: NextRaid | null = null;

    if (summary.nextRaid !== null) {
      const raidDate = Temporal.Instant.from(summary.nextRaid.starts_at).toZonedDateTimeISO(GUILD_TIME_ZONE).toPlainDate().toString();
      const raidCounts = yield* store.readNextRaidCounts(summary.nextRaid.id, raidDate);

      nextRaid = {
        title: summary.nextRaid.title,
        startsAt: summary.nextRaid.starts_at,
        ...raidCounts,
      };
    }

    const counts = yield* store.readDigestCounts(dayAgo, stuckSince);

    const oldestApplicationDays = summary.oldestApplicationAt
      ? Math.floor(instant.since(Temporal.Instant.from(summary.oldestApplicationAt)).total({ unit: "hours" }) / 24)
      : null;

    return {
      date,
      applicationsOpen: counts.applicationsOpen,
      oldestApplicationDays,
      rosterProposals: counts.rosterProposals,
      trialReviews: counts.trialReviews,
      returnedMembers: counts.returnedMembers,
      failedJobs: counts.failedJobs,
      stuckJobs: counts.stuckJobs,
      nextRaid,
    };
  });
}

export function runOfficerDigest(
  env: OfficerDigestEnv,
  now: string,
): Effect.Effect<string | null, D1Failed, OfficerDigestStores> {
  const channelId = env.DISCORD_BOT_LOG_CHANNEL_ID;

  if (channelId === undefined || channelId.length === 0) return Effect.succeed(null);

  let local: Temporal.ZonedDateTime;

  try {
    local = Temporal.Instant.from(now).toZonedDateTimeISO(GUILD_TIME_ZONE);
  } catch (cause) {
    return Effect.fail(new D1Failed({ operation: "officer-digest.run", cause }));
  }

  if (local.hour !== DIGEST_HOUR) return Effect.succeed(null);

  const date = local.toPlainDate().toString();
  const jobId = `raid-command:officer-digest:${date}`;

  return Effect.gen(function* () {
    const jobs = yield* JobsStore;
    const existing = yield* jobs.get(SYSTEM_ACTOR, { id: jobId });

    if (existing !== null) return jobId;

    const message = digestMessage(yield* readDigestFacts(now));

    if (message === null) return null;

    const created = yield* jobs.create(SYSTEM_ACTOR, {
      id: jobId,
      job_key: jobId,
      kind: "raid_command_post",
      payload: JSON.stringify({ channel_id: channelId, message }),
      now,
    });

    if (created.job.state !== "done") {
      yield* Effect.tryPromise({
        try: () => env.JOBS.send({ id: created.job.id }),
        catch: cause => new D1Failed({ operation: "officer-digest.sendJob", cause }),
      });
    }

    return jobId;
  });
}
