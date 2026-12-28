import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { positiveInt } from "./schema.ts";

export const copyKeyPattern = /^([1-9][0-9]{0,9}):([a-zA-Z0-9_-]{1,100}):([1-9][0-9]{0,9}):([1-9][0-9]{0,2})$/u;

export const copyKeyInputSchema = Schema.String.check(Schema.isPattern(copyKeyPattern));

const id = positiveInt;

const reason = Schema.String.pipe(
  Schema.decodeTo(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)), SchemaTransformation.trim()),
);

export const legendaryMemberInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("status") }),
  Schema.Struct({ action: Schema.Literal("join") }),
  Schema.Struct({ action: Schema.Literal("leave") }),
  Schema.Struct({ action: Schema.Literal("confirm_invite"), record: id }),
  Schema.Struct({ action: Schema.Literal("confirm_void"), record: id }),
  Schema.Struct({ action: Schema.Literal("declare"), copy: Schema.optional(copyKeyInputSchema) }),
  Schema.Struct({ action: Schema.Literal("non_receipt"), copy: copyKeyInputSchema }),
  Schema.Struct({ action: Schema.Literal("confirm_transfer"), record: id }),
]);

export const legendaryOfficerInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literals(["publish", "change"]),
    reason,
    classes: Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Z]+$/u))).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
    roles: Schema.Array(Schema.Literals(["tank", "healer", "dps"])).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
    components: Schema.Array(Schema.Struct({ item_id: id, quantity: id })).check(Schema.isMaxLength(40)),
  }),
  Schema.Struct({ action: Schema.Literal("retire"), reason }),
  Schema.Struct({ action: Schema.Literal("invite"), memberId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)), reason }),
  Schema.Struct({ action: Schema.Literal("holder_void"), record: id, reason }),
  Schema.Struct({ action: Schema.Literal("non_receipt"), copy: copyKeyInputSchema, reason }),
  Schema.Struct({ action: Schema.Literal("writer_lost"), raidId: id, installId: Schema.String.check(Schema.isMinLength(16), Schema.isMaxLength(64)), reason }),
  Schema.Struct({ action: Schema.Literal("transfer"), copy: copyKeyInputSchema, reason }),
  Schema.Struct({ action: Schema.Literal("transfer_impossible"), record: id, reason }),
  Schema.Struct({ action: Schema.Literal("check"), page: Schema.optional(id) }),
  Schema.Struct({ action: Schema.Literal("import"), raidId: id, installId: Schema.String.check(Schema.isMinLength(16), Schema.isMaxLength(64)) }),
  Schema.Struct({ action: Schema.Literal("activate"), checks: Schema.Struct({ F1: reason, F2: reason, F3: reason, F4: reason }) }),
]);
