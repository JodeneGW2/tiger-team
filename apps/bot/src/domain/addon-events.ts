import { compareText } from "@tiger/core/name-fold";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { attendanceCoverage, type Span } from "../stores/attendance-spans.ts";
import {
  fnv1a32,
  foldName,
  unixSchema,
  type AttendanceDraft,
  type CharacterRef,
} from "../stores/addon-wire.ts";
import type { Ledger } from "@tiger/core/quartermaster";
import { copyKeyInputSchema } from "@tiger/core/legendary-input";
import { nonNegativeInt, positiveInt } from "@tiger/core/schema";
import { chainEventSchemas, chainHandoffFields, chainNumber, copyKeySchema, optionalChainFields } from "./legendary-wire.ts";
import { LEGENDARY_QUALITY } from "../stores/qm-items-store.ts";

const slotKeySchema = Schema.Union([Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)), copyKeyInputSchema]);

const SLOT_SECONDS = 300;

const FULL_MINUTES = 120;

const MISSED_MINUTES = 10;

const trimmedText = (min: number, max: number) => Schema.String.pipe(
  Schema.decodeTo(Schema.String.check(Schema.isMinLength(min), Schema.isMaxLength(max)), SchemaTransformation.trim()),
);

const nameSchema = trimmedText(1, 48);

const bossSchema = trimmedText(0, 64);

const itemNameSchema = trimmedText(1, 100);

const rosterFields = {
  kind: Schema.Literal("roster"),
  members: Schema.Array(Schema.Struct({ name: nameSchema, class: Schema.optional(Schema.String.check(Schema.isMaxLength(24))), online: Schema.optional(Schema.Boolean), zone: Schema.optional(Schema.String.check(Schema.isMaxLength(64))) })).check(Schema.isMaxLength(80)),
};

const lootSeenFields = {
  kind: Schema.Literal("loot_seen"),
  boss: bossSchema,
  items: Schema.Array(Schema.Struct({ item_id: positiveInt, name: itemNameSchema, quality: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7 }))), source_guid: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100))), copy_key: Schema.optional(copyKeySchema), candidates: Schema.optional(Schema.Array(nameSchema).check(Schema.isMaxLength(80))), slot_key: slotKeySchema })).check(Schema.isMaxLength(60)),
};

const creditTextSchema = Schema.String.check(Schema.isPattern(/^-?\d{1,40}\/[1-9]\d{0,39}$/u));

const turnSchema = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_000_000_000 }));

const claimantSchema = Schema.Struct({
  name: nameSchema, claim: Schema.optional(Schema.String.check(Schema.isMaxLength(16))), group: Schema.optional(Schema.String.check(Schema.isMaxLength(40))), included: Schema.optional(Schema.Boolean), reason: Schema.optional(Schema.String.check(Schema.isMaxLength(300))),
  credit_before: Schema.optional(creditTextSchema), turn_before: Schema.optional(turnSchema), credit_after: Schema.optional(creditTextSchema), turn_after: Schema.optional(turnSchema),
});

export type AwardClaimant = typeof claimantSchema.Type;

export const NOT_ELIGIBLE_REASON = "Not eligible for loot.";

export const OFFLINE_RAID_END_REASON = "Did not reconnect before raid end.";

const awardFields = {
  kind: Schema.Literal("award"),
  ...optionalChainFields,
  chain: Schema.optional(Schema.Boolean),
  winner_member_id: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  walk: Schema.optional(Schema.Json),
  slot_key: slotKeySchema,
  item_id: positiveInt,
  name: itemNameSchema,
  boss: bossSchema,
  order: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 })))),
  assigned: Schema.optional(Schema.Boolean),
  assigned_member_id: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(64)))),
  assigned_in_raid: Schema.optional(Schema.Boolean),
  season_id: nonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  ledger_revision: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_000_000_000 })).pipe(Schema.withDecodingDefault(Effect.succeed(0))),
  selected_group: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(40)))),
  contested: Schema.optional(Schema.Boolean),
  claimants: Schema.Array(claimantSchema).check(Schema.isMaxLength(80)).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  passes: Schema.Array(nameSchema).check(Schema.isMaxLength(80)).pipe(Schema.withDecodingDefault(Effect.sync(() => []))),
  winner: Schema.optional(Schema.NullOr(nameSchema)),
  ledger: Schema.optional(Schema.NullOr(Schema.Literals(["ordinary", "prized", "offspec"]))),
  revision: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000 }))),
};

