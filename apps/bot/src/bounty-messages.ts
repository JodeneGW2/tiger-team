import * as Effect from "effect/Effect";
import { plain } from "./capabilities/plain.ts";
import { bullets, section } from "./discord-format.ts";
import type { D1Failed } from "./stores/d1.ts";
import { BountyStore, mapBountyError, type BountyRole, type BountyRunMemberRow } from "./stores/bounty-store.ts";
import type { DiscordActionRow, DiscordMessagePayload } from "@tiger/core/discord";
import { signCommandId } from "./command-context.ts";

const SCOPE = "bounty";

interface MessageEnv {
  readonly FORM_SECRET: string;
}

export type Role = BountyRole;

export function runPeople(id: string, closed = false): Effect.Effect<readonly BountyRunMemberRow[], D1Failed, BountyStore> {
  return Effect.flatMap(BountyStore, store => store.listRunPeople(id, closed)).pipe(Effect.mapError(mapBountyError));
}

function recruitLine(person: BountyRunMemberRow): string {
  const name = plain(person.character ?? person.display_name, 40);

  return person.goal === null ? name : `${name} (${plain(person.goal, 60)})`;
}

export function renderRun(env: MessageEnv, id: string, opening = false): Effect.Effect<DiscordMessagePayload | null, D1Failed, BountyStore> {
  return Effect.gen(function*() {
    const store = yield* BountyStore;
    const run = yield* store.readRunSummary(id).pipe(Effect.mapError(mapBountyError));

    if (run === null || (opening && run.state !== "open")) return null;
    const people = yield* runPeople(id, run.state !== "open");
    const recruits = people.flatMap(person => person.role === "recruit" && person.goal !== null ? [recruitLine(person)] : []);

    if (opening && recruits.length < 2) return null;

    const holder = (role: Role): string => {
      const person = people.find(item => item.role === role);

      return person === undefined ? "open" : `<@${person.member_id}>`;
    };

    const title = `**Bounty Board: ${plain(run.label, 60)}**`;

    if (run.state === "cancelled") return { content: "**Bounty Board** · Run called off.", allowed_mentions: { parse: [] }, components: [] };

    if (run.state === "done") {
      const names = people.map(person => plain(person.character ?? person.display_name, 40));

      return { content: `${title}\nDone.\n\n${section("Recruits", bullets(names))}`, allowed_mentions: { parse: [] }, components: [] };
    }

    const ready = holder("tank") !== "open" && holder("healer") !== "open";

    const content = [
      title,
      ready ? "Tank and healer are in. Pick a time with the recruits." : "Claim an open spot below.",
      "",
      `Tank: ${holder("tank")}`,
      `Healer: ${holder("healer")}`,
      "",
      section("Recruits", bullets(recruits)),
      "-# Recruits agreed to show their character name and goal here.",
    ].join("\n");

    const components = yield* Effect.promise(() => runButtons(env.FORM_SECRET, id, holder("tank") !== "open", holder("healer") !== "open"));

    return { content, allowed_mentions: { parse: [] }, components };
  });
}

async function runButtons(secret: string, id: string, tankTaken: boolean, healerTaken: boolean): Promise<DiscordActionRow[]> {
  return [{ type: 1, components: [
    { type: 2, style: 1, label: "Claim tank", disabled: tankTaken, custom_id: await signCommandId(SCOPE, "tank", id, secret) },
    { type: 2, style: 1, label: "Claim healer", disabled: healerTaken, custom_id: await signCommandId(SCOPE, "healer", id, secret) },
    { type: 2, style: 2, label: "Release my claim", custom_id: await signCommandId(SCOPE, "release", id, secret) },
    { type: 2, style: 3, label: "Mark done", custom_id: await signCommandId(SCOPE, "done", id, secret) },
  ] }];
}

export function renderRunDm(env: MessageEnv, id: string, memberId: string, lead: string, ready = false): Effect.Effect<DiscordMessagePayload | null, D1Failed, BountyStore> {
  return Effect.gen(function*() {
    const store = yield* BountyStore;
    const state = yield* store.readRunState(id).pipe(Effect.mapError(mapBountyError));

    if (state !== "open") return null;
    const people = yield* runPeople(id, false);

    if (!people.some(person => person.role === "recruit" && person.member_id === memberId && person.goal !== null)) return null;

    const recruits = people.flatMap(person => person.role === "recruit" && person.goal !== null ? [recruitLine(person)] : []);

    if (recruits.length < 2) return null;

    const anchor = (role: Role): string => {
      const person = people.find(item => item.role === role);

      return person === undefined ? "nobody yet" : `<@${person.member_id}> (${plain(person.display_name, 40)})`;
    };

    if (ready && (!people.some(person => person.role === "tank") || !people.some(person => person.role === "healer"))) return null;

    const content = [
      lead,
      `Tank: ${anchor("tank")}\nHealer: ${anchor("healer")}`,
      section("Recruits", bullets(recruits)),
      "The run post is in #lfg. If you cannot see #lfg, use the button below to check the run.",
    ].join("\n\n");

    const customId = yield* Effect.promise(() => signCommandId(SCOPE, "status", "me", env.FORM_SECRET));

    return { content, allowed_mentions: { parse: [] }, components: [{ type: 1, components: [{ type: 2, style: 2, label: "Where things stand", custom_id: customId }] }] };
  });
}
