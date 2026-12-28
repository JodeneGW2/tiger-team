import { readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import * as Schema from "effect/Schema";
import { PROD_VARS } from "../prod-vars.ts";
import { digest } from "../src/alert-webhook.ts";
import { connectAsBot, snowflake } from "./discord-script.ts";

const FOOTERS = { question: "-# Question about this report", update: "-# Report update", fixed: "-# Fix is live" } as const;

const kind = Schema.Literals(["question", "update", "fixed"]);

const issueSchema = Schema.Struct({
  firstSeen: Schema.String,
  event: Schema.Struct({ tags: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.NullOr(Schema.String) })) }),
});

const messageSchema = Schema.Struct({
  id: snowflake,
  channel_id: snowflake,
  content: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.Struct({ id: snowflake, bot: Schema.optional(Schema.NullOr(Schema.Boolean)) }),
  message_reference: Schema.optional(Schema.NullOr(Schema.Struct({
    type: Schema.optional(Schema.NullOr(Schema.Int)),
    message_id: Schema.optional(Schema.NullOr(snowflake)),
  }))),
});

const decodeKind = Schema.decodeUnknownSync(kind);

const decodeIssue = Schema.decodeUnknownSync(issueSchema);

const decodeMessage = Schema.decodeUnknownSync(messageSchema);

const decodeMessages = Schema.decodeUnknownSync(Schema.Array(messageSchema));

const DISCORD_EPOCH = 1_420_070_400_000;

const MAX_DELIVERY_DELAY_MS = 48 * 3_600_000;

const PAGE = 100;

type Message = typeof messageSchema.Type;

export class ReplyRefused extends Error {}

const snowflakeAt = (time: number) => BigInt(time - DISCORD_EPOCH) << 22n;

interface Reply {
  readonly content: string;
  readonly message_reference: { readonly message_id: string; readonly fail_if_not_exists: true };
  readonly allowed_mentions: { readonly parse: readonly []; readonly replied_user: true };
  readonly flags: number;
  readonly nonce: string;
  readonly enforce_nonce: true;
}

export async function replyToReport(input: { readonly issue: unknown; readonly kind: unknown; readonly body: string }, transport: typeof fetch): Promise<string> {
  const replyKind = decodeKind(input.kind);
  const footer = `\n${FOOTERS[replyKind]}`;
  const issue = decodeIssue(input.issue);
  const tags = Object.fromEntries(issue.event.tags.map(tag => [tag.key, tag.value]));
  const seen = Date.parse(issue.firstSeen);
  const reportKey = tags.report_key ?? "";
  const body = input.body.trim();
  const content = `${body}${footer}`;

  if (tags.incident_source !== "tiger-team-addon-report" || tags.environment !== "production" || !/^[0-9a-f]{24}$/u.test(reportKey)) throw new ReplyRefused("This is not a production addon report.");

  if (!(seen - MAX_DELIVERY_DELAY_MS > DISCORD_EPOCH)) throw new ReplyRefused("The issue has no usable first time.");

  if (body === "" || content.length > 2_000) throw new ReplyRefused("Write a message of 1 to 1900 characters.");

  const channel = PROD_VARS.DISCORD_ADDON_REPORT_CHANNEL_ID;
  const self = PROD_VARS.DISCORD_APPLICATION_ID;
  const request = await connectAsBot<Reply, "POST">({ guildId: PROD_VARS.DISCORD_GUILD_ID, applicationId: self }, transport);
  const path = `/channels/${channel}/messages`;

  async function readPage(cursor: "before" | "after", id: bigint) {
    const page = decodeMessages(await (await request(`${path}?${cursor}=${id}&limit=${PAGE}`)).json());

    return page.toSorted((left, right) => (BigInt(left.id) < BigInt(right.id) ? -1 : 1));
  }

  async function findReport(): Promise<Message> {
    const earliest = snowflakeAt(seen - MAX_DELIVERY_DELAY_MS);
    let before = snowflakeAt(seen + 60_000);

    while (before > earliest) {
      const page = await readPage("before", before);
      const keys = await Promise.all(page.map(message => digest(message.id)));
      const found = page.find((message, index) => keys[index] === reportKey && message.author.bot !== true);
      const oldest = page[0];

      if (found !== undefined) return found;

      if (oldest === undefined || page.length < PAGE || BigInt(oldest.id) >= before) break;
      before = BigInt(oldest.id);
    }

    throw new ReplyRefused("The report is not in the channel. It was deleted or is too old.");
  }

  async function alreadySent(reportId: string): Promise<boolean> {
    let after = BigInt(reportId);

    for (;;) {
      const page = await readPage("after", after);
      const newest = page.at(-1);

      if (page.some(message => message.author.id === self && (message.message_reference?.type ?? 0) === 0
        && message.message_reference?.message_id === reportId && message.content?.endsWith(footer))) return true;

      if (newest === undefined || page.length < PAGE) return false;

      if (BigInt(newest.id) <= after) throw new ReplyRefused("Discord returned the same messages again.");
      after = BigInt(newest.id);
    }
  }

  const target = await findReport();

  if (await alreadySent(target.id)) throw new ReplyRefused("The bot already sent this kind of reply.");

  const sent = decodeMessage(await (await request(path, "POST", {
    content,
    message_reference: { message_id: target.id, fail_if_not_exists: true },
    allowed_mentions: { parse: [], replied_user: true },
    flags: 4,
    nonce: `${replyKind[0]}-${target.id}`,
    enforce_nonce: true,
  })).json());

  return `https://discord.com/channels/${PROD_VARS.DISCORD_GUILD_ID}/${channel}/${sent.id}`;
}

if (import.meta.main) {
  const [replyKind, file] = process.argv.slice(2);

  try {
    if (file === undefined) throw new ReplyRefused("Use: sentry issue view <id> --json | reply-to-report.ts <question|update|fixed> <message file>");
    const url = await replyToReport({ issue: JSON.parse(await text(process.stdin)), kind: replyKind, body: await readFile(file, "utf8") }, fetch);
    console.log(`Sent: ${url}`);
  } catch (error) {
    console.error(error instanceof ReplyRefused ? error.message : "The reply is not confirmed. Check the input and the bot connection. A second run does not send a duplicate.");
    process.exitCode = 1;
  }
}
