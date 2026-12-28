import type * as JsonSchema from "effect/JsonSchema";
import * as Predicate from "effect/Predicate";
import { AGENT_TOOLS, type AgentToolName } from "../agent-tool-registry.ts";
import { defineContract, implement, strictFields, type Contract } from "./contract.ts";
import { jsonInputWithMessage, orderParameters, strictParameters } from "./effect-parameters.ts";
import { Cancelled, Changed, Created, Joined, JoinRefusal, Listing, Refusal } from "./events-contracts.ts";
import { guildRuns, joinRun, JOIN_RUN_INVALID_MESSAGE, rescheduleRun, editRun, cancelRun, CANCEL_RUN_INVALID_MESSAGE, deleteRun, publishRun, cancelRaidSeries, createRun } from "./events.ts";
import { CancelInput, CancelRunInput, CANCEL_RUN_PARAMETERS, CreateInput, DeleteInput, EditInput, JoinInput, JOIN_RUN_PARAMETERS, ListInput, RescheduleInput, SeriesInput } from "./events-inputs.ts";

function actionParameters<Fields>(
  input: Contract["input"],
  fields: Readonly<Record<keyof Fields, string>>,
): JsonSchema.JsonSchema {
  const schema = orderParameters(strictParameters(input));
  const properties = Predicate.isObject(schema.properties) && !Array.isArray(schema.properties) ? schema.properties : {};
  const descriptions: Readonly<Record<string, string>> = fields;
  const described: JsonSchema.JsonSchema = {};

  for (const [name, field] of Object.entries(properties)) {
    const description = descriptions[name];

    if (description === undefined) throw new Error(`Missing tool field description for ${name}`);

    described[name] = Predicate.isObject(field) && !Array.isArray(field) ? { ...field, description } : field;
  }

  return { ...schema, properties: described };
}

function runContract<S extends Contract["input"], O extends Contract["output"], const N extends AgentToolName>(
  output: O,
  spec: {
    readonly name: N;
    readonly description: string;
    readonly input: S;
    readonly fields: Readonly<Record<keyof S["Type"], string>>;
    readonly invalid: string;
    readonly blank?: boolean;
  },
) {
  const access = AGENT_TOOLS[spec.name];

  return defineContract({
    name: spec.name,
    description: spec.description,
    parameters: actionParameters<S["Type"]>(spec.input, spec.fields),
    access,
    annotations: { readOnly: access.access === "read" },
    input: jsonInputWithMessage(spec.input, spec.invalid),
    decodeOptions: strictFields,
    output,
    failure: Refusal,
    chat: { arguments: spec.blank ? "blank" : "required", invalid: spec.invalid },
  });
}

const versionedFields = {
  eventId: "The eventId from guild_runs.",
  version: "The version from guild_runs.",
};

const RAID_SIZE_DESCRIPTION = "Raid only: the group size. An official raid has 10, 20 or 40. A member raid group has 10 to 40 with no role limits.";

const RAID_ROLES_DESCRIPTION = "Official raids only. Set the tank, healer and DPS places. They must add up to the raid size. A raid needs at least one tank and one healer.";

export const guildRunsAction = implement(runContract(Listing, {
  name: "guild_runs",
  description: "Read the upcoming dungeon runs, battleground runs, raid events and guild events that the caller can see. These are the signup cards of the events page; raid_schedule lists the same raids with the record id for roster, attendance and loot. In a member raid group, only groupLimit limits signups. Roles are labels. Each has eventId, version, kind, title, organizer, canReschedule, canCancel, canDelete, canPublish, signupsOpen, yourSignup, repeatsWeekly, optional (a raid only: true for an optional run with free roll loot and no attendance credit), organizerTime and discordStart. Write times with discordStart: Discord shows it in each reader's own time zone. The optional period is upcoming (default), past, drafts or scheduled; officers read drafts and scheduled events. A raid or guild event that waits for its post time is in period scheduled until its card is posted. It has held true and postsAt (the post time, with posted true only when its card is really in Discord, not when the time has passed). Members cannot see a held event or sign up for it. Its signups open when its card is posted, which is at the post time unless Discord is late.",
  input: ListInput,
  blank: true,
  fields: {
    period: "Which runs to read. Leave out for the upcoming runs. Drafts and scheduled posts are for officers.",
  },
  invalid: "period is upcoming, past, drafts or scheduled.",
}), guildRuns);

