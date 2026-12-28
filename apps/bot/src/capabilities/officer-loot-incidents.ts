import * as Context from "effect/Context";
import * as Match from "effect/Match";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type {
  AwardCopy,
  Incident,
  IncidentInput,
  RecordOutcome,
  ResolveOutcome,
} from "../stores/loot-records-store.ts";
import { INCIDENT_KINDS, type IncidentKind } from "../stores/incident-kinds.ts";
import type { Chat } from "./chat-tool.ts";
import { defineContract, implement, Refusal, refuse, strictFields, type Operation } from "./contract.ts";
import { Snowflake } from "./discord-id.ts";
import { effectParameters, ownAction, strictParameters, trimmedCodePoints, trimmedResult } from "./effect-parameters.ts";
import { LOOT_GEAR_OFFICER_ACCESS } from "./loot-access.ts";
import { type OfficerCheck, RaidId, requireOfficer } from "./raid-common.ts";

const READ = { readOnly: true } as const;

const WRITE = { readOnly: false } as const;

const MAX_RECORDS = 25;

const DEFAULT_INCIDENT_KIND = "other" as const;

const DEFAULT_INCIDENT_SHOW = "open" as const;

const RECORD_INCIDENT_KINDS = ["wrong_delivery", "correction", "undelivered", "other"] as const satisfies readonly IncidentKind[];

const INVALID_INCIDENT_ACTION = "Give action record or resolve. Nothing was changed.";

const INVALID_RECORD_INCIDENT = "Give what happened and the award copy or the item; kind, raid, fromMemberId and toMemberId are optional. Nothing was recorded.";

const INVALID_RESOLVE_INCIDENT = "Give the incident id and the resolution. Nothing was changed.";

const INVALID_LOOT_INCIDENTS = "Give show open, all or copies and an optional raid id. Nothing was read.";

const IncidentId = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }));

const IncidentText = trimmedCodePoints(1, 500);

const CopyKey = trimmedCodePoints(1, 100);

const RecordIncidentKind = Schema.Literals(RECORD_INCIDENT_KINDS).annotate({ default: DEFAULT_INCIDENT_KIND });

const IncidentItem = Schema.String.pipe(Schema.decodeTo(
  Schema.String.check(trimmedResult, Schema.isMaxCodePoints(100)),
  SchemaTransformation.trim(),
)).annotate({ default: "" });

const RecordIncidentInput = Schema.Struct({
  action: Schema.Literal("record"),
  kind: RecordIncidentKind.pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_INCIDENT_KIND))),
  item: IncidentItem.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
  summary: IncidentText,
  copy: Schema.optionalKey(CopyKey),
  raid: Schema.optionalKey(RaidId),
  fromMemberId: Schema.optionalKey(Snowflake),
  toMemberId: Schema.optionalKey(Snowflake),
});

const ResolveIncidentInput = Schema.Struct({
  action: Schema.Literal("resolve"),
  id: IncidentId,
  resolution: IncidentText,
});

const ManageLootIncidentInput = Schema.Union([RecordIncidentInput, ResolveIncidentInput]);

const ManageLootIncidentParameters = Schema.Struct({
  id: Schema.optionalKey(IncidentId),
  resolution: Schema.optionalKey(IncidentText),
  kind: Schema.optionalKey(RecordIncidentKind),
  item: Schema.optionalKey(IncidentItem),
  summary: Schema.optionalKey(IncidentText),
  copy: Schema.optionalKey(CopyKey),
  raid: Schema.optionalKey(RaidId),
  fromMemberId: Schema.optionalKey(Snowflake),
  toMemberId: Schema.optionalKey(Snowflake),
  action: Schema.Literals(["record", "resolve"]),
});

const LootIncidentsInput = Schema.Struct({
  show: Schema.Literals(["open", "all", "copies"]).annotate({ default: DEFAULT_INCIDENT_SHOW }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_INCIDENT_SHOW))),
  raid: Schema.optionalKey(RaidId),
});

function manageLootIncidentInvalidMessage(value: Schema.Json): string {
  return Match.value(ownAction(value)).pipe(
    Match.when("record", () => INVALID_RECORD_INCIDENT),
    Match.when("resolve", () => INVALID_RESOLVE_INCIDENT),
    Match.orElse(() => INVALID_INCIDENT_ACTION),
  );
}

