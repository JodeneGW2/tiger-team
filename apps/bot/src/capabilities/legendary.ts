import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { copyKeyPattern, type legendaryMemberInput, type legendaryOfficerInput } from "@tiger/core/legendary-input";
import type { Chat } from "./chat-tool.ts";
import { defineContract, implement, Refusal, refuse, strictFields, type Operation } from "./contract.ts";
import { effectParameters, orderParameters, ownAction, strictParameters, trimmedCodePoints } from "./effect-parameters.ts";
import { LOOT_GEAR_ACCESS } from "./loot-access.ts";
import { type OfficerCheck, requireOfficer } from "./raid-common.ts";

export const DEFAULT_LEGENDARY_CHAIN = "taldramir";

export type LegendaryMemberInput = typeof legendaryMemberInput.Type;

export type LegendaryOfficerInput = typeof legendaryOfficerInput.Type;

const READ = { readOnly: true } as const;

const WRITE = { readOnly: false } as const;

const MAX_READ_PAGE = 10_000;

const READ_INVALID = "Give a raid number or page number.";

const READ_MISSING = "I couldn't find that Legendary list.";

const MEMBER_INVALID = "Give the action and, when it needs one, the copy key or record number.";

const OFFICER_INVALID = "Give the Legendary action and its required details.";

const OFFICER_UNAVAILABLE = "The Legendary command is unavailable here.";

const MEMBER_ACTIONS = [
  "status", "join", "leave", "confirm_invite", "confirm_void", "declare", "non_receipt", "confirm_transfer",
] as const satisfies readonly LegendaryMemberInput["action"][];

const OFFICER_ACTIONS = [
  "publish", "change", "retire", "invite", "holder_void", "non_receipt", "writer_lost", "transfer", "transfer_impossible", "check", "import", "activate",
] as const satisfies readonly LegendaryOfficerInput["action"][];

const ALLOWED_MEMBER_ACTIONS: ReadonlySet<string> = new Set(MEMBER_ACTIONS);

const ALLOWED_OFFICER_ACTIONS: ReadonlySet<string> = new Set(OFFICER_ACTIONS);

function actionChoice(actions: readonly string[]): string {
  return `Give action ${actions.slice(0, -1).join(", ")} or ${actions.at(-1)}. Nothing was changed.`;
}

function groupInvalidMessage(actions: ReadonlySet<string>, choice: string, invalid: string) {
  return (value: Schema.Json): string => {
    const action = ownAction(value);

    return action !== undefined && actions.has(action) ? invalid : choice;
  };
}

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

const bareAction = <const Name extends string>(action: Name) => Schema.Struct({ action: Schema.Literal(action) });

const recordAction = <const Name extends string>(action: Name) => Schema.Struct({ action: Schema.Literal(action), record: PositiveInt });

const CopyKey = Schema.String.check(Schema.isPattern(copyKeyPattern));

const Reason = trimmedCodePoints(1, 500);

const MemberId = Schema.String.check(Schema.isMinCodePoints(1), Schema.isMaxCodePoints(64));

const InstallId = Schema.String.check(Schema.isMinCodePoints(16), Schema.isMaxCodePoints(64));

const ClassName = Schema.String.check(Schema.isPattern(/^[A-Z]+$/u));

const Classes = Schema.Array(ClassName).check(Schema.isMinLength(1), Schema.isMaxLength(16));

const Roles = Schema.Array(Schema.Literals(["tank", "healer", "dps"])).check(Schema.isMinLength(1), Schema.isMaxLength(3));

const Components = Schema.Array(Schema.Struct({ item_id: PositiveInt, quantity: PositiveInt })).check(Schema.isMaxLength(40));

const Checks = Schema.Struct({ F1: Reason, F2: Reason, F3: Reason, F4: Reason });

const ReadInput = Schema.Struct({
  raid: Schema.optionalKey(PositiveInt),
  page: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_READ_PAGE }))
    .annotate({ default: 1 })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
  copy: Schema.optionalKey(Schema.String.check(Schema.isMaxCodePoints(140))),
});

const MemberInput = Schema.Union([
  bareAction("status"),
  bareAction("join"),
  bareAction("leave"),
  recordAction("confirm_invite"),
  recordAction("confirm_void"),
  Schema.Struct({ action: Schema.Literal("declare"), copy: Schema.optionalKey(CopyKey) }),
  Schema.Struct({ action: Schema.Literal("non_receipt"), copy: CopyKey }),
  recordAction("confirm_transfer"),
]);

const MemberParameters = Schema.Struct({
  record: Schema.optionalKey(PositiveInt),
  copy: Schema.optionalKey(CopyKey),
  action: Schema.Literals(MEMBER_ACTIONS),
});

