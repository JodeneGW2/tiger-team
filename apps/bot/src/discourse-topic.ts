import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct, positiveInt } from "@tiger/core/schema";
import { findLeaseLost } from "./capabilities/lease.ts";
import { REPLY_LIMIT_BYTES } from "./capabilities/look.ts";
import { readBoundedBytes } from "@tiger/core/bounded-stream";
import { clean, pageSection, publicUrl, type LinkResult } from "./link-reader.ts";

const OFFICIAL_HOSTS = new Set(["us.forums.blizzard.com", "eu.forums.blizzard.com"]);

const TOPIC_PATH = /^(\/[a-z]{2}\/[a-z0-9-]+)\/t\/(?:(?!\d+\/)[a-z0-9-]+\/)?(\d{1,9})(?:\/(\d{1,5}))?\/?$/u;

const SLUG = /^[a-z0-9-]{1,200}$/u;

export interface TopicRef {
  readonly href: string;
  readonly prefix: string;
  readonly id: number;
  readonly post: number | undefined;
}

export function discourseTopic(raw: string): TopicRef | null {
  const url = publicUrl(raw);
  const match = url === null || !OFFICIAL_HOSTS.has(url.hostname) ? null : TOPIC_PATH.exec(url.pathname);

  if (url === null || match?.[1] === undefined || match[2] === undefined) return null;

  return { href: url.href, prefix: `https://${url.hostname}${match[1]}`, id: Number(match[2]), post: match[3] === undefined ? undefined : Number(match[3]) };
}

const textOrEmpty = Schema.String.pipe(Schema.catchDecoding(() => Effect.succeedSome("")), Schema.withDecodingDefaultKey(Effect.succeed("")));

const optionalString = Schema.optional(Schema.String).pipe(Schema.catchDecoding(() => Effect.succeedNone));

const optionalFinite = Schema.optional(Schema.Finite).pipe(Schema.catchDecoding(() => Effect.succeedNone));

const optionalInt = Schema.optional(Schema.Int).pipe(Schema.catchDecoding(() => Effect.succeedNone));

const optionalBoolean = Schema.optional(Schema.Boolean).pipe(Schema.catchDecoding(() => Effect.succeedNone));

const optionalNullString = Schema.optional(Schema.NullOr(Schema.String)).pipe(Schema.catchDecoding(() => Effect.succeedNone));

const optionalNullInt = Schema.optional(Schema.NullOr(Schema.Int)).pipe(Schema.catchDecoding(() => Effect.succeedNone));

const post = looseStruct({
  post_number: positiveInt,
  cooked: Schema.String,
  username: textOrEmpty,
  created_at: optionalString,
  post_type: optionalFinite,
  hidden: optionalBoolean,
  user_deleted: optionalBoolean,
  deleted_at: optionalNullString,
  staff: optionalBoolean,
  moderator: optionalBoolean,
  reply_to_post_number: optionalNullInt,
});

type Post = typeof post.Type;

const topicReply = looseStruct({
  id: Schema.Int,
  title: textOrEmpty,
  slug: optionalString,
  archetype: optionalString,
  visible: optionalBoolean,
  posts_count: optionalInt,
  post_stream: looseStruct({ posts: Schema.Array(Schema.Unknown) }),
});

const decodePost = Schema.decodeUnknownOption(post);

const decodeTopicReply = Schema.decodeUnknownOption(topicReply);

const readable = (item: Post): boolean => (item.post_type ?? 1) === 1 && item.hidden !== true && item.user_deleted !== true && !item.deleted_at;

const ENTITIES = new Map(Object.entries({ amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", hellip: "…", ndash: "–", mdash: "—" }));

function decode(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z]+));/giu, (all, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name !== undefined) return ENTITIES.get(name.toLowerCase()) ?? all;
    const code = dec === undefined ? Number.parseInt(hex ?? "", 16) : Number(dec);

    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : " ";
  });
}

const DROPPED = /<(script|style|iframe|video|audio|svg)\b[\s\S]*?<\/\1>|<div class="meta">[\s\S]*?<\/div>/giu;

const TAG = /<(\/?)([a-z][a-z0-9]*)\b([^>]*)>/giu;