const ManageLootIncidentOutput = Schema.Union([
  Schema.Struct({ outcome: Schema.Literals(["recorded", "already_recorded"]), id: Schema.Int, line: Schema.String, message: Schema.String }),
  Schema.Struct({ outcome: Schema.Literals(["resolved", "unchanged"]), line: Schema.String, message: Schema.String }),
]);

const LootIncidentsOutput = Schema.Union([
  Schema.Struct({
    copies: Schema.Array(Schema.Struct({
      copy: Schema.String,
      raid: Schema.Int,
      item: Schema.String,
      boss: Schema.String,
      winner: Schema.NullOr(Schema.String),
      state: Schema.Literals(["delivered", "unclaimed", "conflict", "undelivered"]),
      line: Schema.String,
    })),
  }),
  Schema.Struct({
    incidents: Schema.Array(Schema.Struct({
      id: Schema.Int,
      kind: Schema.Literals(INCIDENT_KINDS),
      raid: Schema.NullOr(Schema.Int),
      item: Schema.String,
      from: Schema.NullOr(Schema.String),
      to: Schema.NullOr(Schema.String),
      summary: Schema.String,
      source: Schema.Literals(["officer", "settlement"]),
      resolution: Schema.NullOr(Schema.String),
      line: Schema.String,
    })),
  }),
]);

type RecordRefusals = Readonly<Record<Exclude<RecordOutcome["outcome"], "recorded" | "already_recorded">, string>>;

export interface OfficerIncidentWriteJobs extends OfficerCheck {
  readonly record: (input: Omit<IncidentInput, "now">) => Operation<RecordOutcome>;
  readonly resolve: (input: { readonly id: number; readonly resolution: string }) => Operation<ResolveOutcome>;
  readonly incidentLine: (incident: Incident) => string;
  readonly refusals: RecordRefusals;
}

export class OfficerIncidentWrites extends Context.Service<OfficerIncidentWrites, OfficerIncidentWriteJobs>()("tiger/capabilities/OfficerIncidentWrites") {}

export class OfficerIncidentCall extends Context.Service<OfficerIncidentCall, {
  readonly callKey: () => Operation<string>;
}>()("tiger/capabilities/OfficerIncidentCall") {}

export interface OfficerIncidentReadJobs extends OfficerCheck {
  readonly recentCopies: (filter: { readonly raidId: number | null; readonly limit: number }) => Operation<readonly AwardCopy[] | null>;
  readonly list: (filter: { readonly open: boolean; readonly raidId: number | null; readonly limit: number }) => Operation<readonly Incident[] | null>;
  readonly incidentLine: (incident: Incident) => string;
  readonly copyLine: (copy: AwardCopy) => string;
  readonly notAuthorized: string;
}

export class OfficerIncidentReads extends Context.Service<OfficerIncidentReads, OfficerIncidentReadJobs>()("tiger/capabilities/OfficerIncidentReads") {}

const manageLootIncidentContract = defineContract({
  name: "manage_loot_incident",
  description: "Record a loot incident, or add the resolution of an open one. Give action. Action record writes to the append-only ledger, like /officer loot incident: give kind (wrong_delivery, correction, undelivered or other), summary (what happened), the award copy it is about as copy (the copy from loot_incidents with show copies; it names the item and the raid) or else item, and optionally raid (the raid id) and fromMemberId (who should have it, or had it) and toMemberId (who got it), as Discord ids. Action resolve adds the resolution of an open incident, once, like /officer loot resolve: give id (the incident id) and resolution (what the officers did); a resolution never changes after it is saved. Neither changes anybody's credit or turn, and the facts of an incident never change. Any officer or the GM.",
  access: LOOT_GEAR_OFFICER_ACCESS.manage_loot_incident,
  parameters: effectParameters(ManageLootIncidentParameters, strictFields),
  chat: { arguments: "required", invalid: manageLootIncidentInvalidMessage } as const satisfies Chat,
  input: ManageLootIncidentInput,
  decodeOptions: strictFields,
  output: ManageLootIncidentOutput,
  failure: Refusal,
  annotations: WRITE,
});

