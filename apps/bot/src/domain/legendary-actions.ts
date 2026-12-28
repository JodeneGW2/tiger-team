import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import { isFinalLegendaryReceipt } from "@tiger/core/legendary-delivery";
import type { legendaryMemberInput, legendaryOfficerInput } from "@tiger/core/legendary-input";
import { legendaryStatusAtFreeze, type LegendaryMembershipFact } from "@tiger/core/legendary-snapshot";
import { QUALIFYING_RAIDS } from "@tiger/core/quartermaster";
import { looseStruct } from "@tiger/core/schema";
import { D1Failed, tryD1Sync as tryDecode } from "../stores/d1.ts";
import {
  LegendaryActionsStore,
  LegendaryActionsStoreError,
  type ActionActor,
  type SaveOptions,
  type WriteCondition,
} from "../stores/legendary-actions-store.ts";
import type { LegendaryEvidenceStore } from "../stores/legendary-evidence-store.ts";
import type { LegendaryPositionsStore, LegendaryPositionRow } from "../stores/legendary-positions-store.ts";
import type { LegendaryReconciliationStore } from "../stores/legendary-reconciliation-store.ts";
import type { QuartermasterStore } from "../stores/quartermaster-store.ts";
import { indexCharacters, mergeEvidence, parseEventContent } from "./addon-events.ts";
import { foldName } from "../stores/addon-wire.ts";
import {
  assignLegendaryPositions,
  readLegendaryPositions,
  resolveLegendarySeasonId,
} from "./legendary-positions.ts";
import { legendaryCopyDecisions, replayLegendaryRaid } from "./legendary-reconciliation.ts";
import { normalizeChainRole, normalizeChainClass, readChainSettings, toMembershipFact } from "./legendary-snapshot.ts";
import { copyKeySchema, legendaryTransferSchema } from "./legendary-wire.ts";
import { canRunLoot, creditedRaidCounts, creditedRaids } from "./quartermaster.ts";

export type LegendaryBoardStores = LegendaryActionsStore | LegendaryPositionsStore | QuartermasterStore;

export type LegendaryActionsStores = LegendaryBoardStores | LegendaryReconciliationStore | LegendaryEvidenceStore;

const mapLegendaryActionsError = (error: D1Failed): D1Failed =>
  error.cause instanceof LegendaryActionsStoreError
    ? new D1Failed({ operation: error.operation, cause: new Error(error.cause.reason) })
    : error;

const withActionsStore = <A>(
  run: (store: LegendaryActionsStore["Service"]) => Effect.Effect<A, D1Failed>,
): Effect.Effect<A, D1Failed, LegendaryActionsStore> =>
  Effect.flatMap(LegendaryActionsStore, run).pipe(Effect.mapError(mapLegendaryActionsError));

const REPLAY_ONLY: WriteCondition = { kind: "replay_only" };

const decodeCopyKey = Schema.decodeUnknownSync(copyKeySchema);

const decodeLegendaryTransfer = Schema.decodeUnknownSync(legendaryTransferSchema);

const inviteText = "You're invited to the Taldramir list. Confirm if you want the Bough when it's your turn.";

const checkText = "If you have or had the Bough, tell me with /me legendary.";

const NOTICE_MS = 72 * 3_600_000;

const IMMEDIATE_FIRST_PUBLISH_SLUG = "taldramir";

export type LegendaryBoardStatus = "pending_activation" | "active";

export interface LegendaryBoardEntry {
  readonly rank: number;
  readonly position: number;
  readonly name: string;
  readonly qualified: boolean;
}

export interface LegendaryBoard {
  readonly name: string;
  readonly version: number;
  readonly status: LegendaryBoardStatus;
  readonly entries: readonly LegendaryBoardEntry[];
}

function activeOpeningPositions(
  positions: readonly LegendaryPositionRow[],
  activeRoster: { has(memberId: string): boolean },
): ReadonlyMap<string, number> {
  const display = new Map<string, number>();

  for (const row of positions) {
    if (!activeRoster.has(row.member_id)) continue;
    display.set(row.member_id, display.size + 1);
  }

  return display;
}

function copyDecision(raidId: number, key: string) {
  return Effect.flatMap(legendaryCopyDecisions(raidId), decisions =>
    Effect.map(tryDecode("legendary-actions.decodeCopyKey", () => decodeCopyKey(key)), decoded => decisions.get(decoded)));
}