const awardBaseSchema = Schema.Struct(awardFields);

const awardCheck = Schema.makeFilter(
  (award: typeof awardBaseSchema.Type) => award.chain === true
    ? award.chain_id !== undefined && award.copy_key !== undefined && award.attempt !== undefined &&
      award.winner_member_id !== undefined && award.winner != null && award.walk !== undefined &&
      award.order == null && award.ledger == null && award.assigned !== true && award.claimants.length === 0
    : award.season_id > 0 && (award.assigned === true || award.order != null),
  { message: "Award fields do not match the award kind." },
);

const givenFields = {
  kind: Schema.Literal("given"),
  ...optionalChainFields,
  item_id: Schema.optional(Schema.NullOr(positiveInt)),
  name: itemNameSchema,
  to: nameSchema,
  how: Schema.Literals(["master_loot", "trade", "loot_message", "manual_unclaimed"]),
  slot_key: Schema.optional(Schema.NullOr(slotKeySchema)),
};

const claimEntrySchema = Schema.Struct({
  name: nameSchema,
  claim: Schema.Literals(["main", "offspec", "pass"]),
  source: Schema.Literals(["addon", "lm_self", "lm_proxy", "timeout"]),
  at: unixSchema,
  reason: Schema.String.check(Schema.isMaxLength(300)),
  guest: Schema.optional(Schema.Boolean),
});

export type ClaimEntry = typeof claimEntrySchema.Type;

const claimsFields = {
  kind: Schema.Literal("claims"),
  ...optionalChainFields,
  slot_key: slotKeySchema,
  batch_id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  item_id: positiveInt,
  name: itemNameSchema,
  opened_at: unixSchema,
  closed_at: unixSchema,
  closed_by: Schema.Literals(["timer", "all_answered", "manual"]),
  multi_slot: Schema.Boolean,
  revision: Schema.optional(positiveInt),
  entries: Schema.Array(claimEntrySchema).check(Schema.isMaxLength(80)),
};

const handoffFields = {
  kind: Schema.Literal("handoff"),
  ...chainHandoffFields,
  to: nameSchema,
  from: Schema.optional(Schema.NullOr(nameSchema)),
};

function withEnvelope<const Meta extends Schema.Struct.Fields>(meta: Meta) {
  return [
    Schema.Struct({ ...rosterFields, ...meta }),
    Schema.Struct({ ...lootSeenFields, ...meta }),
    Schema.Struct({ ...claimsFields, ...meta }),
    Schema.Struct({ ...givenFields, ...meta }),
    Schema.Struct({ ...handoffFields, ...meta }),
    Schema.Struct({ ...chainEventSchemas[0].fields, ...meta }),
    Schema.Struct({ ...chainEventSchemas[1].fields, ...meta }),
    Schema.Struct({ ...chainEventSchemas[2].fields, ...meta }),
    Schema.Struct({ ...chainEventSchemas[3].fields, ...meta }),
    Schema.Struct({ ...chainEventSchemas[4].fields, ...meta }),
    Schema.Struct({ ...chainEventSchemas[5].fields, ...meta }),
    Schema.Struct({ ...chainEventSchemas[6].fields, ...meta }),
  ] as const;
}

const envelopeMeta = {
  snapshot_id: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
  rseq: Schema.optional(chainNumber),
};

const storedMeta = {
  ...envelopeMeta,
  original_slots: Schema.optional(Schema.Record(Schema.String, Schema.String)),
};

export const eventContentSchema = Schema.Union([
  ...withEnvelope(envelopeMeta),
  Schema.Struct({ ...awardFields, ...envelopeMeta }).check(awardCheck),
]);

const storedContentSchema = Schema.Union([
  ...withEnvelope(storedMeta),
  Schema.Struct({ ...awardFields, ...storedMeta }).check(awardCheck),
]);

export type EventContent = typeof eventContentSchema.Type & { readonly original_slots?: Readonly<Record<string, string>> | undefined };

