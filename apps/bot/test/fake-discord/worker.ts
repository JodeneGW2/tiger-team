import { WorkerEntrypoint } from "cloudflare:workers";
import * as Schema from "effect/Schema";
import { positiveInt } from "@tiger/core/schema";
import { AWAY_TEXT, day } from "../e2e-dates.ts";
import fakeDiscord from "./api.ts";

const aiOptionsSchema = Schema.Struct({
  gateway: Schema.Struct({ id: Schema.String, collectLog: Schema.optional(Schema.Boolean), metadata: Schema.Struct({ feature: Schema.String }) }),
});

const aiInputSchema = Schema.Struct({
  messages: Schema.Array(Schema.Struct({ content: Schema.String, role: Schema.optional(Schema.String) })),
  response_format: Schema.optional(Schema.Struct({ type: Schema.String })),
});

const decodeAiOptions = Schema.decodeUnknownSync(aiOptionsSchema);

const decodeAiInput = Schema.decodeUnknownSync(aiInputSchema);

const decodeAwayPrompt = Schema.decodeUnknownSync(Schema.Struct({ text: Schema.String }));

const decodePrepPrompt = Schema.decodeUnknownSync(Schema.Struct({ bosses: Schema.Array(Schema.String), sources: Schema.Array(Schema.Struct({ url: Schema.optional(Schema.String) })) }));

const decodeWebSearchInput = Schema.decodeUnknownSync(Schema.Struct({ gatewayId: Schema.Literal("synthetic-web-search"), provider: Schema.Literal("exa"), query: Schema.String.check(Schema.isMinLength(1)), limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(10)) }));

const decodeInklingInput = Schema.decodeUnknownSync(Schema.Struct({ reasoning_effort: Schema.Literal("low"), max_tokens: positiveInt }));

const decodeClefInput = Schema.decodeUnknownSync(Schema.Struct({ model: Schema.Literal("clef") }));

const decodeClefFlashInput = Schema.decodeUnknownSync(Schema.Struct({ model: Schema.Literal("clef-flash") }));

const scoreInputSchema = Schema.Struct({ state: Schema.String });

type AiInput = typeof aiInputSchema.Encoded | typeof scoreInputSchema.Encoded;

type AiOptions = typeof aiOptionsSchema.Encoded;

export class FakeAi extends WorkerEntrypoint {
  websearch(input: { readonly gatewayId: string; readonly provider?: string; readonly query: string; readonly limit?: number }) {
    decodeWebSearchInput(input);

    return Response.json({ items: [{ title: "Camping in Forever", url: "https://www.wowhead.com/forever/guide/camping-overview-unlock-rewards", description: "Camping is a WoW Forever feature. This synthetic test extract describes camp objects and buffs." }] });
  }

  async run(model: string, rawInput: AiInput, rawOptions: AiOptions) {
    const options = decodeAiOptions(rawOptions);
    const clef = model === "@cf/cloudflare/clef" || model === "@cf/cloudflare/clef-flash";

    if (model === "@cf/thinkingmachines/inkling-2-small") decodeInklingInput(rawInput);

    if (clef) (model === "@cf/cloudflare/clef" ? decodeClefInput : decodeClefFlashInput)(rawInput);

    const input = decodeAiInput(rawInput);
    const prompt = JSON.parse(input.messages[1]?.content ?? "{}");

    switch (options.gateway.metadata.feature) {
      case "away-parse": {
        if (decodeAwayPrompt(prompt).text !== AWAY_TEXT) throw new Error("Unexpected away prompt");

        return { response: { from: day("2026-09-23"), to: day("2026-09-24"), reason_class: "work", ambiguous: false } };
      }

      case "prep-draft": {
        const prep = decodePrepPrompt(prompt);

        if (!prep.bosses.includes("Boss One") || !prep.sources.some((source) => source.url?.includes("/loot-system/rules"))) throw new Error("Prep context is incomplete");

        if (options.gateway.id !== "default" || options.gateway.collectLog !== false || input.response_format?.type !== "json_schema") throw new Error("Prep AI Gateway options are incomplete");
        const url = prep.sources.find((source) => source.url)?.url;
        const plan = { bosses: [{ boss: "Boss One", assignments: [{ category: "tanks", member_id: "400000000000000003", backup_member_id: null }], notes: ["Watch the first cast."], sources: [url] }] };

        return { choices: [{ message: { content: JSON.stringify(plan) } }] };
      }

      default:
        return { response: "" };
    }
  }
}

export default fakeDiscord;