export function readLegendaryBoard(
  slug: string,
  seasonId: number,
  now: string,
  qualifiedMembers?: ReadonlySet<string>,
): Effect.Effect<LegendaryBoard | null, D1Failed, LegendaryBoardStores> {
  return Effect.gen(function* () {
    const chain = yield* withActionsStore(store => store.readBoardChain(slug, now));

    if (chain === null || chain.version === null || chain.active !== 1 || chain.classes === null || chain.roles === null || chain.components === null) {
      return null;
    }

    const { classes, roles, components } = chain;
    const settings = yield* tryDecode("legendary-actions.readChainSettings", () => readChainSettings({ classes, roles, components }));
    const allowedClasses = new Set(settings.classes);
    const allowedRoles = new Set(settings.roles);

    const [positions, mains, facts, pending, qualified] = yield* Effect.all([
      readLegendaryPositions(seasonId),
      withActionsStore(store => store.readBoardMains()),
      withActionsStore(store => store.readBoardFacts(chain.id)),
      withActionsStore(store => store.readBoardPendingWinners(chain.id)),
      qualifiedMembers !== undefined
        ? Effect.succeed(qualifiedMembers)
        : creditedRaidCounts(now, null, { kind: "published" }).pipe(Effect.map(counts => {
            const ids = new Set<string>();

            for (const [memberId, count] of counts) {
              if (count >= QUALIFYING_RAIDS) ids.add(memberId);
            }

            return ids;
          })),
    ], { concurrency: "unbounded" });

    const mainByMember = new Map(mains.map(member => [member.id, member]));
    const displayPositions = activeOpeningPositions(positions, mainByMember);
    const pendingWinners = new Set(pending);
    const factsByMember = new Map<string, LegendaryMembershipFact[]>();

    for (const record of facts) {
      const parsed = toMembershipFact(record, Date.parse(record.at));

      if (parsed === null) continue;
      const existing = factsByMember.get(record.member_id);

      if (existing === undefined) factsByMember.set(record.member_id, [parsed]);
      else existing.push(parsed);
    }

    const qualifiedEntries: { readonly position: number; readonly name: string; readonly qualified: true }[] = [];
    const recruitEntries: { readonly position: number; readonly name: string; readonly qualified: false }[] = [];

    for (const placed of positions) {
      if (pendingWinners.has(placed.member_id)) continue;
      const main = mainByMember.get(placed.member_id);
      const position = displayPositions.get(placed.member_id);

      if (main === undefined || position === undefined || main.first_name === null || main.last_name === null || main.class === null || main.role === null) continue;
      const name = `${main.first_name} ${main.last_name}`.trim();

      if (name === "") continue;

      if (!allowedClasses.has(normalizeChainClass(main.class)) || !allowedRoles.has(normalizeChainRole(main.role))) continue;

      const history = factsByMember.get(placed.member_id) ?? [];

      if (legendaryStatusAtFreeze(placed.member_id, Number.POSITIVE_INFINITY, history) !== "interested") continue;

      if (qualified.has(placed.member_id)) qualifiedEntries.push({ position, name, qualified: true });
      else recruitEntries.push({ position, name, qualified: false });
    }

    return {
      name: chain.name,
      version: chain.version,
      status: chain.activated === 1 ? "active" : "pending_activation",
      entries: [...qualifiedEntries, ...recruitEntries].map((entry, index) => ({
        rank: index + 1,
        position: entry.position,
        name: entry.name,
        qualified: entry.qualified,
      })),
    };
  });
}

const auditDecisionSchema = looseStruct({ record: looseStruct({
  loot_open_at: Schema.NullOr(Schema.Finite),
  audit: Schema.Array(looseStruct({ member: Schema.String, reason: Schema.String })),
}) });

const decodeAuditDecision = Schema.decodeUnknownSync(auditDecisionSchema);

export function legendaryStartNoticeId(chainId: number, channelId: string): string {
  return `legendary:activation-notice:${chainId}:${channelId}`;
}

const isActive = (memberId: string) => withActionsStore(store => store.isActiveMember(memberId));

const chainBySlug = (slug: string) => withActionsStore(store => store.readChainBySlug(slug));

const memberFacts = (chainId: number, memberId: string, viewerId: string) =>
  withActionsStore(store => store.readMemberFacts(chainId, memberId, viewerId));

const latest = (chainId: number, at?: string) => withActionsStore(store => store.readLatestVersion(chainId, at));

const copyOf = (chainId: number, copy: string, actorId: string) =>
  withActionsStore(store => store.readCopy(chainId, copy, actorId));

const hasSaved = (
  actor: ActionActor,
  chainId: number,
  memberId: string,
  kind: string,
  source: "member" | "officer" | "check",
  options: SaveOptions,
) => withActionsStore(store => store.hasSavedEvent(actor, chainId, memberId, kind, source, options));