const decodeStoredContent = Schema.decodeUnknownOption(storedContentSchema);

export function parseEventContent(payload: string): EventContent | null {
  try {
    return Option.getOrNull(decodeStoredContent(JSON.parse(payload)));
  } catch {
    return null;
  }
}

export interface StoredEvent {
  readonly raidStart?: number | undefined;
  readonly eventId: string;
  readonly installId: string;
  readonly seq: number;
  readonly at: number;
  readonly memberId: string;
  readonly trustedDelivery?: boolean;
  readonly trustedWriter?: boolean;
  readonly handoffRoster?: boolean;
  readonly content: EventContent;
}

export interface CharacterIndex {
  resolve(name: string): CharacterRef | null;
}

export function indexCharacters(rows: readonly { readonly id: number; readonly member_id: string; readonly first_name: string; readonly last_name: string; readonly is_main: number }[]): CharacterIndex {
  const full = new Map<string, CharacterRef>();
  const first = new Map<string, CharacterRef[]>();

  for (const row of rows) {
    const ref = { id: row.id, memberId: row.member_id, main: row.is_main === 1, name: `${row.first_name} ${row.last_name}` };

    full.set(foldName(ref.name), ref);
    const key = foldName(row.first_name);

    first.set(key, [...first.get(key) ?? [], ref]);
  }

  return {
    resolve(name) {
      const key = foldName(name);
      const exact = full.get(key);

      if (exact !== undefined) return exact;
      const candidates = first.get(key) ?? [];

      return candidates.length === 1 ? candidates[0] ?? null : null;
    },
  };
}

export interface Snapshot {
  readonly at: number;
  readonly names: readonly string[];
}

export interface BenchTime {
  readonly memberId: string;
  readonly fromMinute: number;
  readonly toMinute: number;
}

export function attendanceFromSnapshots(snapshots: readonly Snapshot[], window: { readonly start: number; readonly end: number }, index: CharacterIndex, bench: readonly BenchTime[] = []): readonly AttendanceDraft[] {
  const windowSeconds = Math.max(0, Math.min(FULL_MINUTES * 60, window.end - window.start));
  const windowEnd = window.start + windowSeconds;
  const seen = new Map<string, { readonly online: Span[]; readonly benched: Span[]; readonly characters: Map<number, number> }>();

  const entryOf = (memberId: string) => {
    const entry = seen.get(memberId) ?? { online: [], benched: [], characters: new Map<number, number>() };

    seen.set(memberId, entry);

    return entry;
  };

  const moments = new Map<number, Set<string>>();

  for (const snapshot of snapshots) moments.set(snapshot.at, new Set([...moments.get(snapshot.at) ?? [], ...snapshot.names]));
  const times = [...moments.keys()].sort((left, right) => left - right);

  for (const [position, at] of times.entries()) {
    if (at < window.start || at >= windowEnd) continue;
    const to = Math.min(windowEnd, at + SLOT_SECONDS, times[position + 1] ?? Number.POSITIVE_INFINITY);
    const members = new Set<string>();

    for (const name of moments.get(at) ?? []) {
      const character = index.resolve(name);

      if (character === null) continue;
      const entry = entryOf(character.memberId);

      members.add(character.memberId);
      entry.characters.set(character.id, (entry.characters.get(character.id) ?? 0) + to - at);
    }

    for (const memberId of members) entryOf(memberId).online.push([at, to]);
  }

  for (const mark of bench) {
    const from = window.start + Math.max(0, mark.fromMinute) * 60;
    const to = Math.min(windowEnd, window.start + mark.toMinute * 60);

    if (to > from) entryOf(mark.memberId).benched.push([from, to]);
  }

  const drafts: AttendanceDraft[] = [];

  for (const [memberId, entry] of seen) {
    const { spans, seconds } = attendanceCoverage([...entry.online, ...entry.benched]);
    const minutes = Math.floor(seconds / 60);
    const characterId = [...entry.characters].sort((left, right) => right[1] - left[1] || left[0] - right[0])[0]?.[0] ?? null;

    if (minutes < 1) continue;
    const online = attendanceCoverage(entry.online).seconds;
    const first = Math.min(...entry.online.map(([from]) => from));

    const statusOf = () => {
      if (online === 0) return "reserve_unused";

      if (online >= windowSeconds - MISSED_MINUTES * 60) return "present";

      return first >= window.start + SLOT_SECONDS ? "late" : "left_early";
    };

    const status = statusOf();

    drafts.push({ memberId, characterId, status, minutes, spans });
  }

  return drafts.sort((left, right) => (left.memberId < right.memberId ? -1 : left.memberId > right.memberId ? 1 : 0));
}

