import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { isValidUrl, strictFields } from "@tiger/core/schema";
import { postName } from "@tiger/core/game-name";
import { type D1Failed } from "./stores/d1.ts";
import { PrepDraftStore, type PrepRosterMember } from "./stores/prep-draft-store.ts";

export function draftHeader(title: string, startsAt: string): string {
  return `Draft by assistant\n${title} · <t:${Math.floor(Date.parse(startsAt) / 1_000)}:F>`;
}

export const categories = ["tanks", "interrupts", "dispels", "control", "healing_cover"] as const;

const assignmentSchema = Schema.Struct({ category: Schema.Literals(categories), member_id: Schema.String, backup_member_id: Schema.NullOr(Schema.String) });

const bossSchema = Schema.Struct({
  boss: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  assignments: Schema.Array(assignmentSchema).check(Schema.isMaxLength(30)),
  notes: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300))).check(Schema.isMaxLength(8)),
  sources: Schema.Array(Schema.Trim.check(Schema.makeFilter(isValidUrl))).check(Schema.isMaxLength(8)),
});

export const draftSchema = Schema.Struct({ bosses: Schema.Array(bossSchema).check(Schema.isMinLength(1), Schema.isMaxLength(20)) });

const decodeDraft = Schema.decodeUnknownOption(draftSchema, strictFields);

export interface PrepSource { readonly title: string; readonly url: string | null; readonly text: string }

export interface PrepPlanContext { readonly bosses: readonly string[]; readonly roster: readonly PrepRosterMember[]; readonly absences: readonly { readonly member_id: string; readonly from_date: string; readonly to_date: string }[]; readonly sources: readonly PrepSource[] }

const assignee = Schema.Struct({ id: Schema.String, name: Schema.String });

const duty = Schema.Struct({ category: Schema.Literals(categories), primary: assignee, backup: Schema.NullOr(assignee) });

const storedPlan = Schema.Struct({
  bosses: Schema.Array(Schema.Struct({
    boss: Schema.String,
    assignments: Schema.Array(duty),
    notes: Schema.String,
    sources: Schema.Array(Schema.String),
  })),
  removed: Schema.Array(Schema.String),
});

export type PrepPlan = typeof storedPlan.Type;

const decodeStoredPlan = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Union([storedPlan, Schema.Record(Schema.String, Schema.String)])));

export function readStoredPlan(raw: string) {
  return Option.getOrNull(decodeStoredPlan(raw));
}

export const isStructuredPlan = Schema.is(storedPlan);

export interface SafePlan { readonly details: PrepPlan; readonly body: string; readonly bossPlans: Readonly<Record<string, string>>; readonly overflow: number; readonly removed: readonly string[]; readonly assignedMemberIds: readonly string[] }

export const readPrepRoster = (raidId: number): Effect.Effect<readonly PrepRosterMember[], D1Failed, PrepDraftStore> =>
  Effect.flatMap(PrepDraftStore, store => store.readPrepRoster(raidId));

export function assignedIds(plan: PrepPlan): string[] {
  return [...new Set(plan.bosses.flatMap(boss => boss.assignments.flatMap(({ primary, backup }) => backup === null ? [primary.id] : [primary.id, backup.id])))];
}

const MAX_POST = 1_900;

const MAX_BRIEF = 3_800;

export function renderPrepPlan(plan: PrepPlan): SafePlan {
  const bossPlans: Record<string, string> = {};
  const blocks: string[] = [];
  let overflow = 0;

  for (const { boss, assignments, notes, sources } of plan.bosses) {
    const lines = assignments.map(({ category, primary, backup }) =>
      `${category.replaceAll("_", " ")}: ${primary.name}${backup === null ? "" : ` (backup: ${backup.name})`}`);

    const text = [
      ...(lines.length === 0 ? ["No assignments suggested."] : lines),
      ...(notes ? notes.split("\n").map(note => `Note: ${note}`) : []),
      ...sources.map(url => `Source: ${url}`),
    ].join("\n");

    const post = `PREP · ${boss}\nDraft by assistant · approved by the Raid Lead or GM\n${text}`;

    bossPlans[boss] = post.slice(0, MAX_POST);
    overflow += Math.max(0, post.length - MAX_POST);
    blocks.push(`**${boss}**\n${text}`);
  }

  const { removed } = plan;
  const note = removed.length === 0 ? "" : `\n\nRemoved assignments: ${removed.length}. Check the roster and away notices.`;
  const body = `${blocks.join("\n\n")}${note}`;

  overflow += Math.max(0, body.length - MAX_BRIEF);

  return { details: plan, body: body.slice(0, MAX_BRIEF), bossPlans, overflow, removed, assignedMemberIds: assignedIds(plan) };
}

export function eligibleMembers(roster: readonly PrepRosterMember[], away: ReadonlySet<string>) {
  return roster.flatMap(member => member.class === null || away.has(member.member_id)
    ? []
    : [{ id: member.member_id, name: postName(member.display_name, member.character_name) }]);
}

export function safePrepPlan(raw: typeof draftSchema.Encoded | string, input: PrepPlanContext): SafePlan | null {
  let value: unknown = raw;

  if (Predicate.isString(raw)) {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }

  const parsed = decodeDraft(value);

  if (Option.isNone(parsed)) return null;
  const names = new Map(input.roster.map(member => [member.member_id, postName(member.display_name, member.character_name)] as const));
  const eligible = new Map(eligibleMembers(input.roster, new Set(input.absences.map(item => item.member_id))).map(member => [member.id, member]));
  const readable = (text: string): string => input.roster.reduce((result, member) => result.replaceAll(member.member_id, names.get(member.member_id) ?? member.member_id), text);
  const allowedSources = new Set(input.sources.flatMap(source => source.url === null ? [] : [source.url]));
  const removed: string[] = [];
  const bosses: PrepPlan["bosses"][number][] = [];

  for (const boss of input.bosses) {
    const proposal = parsed.value.bosses.find(item => item.boss === boss);
    const assignments: (typeof duty.Type)[] = [];
    const seen = new Set<string>();

    for (const assignment of proposal?.assignments ?? []) {
      const member = eligible.get(assignment.member_id);
      const key = `${assignment.category}:${assignment.member_id}`;

      if (seen.has(key)) continue;
      seen.add(key);

      if (member === undefined) {
        removed.push(`${boss}: ${assignment.category} assignment was removed`);
        continue;
      }

      const backup = assignment.backup_member_id === null ? undefined : eligible.get(assignment.backup_member_id);

      if (assignment.backup_member_id !== null && backup === undefined) removed.push(`${boss}: ${assignment.category} backup was removed`);
      assignments.push({ category: assignment.category, primary: member, backup: backup ?? null });
    }

    bosses.push({
      boss,
      assignments,
      notes: (proposal?.notes ?? []).map(readable).join("\n"),
      sources: (proposal?.sources ?? []).filter(url => allowedSources.has(url)),
    });
  }

  return renderPrepPlan({ bosses, removed });
}