function saveEvent(
  actor: ActionActor,
  chainId: number,
  memberId: string,
  kind: string,
  source: "member" | "officer" | "check",
  options: SaveOptions = {},
): Effect.Effect<number | null, D1Failed, LegendaryActionsStore | LegendaryReconciliationStore | LegendaryEvidenceStore> {
  return Effect.gen(function* () {
    const saved = yield* withActionsStore(store => store.saveEvent(actor, chainId, memberId, kind, source, options));

    if (saved === null) return null;

    if (saved.replayRaidId !== null) yield* replayLegendaryRaid(saved.replayRaidId, actor.now);

    return saved.id;
  });
}

function memberStatus(chainId: number, actor: ActionActor) {
  return Effect.gen(function* () {
    const seasonId = yield* resolveLegendarySeasonId();

    const [facts, positions, activeRaidMembers, count, current, pending] = yield* Effect.all([
      memberFacts(chainId, actor.memberId, actor.memberId),
      seasonId === null ? Effect.succeed<readonly LegendaryPositionRow[]>([]) : readLegendaryPositions(seasonId),
      seasonId === null
        ? Effect.succeed(new Set<string>())
        : withActionsStore(store => store.readActiveRaidMemberIds()).pipe(Effect.map(ids => new Set(ids))),
      creditedRaids(actor.memberId, actor.now, { kind: "viewer", viewerId: actor.memberId }),
      latest(chainId, actor.now),
      withActionsStore(store => store.readMainEligibility(actor.memberId)),
    ], { concurrency: "unbounded" });

    const displayPosition = activeOpeningPositions(positions, activeRaidMembers).get(actor.memberId);
    const position = displayPosition === undefined ? null : { position: displayPosition };

    const voided = new Set(facts.flatMap(row => row.kind === "holder_void" ? [row.voids_id] : []));
    const holders = facts.filter(row => row.kind === "holder" && !voided.has(row.id));
    const interest = facts.findLast(row => row.kind === "opt_in" || row.kind === "leave");
    const role = pending === null ? "dps" : normalizeChainRole(pending.role);
    const version = current === null ? null : yield* tryDecode("legendary-actions.readChainSettings", () => readChainSettings(current));
    const eligible = current?.active === 1 && pending !== null && version !== null && version.roles.includes(role) && version.classes.includes(normalizeChainClass(pending.class));
    const unresolved = yield* withActionsStore(store => store.readOpenWinnerCopies(chainId, actor.memberId));

    return {
      position,
      qualified: count >= QUALIFYING_RAIDS,
      eligible,
      retired: current?.active === 0,
      interested: interest?.kind === "opt_in",
      holders,
      unresolved: [...unresolved],
    };
  });
}

function activationEvidence(chainId: number, actor: ActionActor) {
  return Effect.gen(function* () {
    const ids = [266151, 266152, 266153];
    const rows = yield* withActionsStore(store => store.readActivationEvents());
    const characters = yield* withActionsStore(store => store.readAllCharacters());
    const people = indexCharacters(characters);

    const filtered = rows.flatMap(row => {
      const content = parseEventContent(row.payload);

      return content === null ? [] : [{
        eventId: row.event_id,
        installId: row.install_id,
        seq: row.seq,
        at: row.at,
        memberId: row.member_id,
        content,
        raidId: row.raid_id,
        raidStart: row.raid_start ?? undefined,
      }];
    });

    const verified = new Set<string>();

    for (const raidId of new Set(filtered.map(row => row.raidId))) {
      if (raidId === null) continue;
      const evidence = mergeEvidence(filtered.filter(row => row.raidId === raidId), people);

      for (const given of evidence.observations) {
        if (given.slotKey === null || given.itemId === null || !ids.includes(given.itemId)) continue;
        const award = evidence.awards.find(row => row.writer && row.refusal === null && row.slotKey === given.slotKey && row.itemId === given.itemId);
        const winner = award?.winner == null ? null : people.resolve(award.winner);
        const recipient = people.resolve(given.to);

        if (!award || award.installId !== given.installId || !winner || !recipient) continue;
        const copy = `${raidId}:activation:${award.itemId}:1` as const;

        const final = isFinalLegendaryReceipt({
          kind: "given", copy, itemId: given.itemId, slot: given.slotKey, to: foldName(given.to), recipient: recipient.memberId,
          writerMain: "", authority: "writer", at: given.at, seq: given.seq, installId: given.installId,
        }, { copy, itemId: award.itemId, winner: winner.memberId, main: foldName(winner.name), slots: new Set([award.slotKey]),
          at: award.at, seq: award.seq, installId: award.installId });

        if (!final) continue;
        const stamp = `check:${given.eventId}`;
        const holder = yield* saveEvent({ ...actor, key: stamp }, chainId, recipient.memberId, "holder", "check", { evidence: given.eventId, raid: raidId });

        if (holder !== null) verified.add(given.eventId);
      }
    }

    const list: string[] = [];

    for (const { content, eventId, raidId } of filtered) {
      const raid = raidId === null ? "Unknown raid" : `Raid #${raidId}`;

      if (content.kind === "given" && content.item_id != null && ids.includes(content.item_id)) {
        const status = verified.has(eventId) ? "Verified receipt" : "Check this receipt";
        list.push(`${raid} · ${content.name} to ${content.to} · ${status} · ${eventId}`);
      }

      if (content.kind === "loot_seen") {
        for (const item of content.items) {
          if (ids.includes(item.item_id)) list.push(`${raid} · Saw ${item.name} · ${eventId}`);
        }
      }
    }

    const incidents = yield* withActionsStore(store => store.readUnassignedBoughIncidents());

    for (const incident of incidents) {
      const raid = incident.raid_id === null ? "Unknown raid" : `Raid #${incident.raid_id}`;
      list.push(`${raid} · ${incident.item_name} · Incident #${incident.id} has no recipient`);
    }

    return { verified: verified.size, list };
  });
}