export const rescheduleRunAction = implement(runContract(Changed, {
  name: "reschedule_run",
  description: "Move one run or event to a new start, after guild_runs in this run. Give its eventId and version from that read, the new local date (YYYY-MM-DD) and 24-hour time (HH:MM), and the IANA time zone of that clock time. The length stays the same unless durationMinutes is given. Only the run organizer or an officer can do this; raids and general events need an officer. A weekly raid moves only this one week. The Discord card and the reminder follow the new time, and the run thread gets one notice of the new time.",
  input: RescheduleInput,
  fields: {
    ...versionedFields,
    date: "The new local date, YYYY-MM-DD.",
    time: "The new local start time, 24-hour HH:MM.",
    timeZone: "The IANA zone of that clock time, for example America/Chicago or America/Toronto. Leave out to use the run's own zone. The run keeps its own zone either way.",
    durationMinutes: "A new length in minutes. Leave out to keep the length.",
  },
  invalid: "Give eventId and version from guild_runs, date YYYY-MM-DD and time HH:MM. Nothing was changed.",
}), rescheduleRun);

export const editRunAction = implement(runContract(Changed, {
  name: "edit_run",
  description: "Change one run, after guild_runs in this run: its title, notes, group limit, signup roles, kind or size. Give its eventId and version from that read and only the fields to change. The kind can change on the same card: give kind (dungeon, battleground, raid or event) and the new settings. The card, the channel, the time, the organizer and every signup stay. Signups keep their role. A confirmed signup over a smaller place moves to the waiting list (the latest signups first), a waiting signup takes a new free place (earliest first), and a signup whose role the new kind lacks joins the DPS list (or the only list) and takes a place by arrival like any other signup, never away. A dungeon always has five places (1 tank, 1 healer, 3 DPS), so for 10 players change it to a raid: kind raid with raidSize 10. In a member raid group all roles share one limit. Give just raidSize. A battleground run takes groupLimit (1 to 40, or null for no limit). A raid takes raidSize (an official raid 10, 20 or 40, a member raid group 10 to 40) and, for official raids only, raidRoles (tanks, healers and dps, at least one tank and one healer, adding up to the size; a size of 10, 20 or 40 without raidRoles takes its default places), not groupLimit. Only a guild event takes roles. Any member who organizes a dungeon, battleground or member raid group can change it, also to a raid group. A raid made by a member is a member raid group: it is not an official guild raid, so it has no roster, attendance or loot, and it stays in its channel. Only an officer can set official true (the raid must sit in the channel of its kind already: #official-raids, or #optional-raids for an optional raid), official false (to make an official raid a member raid group), change a run to a guild event, or change an official raid. An official raid cannot change to another kind. A guild event cannot change kind. Only the run organizer or an officer can do this. When an officer turns optional on or off for an official raid, its card moves to #optional-raids or back to #official-raids with its signups, and nobody is pinged again. A weekly raid changes only this one week. To change the start, use reschedule_run. An officer can set, change or clear the post time of an official raid or a guild event whose card is not posted yet (postsAt in guild_runs with posted false): give postDate, postTime or both, in the zone of the event, in the future and before the start (a part that you leave out stays as it is), or postNow true to post the card at once. It is refused after the card is posted, and while it is being posted. The 48-hour schedule and confirmation requirement still apply to official raids that count.",
  input: EditInput,
  fields: {
    ...versionedFields,
    postDate: "Raid and guild event, before the card is posted: the local date of the new post time, YYYY-MM-DD, in the event's zone. With no postTime, the time stays as it is.",
    postTime: "Raid and guild event, before the card is posted: the local post time, 24-hour HH:MM. With no postDate, the date stays as it is.",
    postNow: "Raid and guild event, before the card is posted: true posts the card at once. Do not give it with postDate or postTime.",
    title: "The new title.",
    notes: "The new notes (the description). An empty text clears them.",
    groupLimit: "The new group limit, or null for no limit.",
    roles: "Guild events only: the full list of signup roles. A label that exists keeps its signups.",
    raidSize: RAID_SIZE_DESCRIPTION,
    raidRoles: RAID_ROLES_DESCRIPTION,
    kind: "A new kind for this run (event is a guild event, officers only). Leave out to keep the kind.",
    official: "Raid only, officers only: true makes it an official guild raid (it must be in #official-raids, or in #optional-raids for an optional raid), false a member raid group.",
    optional: "Official raid only, officers only: true makes it an optional run (free roll loot, no attendance or loot credit), false a normal raid. The card moves to #optional-raids or back to #official-raids. It stops working once the raid has started.",
  },
  invalid: "Give eventId and version from guild_runs, and the title, notes, groupLimit, roles, kind, official, optional, raidSize, raidRoles, postDate, postTime or postNow to change. Nothing was changed.",
}), editRun);

