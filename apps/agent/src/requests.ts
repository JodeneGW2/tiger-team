import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { requestIdentifier } from "@tiger/core/pi-bot";

const prompt = Schema.String.pipe(
  Schema.decodeTo(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(16000)), SchemaTransformation.trim()),
);

export const submission = Schema.Struct({
  conversation: requestIdentifier,
  operationId: requestIdentifier,
  prompt,
});

export const operation = Schema.Struct({
  conversation: requestIdentifier,
  operationId: requestIdentifier,
});

export type Submission = typeof submission.Encoded;

export type Operation = typeof operation.Encoded;