export const manageLootIncidentAction = implement(manageLootIncidentContract, args => Effect.gen(function*() {
  const jobs = yield* OfficerIncidentWrites;

  yield* requireOfficer(jobs);

  return yield* Match.value(args).pipe(
    Match.discriminatorsExhaustive("action")({
      record: current => Effect.gen(function*() {
        const call = yield* OfficerIncidentCall;
        const key = `chat:${yield* call.callKey()}`;

        const result = yield* jobs.record({
          kind: current.kind,
          raidId: current.raid ?? null,
          itemName: current.item,
          slotKey: current.copy ?? null,
          summary: current.summary,
          fromMemberId: current.fromMemberId ?? null,
          toMemberId: current.toMemberId ?? null,
          key,
        });

        if (!("incident" in result)) return yield* refuse(`${jobs.refusals[result.outcome]} Nothing was recorded.`);

        return {
          outcome: result.outcome,
          id: result.incident.id,
          line: jobs.incidentLine(result.incident),
          message: result.outcome === "recorded"
            ? "Incident recorded. It changes nobody's credit or turn."
            : "That incident was recorded already. Nothing new was recorded.",
        } as const;
      }),
      resolve: current => jobs.resolve({ id: current.id, resolution: current.resolution }).pipe(
        Effect.flatMap(result => Match.value(result).pipe(
          Match.when({ outcome: "not_authorized" }, () => refuse(`${jobs.refusals.not_authorized} Nothing was changed.`)),
          Match.when({ outcome: "invalid" }, () => refuse("Give the resolution in 1 to 500 letters. Nothing was changed.")),
          Match.when({ outcome: "not_found" }, () => refuse(`There is no incident #${current.id}. Nothing was changed.`)),
          Match.when({ outcome: "already_resolved" }, resolved => Effect.succeed({ outcome: "unchanged", line: jobs.incidentLine(resolved.incident), message: "That incident has a resolution already. It does not change." } as const)),
          Match.when({ outcome: "resolved" }, resolved => Effect.succeed({ outcome: "resolved", line: jobs.incidentLine(resolved.incident), message: "Resolution saved. It changes nobody's credit or turn." } as const)),
          Match.exhaustive,
        )),
      ),
    }),
  );
}));

const lootIncidentsContract = defineContract({
  name: "loot_incidents",
  description: "Read the loot incidents, newest first, like /officer loot incidents: show open (default) or all, and optionally one raid id. Each has its id, kind, item, from and to players, what happened and the resolution. With show copies, read the latest award copies that the settlement saw instead, newest first, like the award list of /officer loot incident: each has its copy key, item, boss, the player the rule picked, its state and the raid id. Give the copy key as copy to manage_loot_incident record, so an incident is about the right physical copy. Any officer or the GM.",
  access: LOOT_GEAR_OFFICER_ACCESS.loot_incidents,
  parameters: strictParameters(Schema.toType(LootIncidentsInput)),
  chat: { arguments: "required", invalid: INVALID_LOOT_INCIDENTS } as const satisfies Chat,
  input: LootIncidentsInput,
  decodeOptions: strictFields,
  output: LootIncidentsOutput,
  failure: Refusal,
  annotations: READ,
});

export const lootIncidentsAction = implement(lootIncidentsContract, args => Effect.gen(function*() {
  const jobs = yield* OfficerIncidentReads;

  yield* requireOfficer(jobs);

  if (args.show === "copies") {
    const copies = yield* jobs.recentCopies({ raidId: args.raid ?? null, limit: MAX_RECORDS });

    if (copies === null) return yield* refuse(jobs.notAuthorized);

    return {
      copies: copies.map(row => ({
        copy: row.slotKey,
        raid: row.raidId,
        item: row.itemName,
        boss: row.boss,
        winner: row.winnerName,
        state: row.state,
        line: jobs.copyLine(row),
      })),
    };
  }

  const rows = yield* jobs.list({ open: args.show === "open", raidId: args.raid ?? null, limit: MAX_RECORDS });

  if (rows === null) return yield* refuse(jobs.notAuthorized);

  return {
    incidents: rows.map(row => ({
      id: row.id,
      kind: row.kind,
      raid: row.raidId,
      item: row.itemName,
      from: row.fromName,
      to: row.toName,
      summary: row.summary,
      source: row.source,
      resolution: row.resolution,
      line: jobs.incidentLine(row),
    })),
  };
}));
