import { installIdSchema as install, unixSchema as chainTime } from "../stores/addon-wire.ts";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { copyKeyInputSchema, copyKeyPattern } from "@tiger/core/legendary-input";
import type { CopyKey } from "@tiger/core/legendary-walk";
import { nonNegativeInt } from "@tiger/core/schema";

export const chainNumber = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_000_000_000 }));

const nonNegativeChainNumber = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_000_000_000 }));

export const legendaryReportGapsSchema = Schema.Array(Schema.Struct({
  installId: Schema.String,
  through: nonNegativeInt,
  unknownTail: Schema.Boolean,
  lost: Schema.Boolean,
  missing: Schema.Array(Schema.Tuple([chainNumber, chainNumber])),
}));

const character = Schema.String.pipe(
  Schema.decodeTo(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(48)), SchemaTransformation.trim()),
);

const member = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

const slot = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(140));

const eventRef = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{16,64}:[1-9][0-9]{0,9}$/u));

export const chainCode = Schema.String.check(Schema.isPattern(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/u));

export const copyKeySchema = copyKeyInputSchema.pipe(
  Schema.refine((value): value is CopyKey => copyKeyPattern.test(value), { message: "Invalid precursor copy key" }),
);

const flags = {
  chain_id: chainNumber,
  copy_key: copyKeySchema,
  attempt: chainNumber,
};

export const optionalChainFields = {
  chain_id: Schema.optional(flags.chain_id),
  copy_key: Schema.optional(flags.copy_key),
  attempt: Schema.optional(flags.attempt),
};

const action = { ...flags, slot_key: slot };

const failure = Schema.Struct({ kind: Schema.Literals(["left_group", "offline_at_end"]), roster_ref: eventRef, at: chainTime });

const offer = { offer_no: chainNumber, member_id: member };

export const chainEventSchemas = [
  Schema.Struct({ kind: Schema.Literal("chain_start"), ...action, roster_ref: eventRef, loot_seen_ref: eventRef, possession: Schema.Array(member).check(Schema.isMaxLength(80)) }),
  Schema.Struct({ kind: Schema.Literal("chain_offer"), ...action, ...offer, code: chainCode, main: character, window_sec: Schema.Literal(60), deadline: chainTime, renewed: Schema.optional(Schema.Boolean) }),
  Schema.Struct({ kind: Schema.Literal("chain_reply"), ...action, ...offer, code: chainCode, sender: character, answer: Schema.Literals(["keep", "pass"]), source: Schema.Literals(["addon", "whisper"]), received_at: chainTime }),
  Schema.Struct({ kind: Schema.Literal("chain_timeout"), ...action, ...offer }),
  Schema.Struct({ kind: Schema.Literal("chain_exhausted"), ...action }),
  Schema.Struct({ kind: Schema.Literal("chain_fail"), ...action, member_id: member, evidence: failure }),
  Schema.Struct({
    kind: Schema.Literal("raid_end"), final_rseq: chainNumber, copies: Schema.Array(copyKeySchema).check(Schema.isMaxLength(200)),
    handoffs: Schema.Array(Schema.Struct({ from_install_id: Schema.NullOr(install), to_install_id: install, last_rseq: nonNegativeChainNumber })).check(Schema.isMaxLength(40)),
  }),
] as const;

export const chainHandoffFields = {
  from_install_id: Schema.optional(Schema.NullOr(install)),
  last_rseq: Schema.optional(nonNegativeChainNumber),
  chain_status: Schema.optional(Schema.NullOr(Schema.Struct({
    active_copy: Schema.optional(Schema.NullOr(copyKeySchema)),
    copies: Schema.Array(Schema.Struct({
      ...action, state: Schema.Literals(["seen", "walking", "open", "kept", "awarded", "exhausted", "failed", "held", "unclaimed", "delivered"]),
      winner_member_id: Schema.optional(Schema.NullOr(member)), awarded_at: Schema.optional(Schema.NullOr(chainTime)), custody: Schema.optional(Schema.Boolean), route: Schema.optional(Schema.NullOr(Schema.Literals(["chain", "fallback"]))), roster_ref: Schema.optional(eventRef), loot_seen_ref: Schema.optional(eventRef),
    })).check(Schema.isMaxLength(200)),
    loot_open: Schema.Array(Schema.Struct({
      copy_key: copyKeySchema, member_id: member, main: character, group_state: Schema.Literals(["online", "offline", "absent"]),
      lootable: Schema.optional(Schema.NullOr(Schema.Boolean)), possession: Schema.Boolean,
    })).check(Schema.isMaxLength(16_000)),
    offers: Schema.Array(Schema.Struct({ copy_key: copyKeySchema, attempt: chainNumber, ...offer, code: chainCode, main: character, deadline: chainTime, answer: Schema.optional(Schema.NullOr(Schema.Literals(["keep", "pass", "timeout"]))) })).check(Schema.isMaxLength(1_600)),
    passes: Schema.Array(Schema.Struct({ copy_key: copyKeySchema, member_id: member })).check(Schema.isMaxLength(1_600)),
    failures: Schema.Array(Schema.Struct({ copy_key: copyKeySchema, member_id: member, evidence_kind: failure.fields.kind, roster_ref: eventRef, at: chainTime })).check(Schema.isMaxLength(1_600)),
    holders: Schema.Array(Schema.Struct({ chain_id: chainNumber, member_id: member })).check(Schema.isMaxLength(200)),
    codes: Schema.Array(chainCode).check(Schema.isMaxLength(1_600)),
  }))),
  held_copy: Schema.optional(Schema.NullOr(copyKeySchema)),
};

export const legendaryTransferSchema = Schema.Struct({ originalReceiptId: Schema.String, giver: Schema.String, recipient: Schema.String, recipientMain: Schema.String });