export interface GroupMember {
  readonly name: string;
  readonly online: boolean;
}

export interface LockedClaims {
  readonly eventId: string;
  readonly batchId: string;
  readonly itemId: number;
  readonly multiSlot: boolean;
  readonly closedBy: "timer" | "all_answered" | "manual";
  readonly revision: number;
  readonly entries: readonly ClaimEntry[];
}

export interface AssignedClaim {
  readonly memberId: string | null;
  readonly inRaid: boolean;
}

export interface AwardClaim {
  readonly slotKey: string;
  readonly order: number;
  readonly assigned: AssignedClaim | null;
  readonly at: number;
  readonly seq: number;
  readonly eventId: string;
  readonly installId: string;
  readonly writer: boolean;
  readonly memberId: string;
  readonly itemId: number;
  readonly itemName: string;
  readonly boss: string;
  readonly seasonId: number;
  readonly ledgerRevision: number;
  readonly selectedGroup: string | null;
  readonly contested: boolean;
  readonly claimants: readonly AwardClaimant[];
  readonly passes: readonly string[];
  readonly winner: string | null;
  readonly ledger: Ledger | null;
  readonly group: readonly GroupMember[] | null;
  readonly claims: LockedClaims | null;
  readonly refusal: string | null;
}

export interface Observation {
  readonly eventId: string;
  readonly installId: string;
  readonly at: number;
  readonly seq: number;
  readonly itemId: number | null;
  readonly itemName: string;
  readonly to: string;
  readonly slotKey: string | null;
}

export interface LootBatch {
  readonly eventId: string;
  readonly at: number;
  readonly boss: string;
  readonly items: readonly { readonly slotKey: string; readonly shuffleSlot?: string | undefined; readonly itemId: number; readonly itemName: string; readonly quality: number | null }[];
}

export interface RaidEvidence {
  readonly awards: readonly AwardClaim[];
  readonly observations: readonly Observation[];
  readonly tradeReports: readonly Observation[];
  readonly batches: readonly LootBatch[];
  readonly batchOf: ReadonlyMap<string, LootBatch>;
  readonly slotClaims: ReadonlyMap<string, readonly ClaimEntry[]>;
  readonly outsiderSlots: ReadonlySet<string>;
  readonly snapshots: readonly Snapshot[];
  readonly rosterNames: readonly string[];
  readonly rosterOfficer: string | null;
}

function byTime(left: { readonly at: number; readonly seq: number }, right: { readonly at: number; readonly seq: number }): number {
  return left.at - right.at || left.seq - right.seq;
}

export function writtenBefore(event: { readonly at: number; readonly seq: number }, later: { readonly at: number; readonly seq: number }): boolean {
  return event.seq < later.seq && event.at <= later.at;
}

interface WriterSpan {
  readonly installId: string;
  readonly memberId: string;
  readonly at: number;
  readonly seq: number;
}

export interface HandoffRosterMember {
  readonly name: string;
  readonly online?: boolean | undefined;
}

export interface HandoffRoster {
  readonly installId: string;
  readonly at: number;
  readonly seq: number;
  readonly rseq?: number | undefined;
  readonly members: readonly HandoffRosterMember[];
}

export interface HandoffMoment {
  readonly raidStart: number | undefined;
  readonly installId: string;
  readonly at: number;
  readonly rseq?: number | undefined;
  readonly to: string;
}

function isCharacterOnline(members: readonly HandoffRosterMember[], target: string): boolean {
  return members.some(member => member.online === true && foldName(member.name) === target);
}