const OfficerInput = Schema.Union([
  Schema.Struct({ action: Schema.Literals(["publish", "change"]), reason: Reason, classes: Classes, roles: Roles, components: Components }),
  Schema.Struct({ action: Schema.Literal("retire"), reason: Reason }),
  Schema.Struct({ action: Schema.Literal("invite"), memberId: MemberId, reason: Reason }),
  Schema.Struct({ action: Schema.Literal("holder_void"), record: PositiveInt, reason: Reason }),
  Schema.Struct({ action: Schema.Literal("non_receipt"), copy: CopyKey, reason: Reason }),
  Schema.Struct({ action: Schema.Literal("writer_lost"), raidId: PositiveInt, installId: InstallId, reason: Reason }),
  Schema.Struct({ action: Schema.Literal("transfer"), copy: CopyKey, reason: Reason }),
  Schema.Struct({ action: Schema.Literal("transfer_impossible"), record: PositiveInt, reason: Reason }),
  Schema.Struct({ action: Schema.Literal("check"), page: Schema.optionalKey(PositiveInt) }),
  Schema.Struct({ action: Schema.Literal("import"), raidId: PositiveInt, installId: InstallId }),
  Schema.Struct({ action: Schema.Literal("activate"), checks: Checks }),
]);

const OfficerParameters = Schema.Struct({
  checks: Schema.optionalKey(Checks),
  raidId: Schema.optionalKey(PositiveInt),
  installId: Schema.optionalKey(InstallId),
  page: Schema.optionalKey(PositiveInt),
  record: Schema.optionalKey(PositiveInt),
  reason: Schema.optionalKey(Reason),
  copy: Schema.optionalKey(CopyKey),
  memberId: Schema.optionalKey(MemberId),
  classes: Schema.optionalKey(Classes),
  roles: Schema.optionalKey(Roles),
  components: Schema.optionalKey(Components),
  action: Schema.Literals(OFFICER_ACTIONS),
});

const ChainSummary = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  precursor_id: Schema.Int,
});

const ChainVersion = Schema.Struct({
  version: Schema.Int,
  active: Schema.Int,
  classes: Schema.String,
  roles: Schema.String,
  components: Schema.String,
  effective_at: Schema.String,
});

const ChainListEntry = Schema.Struct({
  position: Schema.Int,
  basis: Schema.String,
  recorded_at: Schema.String,
  display_name: Schema.String,
  id: Schema.String,
  main: Schema.String,
  tier: Schema.String,
});

const ChainCopy = Schema.Struct({
  copy_key: Schema.String,
  raid_id: Schema.Int,
  title: Schema.String,
  decision: Schema.NullOr(Schema.String),
});

const ChainReport = Schema.Struct({
  raid_id: Schema.Int,
  state: Schema.String,
  gaps: Schema.String,
});

const ChainIncident = Schema.Struct({
  kind: Schema.String,
  superseded_at: Schema.NullOr(Schema.String),
  resolved_at: Schema.NullOr(Schema.String),
  pending: Schema.Int,
});

const LegendaryReadOutput = Schema.Struct({
  chain: ChainSummary,
  versions: Schema.Array(ChainVersion),
  list: Schema.Array(ChainListEntry),
  copies: Schema.Array(ChainCopy),
  reports: Schema.Array(ChainReport),
  incidents: Schema.Array(ChainIncident),
});

export type LegendaryReadResult = typeof LegendaryReadOutput.Type;

export interface LegendaryReadQuery {
  readonly raid: number | undefined;
  readonly page: number;
  readonly copy: string | undefined;
}

export interface LegendaryReadJobs {
  readonly read: (query: LegendaryReadQuery) => Operation<LegendaryReadResult | null>;
}

export class LegendaryReads extends Context.Service<LegendaryReads, LegendaryReadJobs>()("tiger/capabilities/LegendaryReads") {}

const legendaryChainsContract = defineContract({
  name: "legendary_chains",
  description: "Read the current season's Legendary list and copy reports (ordered by qualification tier, then seasonal opening Prized Main Spec order). Give a raid number or page if needed.",
  access: LOOT_GEAR_ACCESS.legendary_chains,
  parameters: orderParameters(strictParameters(Schema.toType(ReadInput))),
  chat: { arguments: "required", invalid: READ_INVALID } as const satisfies Chat,
  input: ReadInput,
  decodeOptions: strictFields,
  output: LegendaryReadOutput,
  failure: Refusal,
  annotations: READ,
});

export const legendaryChainsAction = implement(legendaryChainsContract, args => Effect.gen(function*() {
  const jobs = yield* LegendaryReads;
  const result = yield* jobs.read({ raid: args.raid, page: args.page - 1, copy: args.copy });

  return result === null ? yield* refuse(READ_MISSING) : result;
}));