export function readLegendaryState(
  actorId: string,
  slug: string,
  raid: number | undefined,
  page: number,
  now: string,
  copy?: string,
) {
  return Effect.gen(function* () {
    if (!(yield* isActive(actorId))) return null;
    const chain = yield* chainBySlug(slug);

    if (chain === null) return null;
    const versions = yield* withActionsStore(store => store.readVersions(chain.id));
    const seasonId = yield* resolveLegendarySeasonId();
    const positions = seasonId === null ? [] : yield* readLegendaryPositions(seasonId);

    const profiles = positions.length === 0
      ? new Map<string, { readonly display_name: string; readonly main: string | null }>()
      : new Map((yield* withActionsStore(store => store.readMemberProfiles(positions.map(row => row.member_id)))).map(row => [row.id, { display_name: row.display_name, main: row.main }] as const));

    const displayPositions = activeOpeningPositions(positions, profiles);

    const list = positions.flatMap(row => {
      const profile = profiles.get(row.member_id);
      const position = displayPositions.get(row.member_id);

      return profile === undefined || profile.main === null || position === undefined ? [] : [{
        position,
        basis: row.basis,
        recorded_at: row.recorded_at,
        display_name: profile.display_name,
        id: row.member_id,
        main: profile.main,
      }];
    });

    const copies = yield* withActionsStore(store => store.readCopies(chain.id, raid, copy, actorId, copy === undefined ? page * 18 : 0));
    const reports = yield* withActionsStore(store => store.readReports(raid, actorId, page * 18));
    const auditRaid = copies[0]?.raid_id ?? raid;

    const incidents = (copy === undefined && raid === undefined) || auditRaid === undefined
      ? []
      : yield* withActionsStore(store => store.readIncidents(auditRaid, actorId, copy));

    const counts = yield* creditedRaidCounts(now, null, { kind: "viewer", viewerId: actorId });

    const ordered = list.map(row => ({ ...row, tier: (counts.get(row.id) ?? 0) >= QUALIFYING_RAIDS ? "qualified" : "recruit" }))
      .sort((a, b) => Number(a.tier === "recruit") - Number(b.tier === "recruit") || a.position - b.position);

    const detailed = yield* Effect.all(copies.map(row => Effect.gen(function* () {
      if (row.decision === null || copy === undefined) return row;
      const decisionJson = row.decision;
      const detail = yield* tryDecode("legendary-actions.decodeAuditDecision", () => decodeAuditDecision(JSON.parse(decisionJson)));

      if (detail.record.loot_open_at === null) return row;
      const lootOpenAt = detail.record.loot_open_at;
      const other = yield* withActionsStore(store => store.readConcurrentRosters(row.raid_id, lootOpenAt, actorId));

      const amended = detail.record.audit.map(member => {
        if (member.reason !== "No raid group record at loot open") return member;

        const record = other.find(event => {
          const roster = parseEventContent(event.payload);

          return roster?.kind === "roster" && roster.members.some(entry => foldName(entry.name) === foldName(member.member));
        });

        return record === undefined ? member : { ...member, reason: `In raid #${record.id} at <t:${record.at}:t>` };
      });

      return { ...row, decision: JSON.stringify({ ...detail, record: { ...detail.record, audit: amended } }) };
    })), { concurrency: "unbounded" });

    return { chain, versions, list: ordered.slice(page * 18, page * 18 + 18), copies: detailed, reports, incidents };
  });
}