export function handoffAllowedByRosters(
  rosters: readonly HandoffRoster[],
  moment: HandoffMoment,
): boolean {
  const target = foldName(moment.to);
  let latestAt = Number.NEGATIVE_INFINITY;
  let ownLatest: HandoffRoster | undefined;
  let otherOnline = false;

  for (const roster of rosters) {
    const isOwn = roster.installId === moment.installId;

    if (isOwn && moment.rseq !== undefined && roster.rseq !== undefined) {
      const before = roster.at <= moment.at && roster.rseq < moment.rseq;
      const immediate = roster.at === moment.at && roster.rseq === moment.rseq + 1;

      if (!before && !immediate) continue;
    } else if (roster.at > moment.at) {
      continue;
    }

    if (isOwn && (ownLatest === undefined || roster.at > ownLatest.at || (roster.at === ownLatest.at && roster.seq > ownLatest.seq))) {
      ownLatest = roster;
    }

    if (roster.at > latestAt) {
      latestAt = roster.at;
      otherOnline = false;
    }

    if (!isOwn && roster.at === latestAt && !otherOnline && isCharacterOnline(roster.members, target)) {
      otherOnline = true;
    }
  }

  if (latestAt === Number.NEGATIVE_INFINITY) return moment.raidStart !== undefined && moment.at < moment.raidStart;

  if (ownLatest !== undefined && ownLatest.at === latestAt) return isCharacterOnline(ownLatest.members, target);

  return otherOnline;
}

function writerTimeline(sorted: readonly StoredEvent[], people: CharacterIndex): (event: StoredEvent) => boolean {
  const rosters: HandoffRoster[] = sorted.flatMap(event => (event.content.kind === "roster" && event.handoffRoster !== false
    ? [{ installId: event.installId, at: event.at, seq: event.seq, rseq: event.content.rseq, members: event.content.members }]
    : []));

  const officerOf = (name: string | null | undefined) => (name === null || name === undefined ? null : people.resolve(name)?.memberId ?? null);
  const spans: WriterSpan[] = [];

  for (const event of sorted) {
    const content = event.content;
    const current = spans.at(-1);
    const span = { installId: event.installId, memberId: event.memberId, at: event.at, seq: event.seq };

    if (content.kind === "loot_seen" && current === undefined) spans.push(span);

    if (content.kind !== "handoff" || current?.installId === event.installId) continue;

    const takesOver = officerOf(content.to) === event.memberId && handoffAllowedByRosters(rosters, { raidStart: event.raidStart, installId: event.installId, at: event.at, rseq: content.rseq, to: content.to });

    if (takesOver && (current === undefined || officerOf(content.from) === current.memberId)) spans.push(span);
  }

  const startsBefore = (span: WriterSpan, event: StoredEvent) => span.at < event.at || (span.at === event.at && span.installId === event.installId && span.seq <= event.seq);

  return event => spans.filter(span => startsBefore(span, event)).at(-1)?.installId === event.installId;
}

const FACTUAL_PASS_REASONS: ReadonlySet<string> = new Set(["already-owned", "breaks-set-bonus", "factual-pass"]);

function effectiveClaims(events: readonly { readonly at: number; readonly seq: number; readonly claims: LockedClaims }[]): LockedClaims | null {
  const bySeq = [...events].sort((left, right) => left.seq - right.seq);
  const close = bySeq.find(({ claims }) => claims.revision <= 1) ?? null;

  if (bySeq.length === 1 && close !== null) return close.claims;
  const edits = bySeq.filter(event => event !== close).sort((left, right) => left.claims.revision - right.claims.revision || left.seq - right.seq);
  const locked = new Map<string, ClaimEntry>(close?.claims.entries.map(entry => [foldName(entry.name), entry]) ?? []);
  const byName = new Map(locked);

  for (const { claims } of edits) {
    for (const entry of claims.entries) {
      const key = foldName(entry.name);

      if (!(entry.claim === "pass" ? FACTUAL_PASS_REASONS.has(entry.reason) || locked.get(key)?.claim === "pass" : locked.get(key)?.claim === entry.claim)) continue;
      byName.set(key, entry);
    }
  }

  const highest = edits.at(-1)?.claims;

  return highest === undefined ? null : { ...highest, entries: [...byName.values()] };
}

type AwardContent = Extract<EventContent, { kind: "award" }>;

interface Decision {
  readonly event: StoredEvent;
  readonly award: AwardContent;
  readonly corrected?: { readonly seq: number; readonly award: AwardContent };
}

