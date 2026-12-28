import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { strictFields } from "@tiger/core/schema";
import { canvasSchema, cardAnswer, reportCanvas, reportRequest } from "@tiger/ui/data-report";
import { type D1Failed } from "./stores/d1.ts";
import { ReplyStore } from "./stores/reply-store.ts";
import { discordCards, discordPlan, type DiscordPlan } from "@tiger/ui/discord-cards";
import { customReport } from "./custom-report.ts";
import { commandReply, signCommandId, verifyCommandId, type CommandComponentInput, type CommandReplyActionRow } from "./command-context.ts";

const fallbackText = Schema.String.pipe(
  Schema.decodeTo(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1800)), SchemaTransformation.trim()),
);

const decodeCanvas = Schema.decodeUnknownOption(Schema.Struct({
  answer: cardAnswer,
  discord: canvasSchema(Schema.Union([reportRequest, customReport])).check(Schema.makeFilter(value => !/https?:\/\//iu.test(JSON.stringify(value)))),
}), strictFields);

const savedCard = Schema.Struct({ ...discordPlan.fields, answer: Schema.optional(cardAnswer) });

const decodeSavedCard = Schema.decodeUnknownOption(Schema.fromJsonString(savedCard), strictFields);

const decodeReportCanvas = Schema.decodeUnknownOption(Schema.fromJsonString(reportCanvas), strictFields);

type SavedCard = typeof savedCard.Type;

const copyFields = { answer: Schema.optional(cardAnswer), fallback: Schema.optional(fallbackText) } as const;

const decodeCopy = Schema.decodeUnknownOption(Schema.Struct(copyFields));

const decodeEnvelope = Schema.decodeUnknownOption(Schema.Struct({ ...copyFields, discord: discordPlan }), strictFields);

const decodeRequest = Schema.decodeUnknownOption(Schema.Struct({ ...copyFields, discord: reportRequest }), strictFields);

const decodeCustom = Schema.decodeUnknownOption(Schema.Struct({ answer: cardAnswer, discord: customReport, fallback: copyFields.fallback }), strictFields);

const decodeJson = Schema.decodeUnknownSync(Schema.Json);

const decodeHasDiscord = Schema.decodeUnknownOption(Schema.Struct({ discord: Schema.Json }));

export function renderBlock(block: DiscordPlan["blocks"][number]) {
  return Match.value(block).pipe(
    Match.discriminators("type")({
      Comparison: current => current.props.options.map(option =>
        `**${option.label}**\nUpside  ${option.benefit}\nCatch  ${option.drawback}`).join("\n\n"),
      Metrics: current => current.props.rows.map(row => `**${row.value}** ${row.label}`).join("\n"),
      Agenda: current => current.props.rows.map(row => `**${row.label}**  ${row.value}`).join("\n"),
      Checklist: current => current.props.items.map(item => `☐ ${item}`).join("\n"),
    }),
    Match.orElse(current => current.props.text),
  );
}

function renderPlan(plan: SavedCard) {
  const fields = plan.blocks.map(block => ({ name: block.props.title, value: renderBlock(block) }));
  const text = [plan.answer, `# ${plan.title}`, ...fields.map(field => `## ${field.name}\n${field.value}`)].filter(Boolean).join("\n\n");

  return { text, fields };
}

export function decodeAnswer(raw: string) {
  const source = raw.trim().replace(/^```(?:json)?\s*\n([\s\S]*)\n```$/u, "$1").trim();

  if (!source.startsWith("{") || !/"discord"\s*:/u.test(source)) return { text: raw };
  const failed = { text: "I couldn't build that card. Ask me for a plain text version." };

  try {
    const data = decodeJson(JSON.parse(source, (key, value) => key === "__proto__" ? undefined : value));

    if (Option.isNone(decodeHasDiscord(data))) return { text: raw };
    const composed = decodeCanvas(data);

    if (Option.isSome(composed)) {
      const { answer, discord } = composed.value;
      const fields = discord.sections.flatMap(item => item.type === "Report" ? [] : [renderBlock(item)]);

      if (fields.every(field => field.length <= 1024) && fields.join("").length <= 3000) return { answer, text: answer, canvas: discord };

      return { text: answer };
    }

    const report = decodeRequest(data);

    if (Option.isSome(report) && (report.value.answer || report.value.fallback)) {
      return { text: report.value.fallback ?? report.value.answer ?? failed.text, report: report.value.discord, answer: report.value.answer };
    }

    const summary = decodeCustom(data);

    if (Option.isSome(summary)) return { answer: summary.value.answer, text: summary.value.answer, custom: summary.value.discord };
    const parsed = decodeEnvelope(data);
    const words = Option.getOrUndefined(decodeCopy(data));
    const plain = { text: words?.fallback ?? words?.answer ?? failed.text };

    if (Option.isNone(parsed) || !(parsed.value.answer || parsed.value.fallback)) return plain;
    const plan = { ...parsed.value.discord, answer: parsed.value.answer };
    const unique = plan.blocks.filter(block => ["Checklist", "Draft", "Details", "Recommendation"].includes(block.type));

    if (plan.blocks.every(block => block.type === "Details")) return plain;

    if (new Set(unique.map(block => block.type)).size !== unique.length) return plain;
    const { text, fields } = renderPlan(plan);

    if (text.length > 4000 || fields.some(field => field.value.length > 1024)) return plain;

    return { text, plan };
  } catch {
    return failed;
  }
}

export function savedCanvas(saved: string | null) {
  return Option.getOrNull(decodeReportCanvas(saved));
}

export function savedPlan(saved: string | null) {
  return Option.getOrNull(decodeSavedCard(saved));
}

export const controls = {
  Checklist: { action: "list", label: "My checklist", style: 1, order: 0 },
  Draft: { action: "draft", label: "Draft to copy", style: 2, order: 1 },
  Details: { action: "details", label: "More details", style: 2, order: 2 },
};

export async function discordAnswer(text: string, secret: string, plan: SavedCard | null) {
  if (!plan) return null;
  const rendered = renderPlan(plan);

  if (!text.startsWith(rendered.text)) return null;
  const notice = text.slice(rendered.text.length).trim();
  const fields = [];
  const buttons = [];
  let description: string | undefined;

  for (const [index, block] of plan.blocks.entries()) {
    const field = rendered.fields[index];

    if (!field || !discordCards.validate(block).success) return null;

    if (block.type === "Recommendation") {
      description = field.value;
      continue;
    }

    if (block.type === "Checklist" || block.type === "Draft" || block.type === "Details") {
      const control = controls[block.type];
      const custom_id = await signCommandId("plan", control.action, String(fields.length), secret);

      buttons.push({ ...control, custom_id });
    }

    if (block.type === "Details") continue;
    fields.push(block.type === "Draft" ? { name: `${field.name} · Draft, not posted`, value: ">>> " + field.value } : field);
  }

  const content = [plan.answer ?? `**${plan.title}**`, notice].filter(Boolean).join(plan.answer ? "\n\n" : "\n");

  if ((!fields.length && !description) || content.length > 1900) return null;
  const components = buttons.sort((a, b) => a.order - b.order).map(({ label, style, custom_id }) => ({ type: 2, label, style, custom_id }));

  return {
    content, flags: 0,
    embeds: [{ title: plan.answer ? plan.title : undefined, color: 0xe69644, description, fields }],
    components: components.length ? [{ type: 1, components }] : [],
  };
}

export type DiscordAnswer = Awaited<ReturnType<typeof discordAnswer>>;

const invalidControl = (): Response => commandReply("Open the original reply and try again.");

type ParsedControl =
  | { readonly kind: "response"; readonly response: Response }
  | { readonly kind: "details"; readonly messageId: string; readonly channelId: string };

async function parseControl(input: CommandComponentInput, appId: string, secret: string): Promise<ParsedControl> {
  const signed = await verifyCommandId(input.customId, secret);
  const message = input.message;

  if (input.type !== 3 || signed?.scope !== "plan" || message?.author?.id !== appId) {
    return { kind: "response", response: invalidControl() };
  }

  const update = signed.action === "tick";

  if (update !== Boolean((message.flags ?? 0) & 64)) {
    return { kind: "response", response: invalidControl() };
  }

  if (signed.action === "details") {
    const channelId = input.channelId;

    return channelId
      ? { kind: "details", messageId: message.id, channelId }
      : { kind: "response", response: invalidControl() };
  }

  const [fieldIndex, embedIndex = 0] = signed.reference.split("_").map(Number);
  const field = message.embeds?.[embedIndex]?.fields?.[fieldIndex ?? -1];

  if (!field) return { kind: "response", response: invalidControl() };

  if (signed.action === "draft") return { kind: "response", response: commandReply(field.value.replace(/^>>> /u, "")) };

  if (!update && signed.action !== "list") return { kind: "response", response: invalidControl() };

  const items = field.value.split("\n").map(line => line.replace(/^[☐☑] /u, ""));
  const selected = new Set(input.selectedValues);

  if (!discordCards.validate({ type: "Checklist", props: { title: field.name, items } }).success) {
    return { kind: "response", response: invalidControl() };
  }

  const options = items.map((label, index) => ({ label, value: String(index), default: selected.has(String(index)) }));
  const value = options.map(item => `${item.default ? "☑" : "☐"} ${item.label}`).join("\n");
  const custom_id = await signCommandId("plan", "tick", "0", secret);

  const components: readonly CommandReplyActionRow[] = [{ type: 1, components: [{
    type: 3, custom_id, placeholder: "Tick what's done", options, min_values: 0, max_values: items.length,
  }] }];

  const embeds = [{ color: 0xe69644, fields: [{ name: field.name, value }] }];
  const count = options.filter(item => item.default).length;
  const content = count === items.length ? `**All ${count} done.**` : `**${count} of ${items.length} done**`;

  return {
    kind: "response",
    response: update
      ? Response.json({ type: 7, data: { content, embeds, components, allowed_mentions: { parse: [] } } })
      : commandReply(content, components, embeds),
  };
}

function readDetails(messageId: string, channelId: string): Effect.Effect<Response, D1Failed, ReplyStore> {
  return Effect.flatMap(ReplyStore, store => store.readAnswerCardByReply(messageId, channelId)).pipe(
    Effect.map(saved => {
      const blocks = savedPlan(saved)?.blocks ?? savedCanvas(saved)?.sections;
      const detail = blocks?.find(block => block.type === "Details");

      return detail ? commandReply("", [], [{ color: 0xe69644, title: detail.props.title, description: detail.props.text }]) : invalidControl();
    }),
  );
}

export async function prepareAnswerControl(input: CommandComponentInput, appId: string, secret: string): Promise<Effect.Effect<Response, D1Failed, ReplyStore>> {
  const parsed = await parseControl(input, appId, secret);

  return parsed.kind === "response" ? Effect.succeed(parsed.response) : readDetails(parsed.messageId, parsed.channelId);
}