export function postText(cooked: string): string {
  const lists: { readonly ordered: boolean; count: number }[] = [];
  let quote = 0;
  const lines = (count: number): string => `\n${"> ".repeat(quote)}`.repeat(count);

  const text = cooked.replace(/\s+/gu, " ").replace(DROPPED, "").replace(TAG, (_tag, slash: string, name: string, attributes: string) => {
    const closing = slash === "/";
    const tag = name.toLowerCase();

    if (/^h[1-6]$/u.test(tag)) return closing ? lines(2) : `${lines(2)}${"#".repeat(Number(tag.slice(1)))} `;

    return Match.value(tag).pipe(
      Match.whenOr("p", "pre", "details", () => quote === 0 ? lines(2) : closing ? lines(1) : ""),
      Match.whenOr("br", "div", "aside", "tr", () => lines(1)),
      Match.when("hr", () => `${lines(1)}---${lines(1)}`),
      Match.whenOr("td", "th", () => closing ? " | " : ""),
      Match.whenOr("strong", "b", () => "**"),
      Match.whenOr("ul", "ol", current => {
        if (closing) lists.pop();
        else lists.push({ ordered: current === "ol", count: 0 });

        return lists.length === (closing ? 0 : 1) ? lines(2) : "";
      }),
      Match.when("li", () => {
        const list = lists.at(-1);

        if (closing) return "";

        if (list !== undefined) list.count += 1;

        return `${lines(1)}${list?.ordered === true ? `${list.count}.` : "-".repeat(Math.max(1, lists.length))} `;
      }),
      Match.when("blockquote", () => {
        if (closing) quote = Math.max(0, quote - 1);
        const gap = lines(2);

        if (closing) return gap;
        quote += 1;

        return `${gap}${"> ".repeat(quote)}`;
      }),
      Match.when("img", () => {
        if (/\bclass="[^"]*\bavatar\b/u.test(attributes)) return "";

        return /\bclass="[^"]*\bemoji\b/u.test(attributes) ? /\balt="([^"]*)"/u.exec(attributes)?.[1] ?? "" : " [image] ";
      }),
      Match.orElse(() => ""),
    );
  });

  return decode(text).replace(/ *\n */gu, "\n").replace(/^(?:> ?)+$/gmu, "");
}

function block(item: Post, label: string): string {
  const day = /^\d{4}-\d{2}-\d{2}/u.exec(item.created_at ?? "")?.[0];
  const to = item.reply_to_post_number ? `, reply to #${item.reply_to_post_number}` : "";
  const who = `${clean(item.username, 60)}${item.staff === true || item.moderator === true ? " (staff)" : ""}`;

  return `${label} (#${item.post_number}) by ${who}${day === undefined ? "" : `, ${day}`}${to}\n\n${postText(item.cooked)}`;
}

export async function readDiscourseTopic(transport: typeof fetch, ref: TopicRef, timeoutMs: number, offset = 0): Promise<LinkResult> {
  const failed: LinkResult = { kind: "failed" };
  const stop = new AbortController();
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const deadline = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); });

  const topic = async (path: string) => {
    const response = await transport(`${ref.prefix}/t/${path}.json`, { redirect: "manual", signal: stop.signal, headers: { Accept: "application/json" } });
    const reader = response.body?.getReader();

    if (stop.signal.aborted) {
      void reader?.cancel().catch(() => undefined);

      return null;
    }

    if (reader !== undefined) readers.push(reader);

    if (!response.ok || reader === undefined) return null;
    const bytes = await readBoundedBytes(reader, REPLY_LIMIT_BYTES);
    const parsed = bytes === null ? Option.none() : decodeTopicReply(JSON.parse(new TextDecoder().decode(bytes)));
    const found = Option.isSome(parsed) && parsed.value.id === ref.id && parsed.value.archetype !== "private_message" && parsed.value.visible !== false ? parsed.value : null;

    if (found === null) return null;

    const items = found.post_stream.posts.map(item => decodePost(item));

    return { ...found, posts: items.flatMap(one => Option.isSome(one) ? [one.value] : []) };
  };

  try {
    const first = await Promise.race([topic(String(ref.id)), deadline]);
    const original = first?.posts.find(item => item.post_number === 1);

    if (first === null || original === undefined || !readable(original)) return failed;
    const wanted = ref.post === undefined || ref.post === 1 ? undefined : ref.post;
    let linked = first.posts.find(item => item.post_number === wanted);

    if (wanted !== undefined && linked === undefined && first.slug !== undefined && SLUG.test(first.slug)) {
      const extra = await Promise.race([topic(`${first.slug}/${ref.id}/${wanted}`), deadline]).catch(error => {
        const lease = findLeaseLost(error);

        if (lease !== null) throw lease;

        return null;
      });

      linked = extra?.posts.find(item => item.post_number === wanted);
    }

    const blocks = [block(original, "Original post")];

    const reply = linked !== undefined && readable(linked) ? linked : undefined;

    if (wanted !== undefined) blocks.push(reply !== undefined ? block(reply, "Linked reply") : `The reply that the link points to (#${wanted}) could not be read.`);

    for (const item of first.posts) if (item.post_number > 1 && item.post_number !== wanted && readable(item)) blocks.push(block(item, "Reply"));

    const count = blocks.length - (wanted !== undefined && reply === undefined ? 1 : 0);

    if (first.posts_count !== undefined && first.posts_count > count) blocks.push(`This extract includes ${count} of ${first.posts_count} posts.`);

    return pageSection(ref.href, first.title, blocks.join("\n\n---\n\n"), offset);
  } catch (error) {
    const lease = findLeaseLost(error);

    if (lease !== null) throw lease;

    return failed;
  } finally {
    clearTimeout(timer);
    stop.abort();

    for (const reader of readers) void reader.cancel().catch(() => undefined);
  }
}