export function runLegendaryMemberAction(
  actor: ActionActor,
  slug: string,
  input: typeof legendaryMemberInput.Type,
) {
  return Effect.gen(function* () {
    const chain = yield* chainBySlug(slug);

    if (chain === null || !(yield* isActive(actor.memberId))) return { text: "I couldn't find your Legendary record." };

    if (input.action === "status") {
      const status = yield* memberStatus(chain.id, actor);
      const position = status.position === null ? "Your season position will show after the next freeze." : `Season position #${status.position.position}`;

      const stateOf = () => {
        if (status.holders.length > 0) return `You have the Bough. Holder record #${status.holders.at(-1)?.id}.`;

        if (status.unresolved.length > 0) return `Still waiting for ${status.unresolved.join(", ")}.`;

        return status.interested ? "You're on the list." : "You can join the list here.";
      };

      const state = stateOf();

      const eligibility = status.retired ? "This Legendary list is retired." :
        status.eligible ? "Your main is eligible." : "Your current main or role is ineligible.";

      return { text: `${position}\n${eligibility} ${state}`, status };
    }

    if (input.action === "join" || input.action === "leave") {
      const saved = yield* saveEvent(actor, chain.id, actor.memberId, input.action === "join" ? "opt_in" : "leave", "member");

      return { text: saved === null ? "I couldn't save that." : input.action === "join" ? "You're in. The next raid that freezes uses your change." : "You're off the list from the next freeze." };
    }

    if (input.action === "confirm_invite" || input.action === "confirm_void") {
      const facts = yield* memberFacts(chain.id, actor.memberId, actor.memberId);
      const row = facts.find(row => row.id === input.record && row.kind === (input.action === "confirm_invite" ? "invite" : "holder"));

      if (!row) return { text: "I couldn't find that record for you." };

      const saved = yield* saveEvent(
        { ...actor, key: `${input.action}:${row.id}` },
        chain.id,
        actor.memberId,
        input.action === "confirm_invite" ? "opt_in" : "confirm_void",
        "member",
        { ref: row.id },
      );

      return { text: saved === null ? "I couldn't save that." : input.action === "confirm_invite" ? "You're in. The next raid that freezes uses your change." : "I saved your confirmation. An officer can now correct the record." };
    }

    if (input.action === "confirm_transfer") {
      const changes = yield* withActionsStore(store => store.readCorrectiveTransfer(input.record, chain.id, actor.memberId));

      if (changes === null) return { text: "I couldn't find that transfer." };
      const transfer = yield* tryDecode("legendary-actions.decodeLegendaryTransfer", () => decodeLegendaryTransfer(JSON.parse(changes.evidence)));
      const side = transfer.giver === actor.memberId ? "transfer_giver" : transfer.recipient === actor.memberId ? "transfer_recipient" : null;

      if (side === null) return { text: "That transfer belongs to other members." };

      const saved = yield* saveEvent(actor, chain.id, actor.memberId, side, "member", {
        ref: input.record,
        raid: changes.raid_id,
        copy: changes.copy_key,
        condition: { kind: "held_transfer", recordId: input.record, chainId: chain.id, viewerId: actor.memberId },
      });

      return { text: saved === null ? "I couldn't save that." : "I saved your confirmation." };
    }

    let key = input.copy;

    if (input.action === "declare" && key === undefined) {
      const declared = yield* withActionsStore(store => store.readDeclaration(actor.key, chain.id, actor.memberId));
      const open = declared === null ? (yield* memberStatus(chain.id, actor)).unresolved : [];

      if (open.length > 1) return { text: "You have more than one open award. Give the copy key to tell me which Bough you received." };
      key = declared?.copy_key ?? open[0];
    }

    const copy = key === undefined ? null : yield* copyOf(chain.id, key, actor.memberId);

    if (key !== undefined) {
      if (copy === null) return { text: "I couldn't find that copy." };
      const decision = yield* copyDecision(copy.raid_id, key);

      if (decision?.winner !== actor.memberId) return { text: "That copy was offered to a different member." };
    }

    const copyCondition: WriteCondition | undefined = copy === null || key === undefined ? undefined : {
      kind: "awarded_copy", chainId: chain.id, copyKey: key, raidId: copy.raid_id, winnerId: actor.memberId, viewerId: actor.memberId, unresolvedOnly: false,
    };

    if (input.action === "non_receipt") {
      if (copy === null) return { text: "Pick the copy you didn't receive." };
      const saved = yield* saveEvent(actor, chain.id, actor.memberId, "member_non_receipt", "member", { copy: input.copy, raid: copy.raid_id, condition: copyCondition });

      return { text: saved === null ? "I couldn't save that." : "I saved your report. An officer needs to confirm it after the evidence deadline." };
    }

    const saved = copy === null
      ? yield* saveEvent(actor, chain.id, actor.memberId, "holder", "member", { evidence: "declared" })
      : yield* saveEvent({ ...actor, key: `${actor.key}:receipt` }, chain.id, actor.memberId, "member_receipt", "member", { copy: key, raid: copy.raid_id, condition: copyCondition });

    return { text: saved === null ? "I couldn't save that." : "I recorded that you have the Bough." };
  });
}