function isCorrection(award: AwardContent): boolean {
  return (award.revision ?? 1) > 1;
}

export function mergeEvidence(events: readonly StoredEvent[], people: CharacterIndex): RaidEvidence {
  const sorted = [...events].sort((left, right) => byTime(left, right) || compareText(left.installId, right.installId));
  const isWriter = writerTimeline(sorted.filter(event => event.trustedWriter !== true), people);
  const rosters = new Map<string, { readonly at: number; readonly seq: number; readonly members: readonly GroupMember[] }[]>();
  const claimEvents = new Map<string, { readonly at: number; readonly seq: number; readonly claims: LockedClaims }[]>();
  const decisions = new Map<string, Map<string, Decision>>();
  const outsiders = new Map<string, { readonly event: StoredEvent; readonly award: AwardContent }>();
  const outsiderSlots = new Set<string>();
  const observations: Observation[] = [];
  const tradeReports: Observation[] = [];
  const batches: LootBatch[] = [];
  const batchOf = new Map<string, LootBatch>();
  const snapshots: Snapshot[] = [];
  const rosterNames = new Map<string, string>();
  const slotClaims = new Map<string, readonly ClaimEntry[]>();
  const rosterUploads = new Map<string, number>();

  for (const event of sorted) {
    const content = event.content;
    const writer = event.trustedWriter === true || isWriter(event);

    if (content.kind === "roster") {
      const members = content.members.map(member => ({ name: member.name, online: member.online === true }));

      rosters.set(event.installId, [...rosters.get(event.installId) ?? [], { at: event.at, seq: event.seq, members }]);
      snapshots.push({ at: event.at, names: members.filter(member => member.online).map(member => member.name) });
      rosterUploads.set(event.memberId, (rosterUploads.get(event.memberId) ?? 0) + 1);

      for (const member of members) rosterNames.set(foldName(member.name), member.name);
    } else if (content.kind === "claims") {
      if (!writer) outsiderSlots.add(content.slot_key);
      else slotClaims.set(content.slot_key, content.entries);
      const key = `${event.installId}\n${content.slot_key}`;
      const claims = { eventId: event.eventId, batchId: content.batch_id, itemId: content.item_id, multiSlot: content.multi_slot, closedBy: content.closed_by, revision: content.revision ?? 1, entries: content.entries };

      claimEvents.set(key, [...claimEvents.get(key) ?? [], { at: event.at, seq: event.seq, claims }]);
    } else if (content.kind === "award" && writer) {
      const perInstall = decisions.get(content.slot_key) ?? new Map<string, Decision>();
      const earlier = perInstall.get(event.installId);

      if (isCorrection(content)) {
        if (earlier !== undefined && earlier.event.seq < event.seq && (earlier.corrected?.seq ?? 0) < event.seq) perInstall.set(event.installId, { ...earlier, corrected: { seq: event.seq, award: content } });
        else if (earlier === undefined) {
          const first = [...perInstall.values()].sort((left, right) => byTime(left.event, right.event) || compareText(left.event.installId, right.event.installId))[0];

          if (first !== undefined) perInstall.set(first.event.installId, { ...first, corrected: { seq: event.seq, award: content } });
        }
      } else if (earlier === undefined || earlier.event.seq < event.seq) perInstall.set(event.installId, { event, award: content });
      decisions.set(content.slot_key, perInstall);
    } else if (content.kind === "award") {
      outsiders.set(content.slot_key, { event, award: content });
      outsiderSlots.add(content.slot_key);
    } else if (content.kind === "given" && (writer || (event.trustedDelivery === true && content.how !== "manual_unclaimed"))) {
      (content.how === "manual_unclaimed" ? tradeReports : observations).push({ eventId: event.eventId, installId: event.installId, at: event.at, seq: event.seq, itemId: content.item_id ?? null, itemName: content.name, to: content.to, slotKey: content.slot_key ?? null });
    } else if (content.kind === "given") {
      if (content.slot_key !== undefined && content.slot_key !== null) outsiderSlots.add(content.slot_key);
    } else if (content.kind === "loot_seen" && writer) {
      const batch = { eventId: event.eventId, at: event.at, boss: content.boss, items: content.items.map(item => ({ slotKey: item.slot_key, shuffleSlot: content.original_slots?.[item.slot_key], itemId: item.item_id, itemName: item.name, quality: item.quality ?? null })) };

      batches.push(batch);

      for (const item of batch.items) if (!batchOf.has(item.slotKey)) batchOf.set(item.slotKey, batch);
    }
  }

  const latest = <Entry extends { readonly at: number; readonly seq: number }>(entries: readonly Entry[], award: StoredEvent): Entry | undefined => entries.filter(entry => writtenBefore(entry, award)).sort((left, right) => left.seq - right.seq).at(-1);

  const claimOf = (event: StoredEvent, award: AwardContent, writer: boolean, refusal: string | null): AwardClaim => ({
    slotKey: award.slot_key, order: award.order ?? 0, assigned: award.assigned === true ? { memberId: award.assigned_member_id ?? null, inRaid: award.assigned_in_raid === true } : null, at: event.at, seq: event.seq, eventId: event.eventId, installId: event.installId, writer, memberId: event.memberId,
    itemId: award.item_id, itemName: award.name, boss: award.boss, seasonId: award.season_id, ledgerRevision: award.ledger_revision,
    selectedGroup: award.selected_group ?? null, contested: award.contested ?? false,
    claimants: award.claimants, passes: award.passes, winner: award.winner ?? null, ledger: award.ledger ?? null,
    group: latest(rosters.get(event.installId) ?? [], event)?.members ?? null,
    claims: effectiveClaims((claimEvents.get(`${event.installId}\n${award.slot_key}`) ?? []).filter(entry => writtenBefore(entry, event))),
    refusal,
  });

  const awards: AwardClaim[] = [];

  for (const perInstall of decisions.values()) {
    const choices = [...perInstall.values()].sort((left, right) => byTime(left.event, right.event) || compareText(left.event.installId, right.event.installId));
    const chosen = choices[0];

    if (chosen === undefined) continue;
    const { award, corrected } = chosen;
    const winner = award.winner ?? null;
    const differ = choices.find(other => foldName(other.award.winner ?? "") !== foldName(winner ?? "") || (other.award.ledger ?? null) !== (award.ledger ?? null) || other.award.item_id !== award.item_id);

    const moved = corrected !== undefined && (foldName(corrected.award.winner ?? "") !== foldName(winner ?? "") || (corrected.award.ledger ?? null) !== (award.ledger ?? null) || (corrected.award.selected_group ?? null) !== (award.selected_group ?? null));
    const numbers = corrected !== undefined && !moved ? { ...award, claimants: corrected.award.claimants } : award;

    const refusal = differ !== undefined ? `Two PCs chose differently for ${award.name}: ${winner ?? "nobody"} and ${differ.award.winner ?? "nobody"}.`
      : moved ? `A corrected award for ${award.name} changed the winner, the ledger or the group. Nothing was booked.` : null;

    awards.push(claimOf(chosen.event, numbers, true, refusal));
  }

  for (const [slotKey, { event, award }] of outsiders) {
    if (!decisions.has(slotKey)) awards.push(claimOf(event, award, false, `${award.name} was decided by a PC that was not the raid's loot writer. Only the loot master's addon, or the addon of the officer who took over loot, decides.`));
  }

  awards.sort((left, right) => left.order - right.order || compareText(left.slotKey, right.slotKey));
  const officer = [...rosterUploads].sort((left, right) => right[1] - left[1] || compareText(left[0], right[0]))[0]?.[0] ?? null;

  return { awards, observations, tradeReports, batches, batchOf, slotClaims, outsiderSlots, snapshots, rosterNames: [...rosterNames.values()], rosterOfficer: officer };
}