export const cancelRunAction = implement(
  defineContract({
    name: "cancel_run",
    description: "Cancel one run, event or raid night. Use either the eventId form or the raid form; do not mix them. For a run or event from guild_runs, give eventId and version from that read, plus reason (1 to 200 characters) when cancelling an official raid. For a raid record from raid_schedule (like /officer raid cancel, including legacy raids without events), give raid and reason. Only the run organizer or a current officer can cancel dungeon, battleground and member raid group runs; official raids and guild events need a current officer or the GM. For a weekly raid this cancels only this one week: use cancel_raid_series to stop every week. The Discord card shows Cancelled, the reminders stop and the signups close. For an official raid, the reason is saved once and one notice is queued for #raid unless the raid is held (nothing posts for a held raid), and a raid that already started cannot be cancelled. Ask to confirm first when the request or reason is unclear.",
    parameters: CANCEL_RUN_PARAMETERS,
    access: AGENT_TOOLS.cancel_run,
    annotations: { readOnly: false },
    input: CancelRunInput,
    decodeOptions: strictFields,
    output: Cancelled,
    failure: Refusal,
    chat: { arguments: "required", json: "plain", invalid: CANCEL_RUN_INVALID_MESSAGE },
  }),
  cancelRun,
);

export const cancelRaidSeriesAction = implement(runContract(Changed, {
  name: "cancel_raid_series",
  description: "Stop a weekly raid for good, after guild_runs in this run: no new week is posted, and every week that has not ended is cancelled. Give the eventId of any week of that raid with repeatsWeekly true. Officers and the guild owner only. Use it when the raid is retired, for example when new content replaces it. To skip one week only, use cancel_run. Ask the officer to confirm first when they only hinted at it.",
  input: SeriesInput,
  fields: {
    eventId: "The eventId of one week of the raid, from guild_runs.",
  },
  invalid: "Give the eventId of one week of the raid from guild_runs. Nothing was changed.",
}), cancelRaidSeries);

export const publishRunAction = implement(runContract(Changed, {
  name: "publish_run",
  description: "Post a draft guild event, after guild_runs with period drafts in this run. The card goes to its channel and signups open, like the Publish button of the events page. Give its eventId and version from that read. Officers and the guild owner only. A published event stays published, so a repeat is the same success. Dungeon, battleground and raid runs are never drafts.",
  input: CancelInput,
  fields: {
    eventId: "The eventId of the draft from guild_runs.",
    version: versionedFields.version,
  },
  invalid: "Give eventId and version from guild_runs with period drafts. Nothing was changed.",
}), publishRun);

export const deleteRunAction = implement(runContract(Changed, {
  name: "delete_run",
  description: "Delete a cancelled dungeon, battleground or raid run for good, after guild_runs in this run. Period past or upcoming shows cancelled runs with canDelete true. Give its eventId and version from that read, and confirm true only after the member says yes. The run organizer or an officer can do this. Only a cancelled run can be deleted, never a guild event, and a run with a linked calendar copy is refused. The Discord card and thread are removed and the signups are lost. Without confirm true nothing is deleted. If the run is not found, it may be deleted already.",
  input: DeleteInput,
  fields: {
    ...versionedFields,
    confirm: "true only after the member confirmed the deletion in this chat.",
  },
  invalid: "Give eventId and version from guild_runs, and confirm true after the member says yes. Nothing was changed.",
}), deleteRun);

export const joinRunAction = implement(
  defineContract({
    name: "join_run",
    description: "Sign the caller up for one run, event or raid, or take the caller off it. Only the caller's own signup can change. Use either the eventId form or the raid form; do not mix them. For a run or event from guild_runs (dungeon, battleground, raid or guild event, like the signup buttons on its card), give eventId with option (Tank, Healer or DPS for a dungeon or raid, Player for a battleground, or the signup option label of a guild event; leave out when the event has one option only) or withdraw true. Member raid groups have one waiting list when full; other runs can limit individual roles, and a Discord role requirement can refuse a signup. Signups close at the start or event signup deadline. The eventId form returns confirmed, waiting, withdrawn or unchanged. For a raid id from raid_schedule (like its card in #official-raids and /raid withdraw), give raid and state (in or out), plus optional characterId for state in (leave out for the caller's main, or give the id of another active character from my_characters; omit for state out). The role is that of the character (melee and ranged are DPS), and a full role means the waiting list. Official raids are opt-in for members; use in to confirm or out to mark away even without a prior signup. The raid form returns signed (with placement confirmed or waiting) or withdrawn when saved, and unchanged when it was already so.",
    parameters: JOIN_RUN_PARAMETERS,
    access: AGENT_TOOLS.join_run,
    annotations: { readOnly: false },
    input: JoinInput,
    decodeOptions: strictFields,
    output: Joined,
    failure: JoinRefusal,
    chat: { arguments: "required", json: "plain", invalid: JOIN_RUN_INVALID_MESSAGE },
  }),
  joinRun,
);

