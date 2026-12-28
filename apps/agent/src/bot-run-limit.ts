import * as Data from "effect/Data";

type BotRunLimitReason = "missing_request" | "aborted" | "rounds" | "time";

export class BotRunLimitReached extends Data.TaggedError("BotRunLimitReached")<{
  readonly reason: BotRunLimitReason;
}> {
  override readonly message = "The bot request limit was reached.";
}