export interface PublishedAssignment {
  readonly itemId: number | null;
  readonly itemName: string;
  readonly memberId: string;
  readonly member: string;
}

export function assignedSlots(batches: readonly LootBatch[], assignments: readonly PublishedAssignment[]): ReadonlyMap<string, PublishedAssignment> {
  const used = new Set<number>();
  const seen = new Set<string>();
  const matched = new Map<string, PublishedAssignment>();

  for (const batch of batches) {
    for (const item of batch.items) {
      if (seen.has(item.slotKey)) continue;
      seen.add(item.slotKey);

      if ((item.quality ?? 0) < LEGENDARY_QUALITY) continue;
      const name = foldName(item.itemName);
      const byId = assignments.findIndex((assignment, index) => !used.has(index) && assignment.itemId !== null && assignment.itemId === item.itemId);
      const index = byId >= 0 ? byId : assignments.findIndex((assignment, index) => !used.has(index) && (assignment.itemId === null || item.itemId <= 0) && foldName(assignment.itemName) === name && name !== "");
      const assignment = assignments[index];

      if (assignment === undefined) continue;
      used.add(index);
      matched.set(item.slotKey, assignment);
    }
  }

  return matched;
}

export interface OrderSession {
  readonly raidId: number;
  readonly ledgerRevision: number;
}