const MemberHolder = Schema.Struct({
  id: Schema.Int,
  kind: Schema.String,
  voids_id: Schema.NullOr(Schema.Int),
  by: Schema.String,
  at: Schema.String,
  evidence: Schema.NullOr(Schema.String),
  raid_id: Schema.NullOr(Schema.Int),
  copy_key: Schema.NullOr(Schema.String),
});

const MemberStatus = Schema.Struct({
  position: Schema.NullOr(Schema.Struct({ position: Schema.Int })),
  qualified: Schema.Boolean,
  eligible: Schema.Boolean,
  retired: Schema.Boolean,
  interested: Schema.Boolean,
  holders: Schema.Array(MemberHolder),
  unresolved: Schema.Array(Schema.String),
});

const LegendaryMemberOutput = Schema.Union([
  Schema.Struct({ text: Schema.String, status: MemberStatus }),
  Schema.Struct({ text: Schema.String }),
]);

export type LegendaryMemberResult = typeof LegendaryMemberOutput.Type;

interface KeyedCall {
  readonly callKey: () => Operation<string>;
}

export interface LegendaryMemberJobs extends KeyedCall {
  readonly member: (input: LegendaryMemberInput, key: string) => Operation<LegendaryMemberResult>;
}

export class LegendaryMember extends Context.Service<LegendaryMember, LegendaryMemberJobs>()("tiger/capabilities/LegendaryMember") {}

const myLegendaryContract = defineContract({
  name: "my_legendary",
  description: "Read or change your Legendary status, including your current season's position. Join, leave, declare receipt or non-receipt, or confirm a record.",
  access: LOOT_GEAR_ACCESS.my_legendary,
  parameters: orderParameters(effectParameters(MemberParameters, strictFields)),
  chat: { arguments: "required", invalid: groupInvalidMessage(ALLOWED_MEMBER_ACTIONS, actionChoice(MEMBER_ACTIONS), MEMBER_INVALID) } as const satisfies Chat,
  input: MemberInput,
  decodeOptions: strictFields,
  output: LegendaryMemberOutput,
  failure: Schema.Never,
  annotations: WRITE,
});

export const myLegendaryAction = implement(myLegendaryContract, input => Effect.gen(function*() {
  const jobs = yield* LegendaryMember;
  const key = yield* jobs.callKey();

  return yield* jobs.member(input, key);
}));

const OfficerDm = Schema.Struct({
  memberId: Schema.String,
  text: Schema.String,
  button: Schema.Literals(["invite", "void"]),
  id: Schema.Int,
});

const OfficerNotice = Schema.Struct({
  text: Schema.String,
  users: Schema.Array(Schema.String),
  id: Schema.Int,
});

const LegendaryOfficerOutput = Schema.Union([
  Schema.Struct({ text: Schema.String, post: Schema.String }),
  Schema.Struct({ text: Schema.String, dm: OfficerDm }),
  Schema.Struct({ text: Schema.String, notice: OfficerNotice }),
  Schema.Struct({ text: Schema.String }),
]);

export type LegendaryOfficerResult = typeof LegendaryOfficerOutput.Type;

export interface LegendaryOfficerStore {
  readonly officer: (input: LegendaryOfficerInput, key: string) => Operation<LegendaryOfficerResult>;
  readonly notify: (result: LegendaryOfficerResult, key: string) => Operation<void>;
}

export interface LegendaryOfficerJobs extends KeyedCall, OfficerCheck {
  readonly legendary: LegendaryOfficerStore | null;
}

export class LegendaryOfficer extends Context.Service<LegendaryOfficer, LegendaryOfficerJobs>()("tiger/capabilities/LegendaryOfficer") {}

const manageLegendaryChainContract = defineContract({
  name: "manage_legendary_chain",
  description: "Manage Legendary versions, invites, receipts, and writer records. GM or Loot & Gear Officer only. Use check to list receipts or the uploader for a stand-in import.",
  access: LOOT_GEAR_ACCESS.manage_legendary_chain,
  parameters: orderParameters(effectParameters(OfficerParameters, strictFields)),
  chat: { arguments: "required", invalid: groupInvalidMessage(ALLOWED_OFFICER_ACTIONS, actionChoice(OFFICER_ACTIONS), OFFICER_INVALID) } as const satisfies Chat,
  input: OfficerInput,
  decodeOptions: strictFields,
  output: LegendaryOfficerOutput,
  failure: Refusal,
  annotations: WRITE,
});

export const manageLegendaryChainAction = implement(manageLegendaryChainContract, input => Effect.gen(function*() {
  const jobs = yield* LegendaryOfficer;

  yield* requireOfficer(jobs);

  if (jobs.legendary === null) return yield* refuse(OFFICER_UNAVAILABLE);
  const key = yield* jobs.callKey();
  const result = yield* jobs.legendary.officer(input, key);

  yield* jobs.legendary.notify(result, key);

  return result;
}));