export type LegendaryOfficerResult =
  | { readonly text: string }
  | { readonly text: string; readonly post: string }
  | { readonly text: string; readonly dm: { readonly memberId: string; readonly text: string; readonly button: "invite" | "void"; readonly id: number } }
  | { readonly text: string; readonly notice: { readonly text: string; readonly users: string[]; readonly id: number } };

export function runLegendaryOfficerAction(
  noticeChannel: string | null | undefined,
  actor: ActionActor,
  slug: string,
  input: typeof legendaryOfficerInput.Type,
): Effect.Effect<LegendaryOfficerResult, D1Failed, LegendaryActionsStores> {
  return Effect.gen(function* () {
    const chain = yield* chainBySlug(slug);

    if (chain === null || !(yield* canRunLoot({ member_id: actor.memberId }))) return { text: "The Guild Master or Loot & Gear Officer can do this." };

    return yield* Match.value(input).pipe(
      Match.discriminator("action")("publish", "change", "retire", command => Effect.gen(function* () {
        const receipt = yield* withActionsStore(store => store.readVersionReceipt(actor.key, chain.id, actor.memberId));

        if (receipt !== null) {
          const timestamp = `<t:${Math.floor(Date.parse(receipt.effective_at) / 1000)}:F>`;
          const timing = receipt.effective_at === receipt.at ? "It takes effect at" : "Its notice period ends at";

          return { post: receipt.announcement, text: `Version ${receipt.version} was saved. ${timing} ${timestamp}.` };
        }

        const previous = yield* latest(chain.id);

        if ((command.action === "publish") !== (previous === null)) return { text: previous === null ? "Publish the first version first." : "This chain already has a version. Use change." };

        const current = previous === null ? null : yield* tryDecode("legendary-actions.readChainSettings", () => readChainSettings(previous));
        const settings = command.action === "retire" ? current : command;

        if (settings === null) return { text: "Publish the first version first." };
        const immediate = command.action === "publish" && slug === IMMEDIATE_FIRST_PUBLISH_SLUG;
        const effective = immediate ? actor.now : new Date(Date.parse(actor.now) + NOTICE_MS).toISOString();
        const next = 1 + (previous?.version ?? 0);
        const members = yield* withActionsStore(store => store.readEligibleMains());

        const changes = members.flatMap(member => {
          const role = normalizeChainRole(member.role);
          const className = normalizeChainClass(member.class);
          const earlier = previous?.active === 1 && current?.roles.includes(role) && current.classes.includes(className);
          const later = command.action !== "retire" && settings.classes.includes(className) && settings.roles.includes(role);

          return earlier === later ? [] : [`${member.name} ${later ? "becomes eligible" : "loses eligibility"}`];
        });

        const post = [`${chain.name} version ${next} applies at the first raid freeze after <t:${Math.floor(Date.parse(effective) / 1000)}:F>. ${command.reason}`,
          ...changes].join("\n").slice(0, 1_950);

        const inserted = yield* withActionsStore(store => store.insertVersion({
          chainId: chain.id,
          version: next,
          active: command.action === "retire" ? 0 : 1,
          classesJson: JSON.stringify(settings.classes),
          rolesJson: JSON.stringify(settings.roles),
          componentsJson: JSON.stringify(settings.components),
          memberId: actor.memberId,
          reason: command.reason,
          at: actor.now,
          effectiveAt: effective,
          requestKey: actor.key,
          announcement: post,
        }));

        if (!inserted) return { text: "The version changed while I was saving it. Check the current version." };

        return { text: post, post };
      })),
      Match.discriminatorsExhaustive("action")({
        invite: command => Effect.gen(function* () {
          const id = yield* saveEvent(actor, chain.id, command.memberId, "invite", "officer", { reason: command.reason });

          return id === null ? { text: "I couldn't find that active member." } : { text: "I saved the invitation. The member needs to confirm it.", dm: { memberId: command.memberId, text: inviteText, button: "invite" as const, id } };
        }),
        holder_void: command => Effect.gen(function* () {
          const correction = (saved: number | null) => {
            const text = saved === null ? "I couldn't save the correction." : `I corrected holder record #${command.record} with the member's confirmation.`;

            return saved === null ? { text } : { text, post: text };
          };

          const row = yield* withActionsStore(store => store.readActiveHolder(command.record, chain.id));

          if (row === null) {
            const holder = yield* withActionsStore(store => store.readHolderEvent(command.record, chain.id));

            if (holder === null || holder.member_id === actor.memberId) return { text: "I couldn't find that active holder record." };
            const options: SaveOptions = { ref: command.record, reason: command.reason, raid: holder.raid_id ?? undefined, condition: REPLAY_ONLY };

            if (!(yield* hasSaved(actor, chain.id, holder.member_id, "holder_void", "officer", options))) {
              return { text: "I couldn't find that active holder record." };
            }

            const saved = yield* saveEvent(actor, chain.id, holder.member_id, "holder_void", "officer", options);

            return correction(saved);
          }

          if (row.member_id === actor.memberId) return { text: "Another Loot & Gear Officer or the Guild Master needs to record your correction." };
          const confirmation = (yield* memberFacts(chain.id, row.member_id, actor.memberId)).some(fact => fact.kind === "confirm_void" && fact.voids_id === command.record && fact.by === row.member_id);

          if (!confirmation) return { text: "The member needs to confirm first.", dm: { memberId: row.member_id, text: "Confirm if this Bough holder record is incorrect.", button: "void" as const, id: command.record } };

          const saved = yield* saveEvent(
            actor,
            chain.id,
            row.member_id,
            "holder_void",
            "officer",
            row.raid_id === null ? { ref: command.record, reason: command.reason } : { ref: command.record, reason: command.reason, raid: row.raid_id },
          );

          return correction(saved);
        }),
        non_receipt: command => Effect.gen(function* () {
          const copy = yield* copyOf(chain.id, command.copy, actor.memberId);

          if (copy === null || Date.parse(actor.now) <= Date.parse(copy.ends_at) + 6 * 3_600_000) return { text: "Wait until the evidence deadline of that raid has passed." };
          const decision = yield* copyDecision(copy.raid_id, command.copy);

          if (decision?.winner == null || !decision.unresolved) return { text: "That copy has no pending award." };

          if (decision.winner === actor.memberId) return { text: "Another Loot & Gear Officer or the Guild Master needs to confirm your report." };

          const declared = (yield* memberFacts(chain.id, decision.winner, actor.memberId)).some(row => row.kind === "member_non_receipt" && row.copy_key === command.copy);

          if (!declared) return { text: "The member needs to tell me they didn't receive this copy first." };

          const saved = yield* saveEvent(actor, chain.id, decision.winner, "non_receipt", "officer", {
            reason: command.reason,
            copy: command.copy,
            raid: copy.raid_id,
            condition: {
              kind: "awarded_copy", chainId: chain.id, copyKey: command.copy, raidId: copy.raid_id,
              winnerId: decision.winner, viewerId: actor.memberId, unresolvedOnly: true,
            },
          });

          return { text: saved === null ? "I couldn't save that." : "I recorded that the member didn't receive the Bough." };
        }),
        writer_lost: command => Effect.gen(function* () {
          const endsAt = yield* withActionsStore(store => store.readRaidEndsAt(command.raidId));

          if (endsAt === null || Date.parse(actor.now) <= Date.parse(endsAt) + 6 * 3_600_000) {
            return { text: "That writer has no open gap after the evidence deadline." };
          }

          const hasGap = yield* withActionsStore(store => store.hasOpenWriterGap(command.raidId, command.installId));
          const options: SaveOptions = { raid: command.raidId, evidence: command.installId, reason: command.reason };

          if (!hasGap && !(yield* hasSaved(actor, chain.id, actor.memberId, "writer_lost", "officer", options))) {
            return { text: "That writer has no open gap after the evidence deadline." };
          }

          const saved = yield* saveEvent(actor, chain.id, actor.memberId, "writer_lost", "officer", {
            ...options,
            condition: !hasGap ? REPLAY_ONLY : { kind: "open_writer_gap", raidId: command.raidId, installId: command.installId },
          });

          return { text: saved === null ? "I couldn't save that." : "I recorded the lost writer. The raid report still shows the gap." };
        }),
        transfer: command => Effect.gen(function* () {
          const copy = yield* copyOf(chain.id, command.copy, actor.memberId);

          if (copy === null) return { text: "I couldn't find that copy." };
          const decision = yield* copyDecision(copy.raid_id, command.copy);
          const correct = decision?.correction ?? (decision?.winner == null || decision.main === null ? null : { memberId: decision.winner, main: decision.main });

          if (!correct) return { text: "The record does not show a transfer to a different member." };

          const holder = yield* withActionsStore(store => store.readOtherActiveHolder(chain.id, command.copy, correct.memberId));

          if (holder === null) return { text: "The record does not show a transfer to a different member." };
          const main = correct.main;

          const id = yield* saveEvent(actor, chain.id, holder.member_id, "corrective_transfer", "officer", {
            raid: copy.raid_id,
            copy: command.copy,
            reason: command.reason,
            evidence: JSON.stringify({ originalReceiptId: holder.evidence, giver: holder.member_id, recipient: correct.memberId, recipientMain: foldName(main) }),
            condition: { kind: "active_holder", chainId: chain.id, copyKey: command.copy, memberId: holder.member_id, evidence: holder.evidence },
          });

          return { text: id === null ? "I couldn't save that." : `The record gives the copy to ${main}. If the game permits the trade, ask both members to confirm transfer #${id}.` };
        }),
        transfer_impossible: command => Effect.gen(function* () {
          const row = yield* withActionsStore(store => store.readTransferEvent(command.record, chain.id));

          if (row === null) return { text: "I couldn't find that transfer." };
          const saved = yield* saveEvent(actor, chain.id, row.member_id, "transfer_impossible", "officer", { ref: command.record, raid: row.raid_id, copy: row.copy_key, reason: command.reason });

          return { text: saved === null ? "I couldn't save that." : "I recorded that the transfer was not possible." };
        }),
        import: command => Effect.gen(function* () {
          const hasPkg = yield* withActionsStore(store => store.hasPackage(command.raidId, command.installId));

          return !hasPkg ? { text: "I couldn't verify a package for that install and raid." } :
            { text: `Use the uploader's stand-in import for raid #${command.raidId}. It keeps the original install and event numbers.` };
        }),
        check: command => Effect.gen(function* () {
          yield* assignLegendaryPositions(actor.now, actor.now);
          const evidence = yield* activationEvidence(chain.id, actor);
          const interested = yield* withActionsStore(store => store.readInterestedMembers(chain.id));
          const start = ((command.page ?? 1) - 1) * 6;
          const page = evidence.list.slice(start, start + 6);
          const more = evidence.list.length > start + 6 ? `Run check with details {"page":${(command.page ?? 1) + 1}} for more.` : "";

          return {
            text: [`I found ${evidence.verified} verified receipts in ${evidence.list.length} records.`, ...page, more].filter(Boolean).join("\n"),
            notice: { text: checkText, users: [...interested], id: chain.id },
          };
        }),
        activate: command => Effect.gen(function* () {
          const isSaved = () => withActionsStore(store => store.hasActivation(chain.id));
          const alreadySaved = { text: "The start checks are already saved. I kept the original record." };

          if (yield* isSaved()) return alreadySaved;
          const config = yield* latest(chain.id);
          const seasonId = yield* withActionsStore(store => store.readOpenSeasonWithOrder());

          if (seasonId === null) return { text: "The open season needs its saved opening order." };

          const orderValid = yield* readLegendaryPositions(seasonId).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          );

          if (!orderValid) {
            return { text: "I could not verify the opening order. Check the saved season record before activation." };
          }

          if (config === null || config.active !== 1) return { text: "Publish an active version first." };

          if (!noticeChannel) return { text: "Set the loot standings announcement channel first." };

          const hasNotice = yield* withActionsStore(store => store.hasCompletedJob(legendaryStartNoticeId(chain.id, noticeChannel)));
          const hasMissed = yield* withActionsStore(store => store.hasMissedActivationDm(chain.id));

          if (!hasNotice || hasMissed) return { text: "Run the start check and wait for the notice and member messages to finish." };
          yield* activationEvidence(chain.id, actor);

          const inserted = yield* withActionsStore(store => store.insertActivation(chain.id, actor.memberId, actor.now, JSON.stringify(command.checks)));

          if (!inserted) {
            return (yield* isSaved()) ? alreadySaved : { text: "I couldn't save the start checks. Check your Loot & Gear duty." };
          }

          return { text: "I recorded the start checks. The chain applies from the first eligible freeze." };
        }),
      }),
    );
  });
}