export function savedBatchOrder(batch: Pick<LootBatch, "boss" | "items">, isPrized: (item: LootBatch["items"][number]) => boolean, session: OrderSession): readonly string[] {
  const seed = `${session.raidId}:${session.ledgerRevision}:${batch.boss}`;

  return [...new Map(batch.items.map(item => [item.slotKey, item])).values()]
    .map(item => {
      const original = item.shuffleSlot ?? item.slotKey;

      return { slotKey: item.slotKey, original, prized: isPrized(item), key: fnv1a32(`${seed}:${original}`) };
    })
    .sort((left, right) => Number(right.prized) - Number(left.prized) || left.key - right.key || compareText(left.original, right.original))
    .map(item => item.slotKey);
}

export function sameItem(left: { readonly itemId: number | null; readonly itemName: string }, right: { readonly itemId: number | null; readonly itemName: string }): boolean {
  return left.itemId !== null && right.itemId !== null ? left.itemId === right.itemId : foldName(left.itemName) === foldName(right.itemName);
}

export type DeliveryMatch =
  | { readonly kind: "seen"; readonly observation: Observation; readonly contradictions: readonly Observation[] }
  | { readonly kind: "elsewhere"; readonly to: string }
  | { readonly kind: "none" };

function deliveredAfter(observation: Observation, award: AwardClaim): boolean {
  return observation.installId === award.installId ? writtenBefore(award, observation) : observation.at >= award.at;
}

export function reportedRecipient(award: AwardClaim, reports: readonly Observation[], index: CharacterIndex): string | null {
  if (!award.writer || award.winner !== null || award.ledger !== null || award.assigned !== null || award.refusal !== null) return null;
  const item = { itemId: award.itemId, itemName: award.itemName };

  return reports.find(report => report.slotKey === award.slotKey && sameItem(report, item) && deliveredAfter(report, award) && index.resolve(report.to) !== null)?.to ?? null;
}

export function copyObservations(award: Pick<AwardClaim, "itemId" | "itemName" | "slotKey">, observations: readonly Observation[]): readonly Observation[] {
  return observations.filter(observation => observation.slotKey === award.slotKey && sameItem(observation, award)).sort(byTime);
}

export function deliveryElsewhere(award: Pick<AwardClaim, "slotKey" | "itemId" | "itemName">, observations: readonly Observation[], index: CharacterIndex, winnerCharacter: number): Observation | null {
  return copyObservations(award, observations).find(observation => index.resolve(observation.to)?.id !== winnerCharacter) ?? null;
}

export function matchDelivery(award: AwardClaim, observations: readonly Observation[], index: CharacterIndex, winner: { readonly memberId: string; readonly id?: number } | null): DeliveryMatch {
  if (winner === null) return { kind: "none" };
  const copy = copyObservations(award, observations);

  const toWinner = (observation: Observation) => {
    const recipient = index.resolve(observation.to);

    return winner.id === undefined ? recipient?.memberId === winner.memberId : recipient?.id === winner.id;
  };

  const seen = copy.find(observation => toWinner(observation) && deliveredAfter(observation, award));
  const elsewhere = copy.filter(observation => !toWinner(observation));
  const first = elsewhere.find(observation => seen === undefined || byTime(observation, seen) < 0);

  if (first !== undefined) return { kind: "elsewhere", to: first.to };

  return seen === undefined ? { kind: "none" } : { kind: "seen", observation: seen, contradictions: elsewhere };
}