export const createRunAction = implement(runContract(Created, {
  name: "create_run",
  description: "Post a new dungeon run or battleground run in #lfg, a new raid, or a new guild event in a channel, for the caller, who becomes its organizer. Any guild member can post a dungeon run, a battleground run or a member raid group (a raid of 10 to 40 that is not an official guild raid: it posts in #optional-raids, has no roster, attendance or loot, and has no weekly repeat or post time). Only an officer or the guild owner can post an official raid (in #official-raids, or in #optional-raids when optional is true; a raid from an officer is official unless official is false, which makes a member raid group) or a guild event. Give kind (dungeon, battleground, raid or event), a title such as the dungeon name, the local date (YYYY-MM-DD) and 24-hour time (HH:MM) of the start, and the IANA time zone of that clock time (leave out for guild Central Time). A dungeon run has 1 tank, 1 healer and 3 DPS places and lasts two hours unless durationMinutes is given. A battleground run has one player list and an optional groupLimit up to 40. A raid needs raidSize (an official raid 10, 20 or 40, a member raid group 10 to 40) and lasts two hours unless durationMinutes is given; member raid groups need only raidSize and all roles share that limit. For official raids, tank, healer and DPS places default to 2/3/5, 2/5/13 or 5/10/25 for 10, 20 or 40, or give raidRoles (at least one tank and one healer) that add up to the size. Set repeatWeekly true for an official raid on the same weekday and local time every week, with an optional repeatUntil (the last date, YYYY-MM-DD); each week gets its own card and signup list. For a nonoptional official raid, create the raid privately. An officer must confirm its roster. The bot posts one card in #official-raids 48 hours before the start, or immediately on late confirmation. Never promise an unconfirmed post. The bot posts the signup card and its thread and reminds the group 30 minutes before. A raid or a guild event can be held back: give postDate (YYYY-MM-DD) and postTime (24-hour HH:MM) together, in the same zone as the start, in the future and before the start. The raid or event is made now, but its signup card is posted and its signups open only at the post time. Until its card is posted the raid is held: officers see it in guild_runs (held true, also in period scheduled) and in raid_schedule (held true, posts_at), and can plan with it by its raid id; members do not see it and cannot sign up. With repeatWeekly an explicit post time applies to the first week only. Each official raid needs its own roster confirmation. A dungeon or battleground run is always posted at once and takes no post time. A guild event (kind event) is posted at once unless it has a post time, lasts two hours unless durationMinutes is given, and has one Attend option unless signupOptions (up to 4 labels, each with an optional capacity) are given; it takes an optional groupLimit (1 to 500), an optional thread (true for a signup thread) and a channel (a channel id or name; leave out for the channel named #events, and the call is refused when you and the bot cannot post in it). The same call makes one run, so a repeat after a lost reply is safe.",
  input: CreateInput,
  fields: {
    kind: "dungeon, battleground, raid or event (raid and event: officers only).",
    title: "The dungeon, battleground, raid or event name, for example Deadmines, Warsong Gulch or Guild meeting.",
    notes: "Optional details for the group.",
    date: "The local start date, YYYY-MM-DD.",
    time: "The local start time, 24-hour HH:MM.",
    timeZone: "The IANA zone of that clock time, for example America/Chicago or America/Toronto. Leave out for guild Central Time. The run keeps this zone as the organizer's clock.",
    durationMinutes: "The length in minutes. Leave out for two hours.",
    groupLimit: "Battleground: the most players (1 to 40). Guild event: the most signups (1 to 500). Null for no limit.",
    reminder: "false to skip the reminder. Leave out to remind the group.",
    postDate: "Raid and guild event only, with postTime: the local date, YYYY-MM-DD (in the zone of the start), when the signup card is posted and signups open. Leave out to post at once.",
    postTime: "Raid and guild event only, with postDate: the local time, 24-hour HH:MM, when the signup card is posted. It must be in the future and before the start.",
    channel: "Guild event only: the channel id or name for the card. Leave out for the channel named #events.",
    signupOptions: "Guild event only: the signup options, for example Attend or Maybe. Leave out for one Attend option.",
    thread: "Guild event only: true to open a signup thread on the card.",
    raidSize: RAID_SIZE_DESCRIPTION,
    raidRoles: RAID_ROLES_DESCRIPTION,
    official: "Raid only: true for an official guild raid in #official-raids, or in #optional-raids when optional is true (officers only, the default for an officer), false for a member raid group in #optional-raids (the default for a member).",
    optional: "Official raid only: true for an optional run. Its loot is a free roll, and it counts for no attendance or loot credit. Use it when the title or the officer says optional. The card posts in #optional-raids.",
    repeatWeekly: "Official raid only: true to repeat every week on the same weekday and local time.",
    repeatUntil: "Raid only, with repeatWeekly: the last date that can have a raid, YYYY-MM-DD. Leave out to repeat until the series is cancelled.",
  },
  invalid: "Give kind (dungeon, battleground or raid), a title, date YYYY-MM-DD and time HH:MM. A raid also needs raidSize (10 to 40). Nothing was created.",
}), createRun);
