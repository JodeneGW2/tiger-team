import type { LeaseLost } from "./capabilities/lease.ts";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import type { RaidCommandRecord } from "./stores/raid-store.ts";
import { officersChannel } from "@tiger/core/discord";
import type { D1Failed } from "./stores/d1.ts";
import type { JobsStore } from "./stores/jobs-store.ts";
import { raidLabel } from "./raid-label.ts";
import { queueChannelMessage } from "./raid-post-queue.ts";
import type { RaidJobEnv } from "./raid-jobs.ts";
import { reportUrl, wclConfig, type WclEnv } from "./warcraftlogs-client.ts";
import { checkReportForRaid, parseReportCode, readLink, readLinkByCode, saveLink, WINDOW_AFTER_MS, WINDOW_BEFORE_MS } from "./warcraftlogs-link.ts";
import { failureRead, plain, wclRuntime, type WclStores } from "./warcraftlogs-reads.ts";

export interface LinkRequest {
  readonly env: WclEnv;
  readonly transport: typeof fetch;
  readonly actor: string;
  readonly raid: RaidCommandRecord;
  readonly report: string;
  readonly confirm: boolean;
  readonly replaces?: string | undefined;
  readonly now: string;
}

export type LinkResult =
  | { readonly outcome: "linked" | "replaced" | "unchanged"; readonly message: string; readonly url: string }
  | { readonly outcome: "needs_confirmation"; readonly message: string; readonly url: string }
  | { readonly outcome: "refused"; readonly message: string };

const minutes = (ms: number): number => Math.round(ms / 60_000);

export function linkRaidReport(request: LinkRequest): Effect.Effect<LinkResult, D1Failed | LeaseLost, WclStores> {
  const code = parseReportCode(request.report);

  if (code === null) return Effect.succeed({ outcome: "refused", message: "That is not a Warcraft Logs report address. Give a link like https://forever.warcraftlogs.com/reports/<code>. Nothing was changed." });

  if (wclConfig(request.env) === null) return Effect.succeed({ outcome: "refused", message: `${failureRead("disabled", null).message} Nothing was changed.` });

  return Effect.gen(function* () {
    const rt = yield* wclRuntime(request.env, request.transport, request.now);

    if (rt.client === null) return { outcome: "refused", message: `${failureRead("disabled", null).message} Nothing was changed.` };
    const label = raidLabel(request.raid);
    const url = reportUrl(code);

    const owner = yield* readLinkByCode(code);

    if (owner !== null && owner.raidId !== request.raid.id) return { outcome: "refused", message: `That report is linked to raid #${owner.raidId} already. Nothing was changed.` };
    const current = yield* readLink(request.raid.id);

    if (current?.code === code) return { outcome: "unchanged", message: `${label} has this report linked already. Nothing was changed.`, url };
    const check = yield* checkReportForRaid(rt.client, rt.guildId, request.raid, code);

    if (!check.ok) {
      const why = Match.value(check.reason).pipe(
        Match.when("wrong_guild", () => "That report belongs to another guild."),
        Match.when("no_overlap", () => `That report did not run near ${label}. A report fits when it ran from ${minutes(WINDOW_BEFORE_MS)} minutes before the start to ${minutes(WINDOW_AFTER_MS)} minutes after the end.`),
        Match.orElse(failure => failureRead(failure, check.retryAfterSeconds).message),
      );

      return { outcome: "refused", message: `${why} Nothing was changed.` };
    }

    const title = plain(check.meta.title, 80);

    if (!request.confirm) {
      const replaces = current === null ? "" : ` This replaces the report that is linked now (${reportUrl(current.code)}).`;
      const again = current === null ? "confirm" : `confirm and replaces ${current.code}`;

      return { outcome: "needs_confirmation", url, message: `Report "${title}" (${url}) fits ${label}.${replaces} Nothing was linked yet. Ask for a yes, then run it again with ${again}.` };
    }

    const expected = request.replaces === undefined ? null : parseReportCode(request.replaces);

    if (current !== null && expected === null) return { outcome: "refused", message: `This replaces the report that is linked now (${reportUrl(current.code)}). Run it again with replaces ${current.code} to confirm. Nothing was changed.` };

    const saved = yield* saveLink({ raidId: request.raid.id, code, method: "manual", actor: request.actor, now: request.now, replace: current !== null, expected: expected ?? undefined });

    return Match.value(saved).pipe(
      Match.discriminatorsExhaustive("outcome")({
        linked: () => ({ outcome: "linked" as const, url, message: `Linked "${title}" to ${label}: ${url}` }),
        replaced: () => ({ outcome: "replaced" as const, url, message: `Replaced the report of ${label} with "${title}": ${url}` }),
        unchanged: () => ({ outcome: "unchanged" as const, url, message: `${label} has this report linked already. Nothing was changed.` }),
        exists: currentSaved => ({ outcome: "refused" as const, message: `${label} has another report linked (${reportUrl(currentSaved.code)}). Nothing was changed.` }),
        code_in_use: currentSaved => ({ outcome: "refused" as const, message: `That report was linked to ${currentSaved.raidId === null ? "another raid" : `raid #${currentSaved.raidId}`} just now. Nothing was changed.` }),
        changed_meanwhile: () => ({ outcome: "refused" as const, message: "Another officer changed the link of this raid just now. Read it again before you link. Nothing was changed." }),
      }),
    );
  });
}

export function askOfficersToPick(env: Pick<RaidJobEnv, "JOBS" | "DISCORD_BOT_TOKEN"> & { readonly DISCORD_OFFICERS_CHANNEL_ID?: string }, raid: { readonly id: number; readonly instance: string }, codes: readonly string[], now: string): Effect.Effect<boolean, D1Failed, JobsStore> {
  const channel = officersChannel(env);

  if (channel === null) return Effect.succeed(false);

  return Effect.as(queueChannelMessage(env, { jobId: `wcl-pick:${raid.id}`, channelId: channel }, {
    content: `Warcraft Logs: ${codes.length === 1 ? "one report fits more than one raid, such as" : "more than one report fits"} raid #${raid.id} (${plain(raid.instance, 60)}), so the bot linked none. Pick one with \`/officer raid log\`:\n${codes.slice(0, 5).map(code => reportUrl(code)).join("\n")}`,
    allowed_mentions: { parse: [] },
  }, now), true);
}
