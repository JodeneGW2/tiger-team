import assert from "node:assert/strict";
import { test } from "node:test";
import { clean } from "../src/link-reader.ts";
import { discourseTopic, postText, readDiscourseTopic } from "../src/discourse-topic.ts";

const TOPIC = "https://us.forums.blizzard.com/en/wow/t/consumables-are-live/900";

const ref = (raw = TOPIC) => {
  const found = discourseTopic(raw);
  assert.ok(found, raw);

  return found;
};

interface SyntheticPost {
  readonly post_number: number;
  readonly cooked: string;
  readonly username?: string;
  readonly staff?: boolean;
  readonly created_at?: string;
  readonly hidden?: boolean;
  readonly deleted_at?: string;
  readonly post_type?: number;
  readonly reply_to_post_number?: number;
}

interface SyntheticTopic {
  readonly id?: number;
  readonly slug?: string;
  readonly archetype?: string;
  readonly visible?: boolean;
  readonly posts_count?: number;
}

const OP = `<p>Elixirs now last <strong>1 hour</strong> &amp; flasks cost less.</p>
<ul>
<li><strong>Alchemy</strong>
<ul>
<li>Flask of the Titans needs 20 Gromsblood (was 30).</li>
</ul>
</li>
<li>Dungeons give more herbs.</li>
</ul>
<p>We’ll keep watching prices.</p>`;

const posts = (...extra: readonly SyntheticPost[]): SyntheticPost[] => [{ post_number: 1, username: "Kaivax", staff: true, created_at: "2026-12-11T10:00:00.000Z", cooked: OP }, ...extra];

const topicJson = (list: readonly SyntheticPost[], extra: SyntheticTopic = {}) => ({ id: 900, title: "Consumables are live", slug: "consumables-are-live", posts_count: list.length, post_stream: { posts: list }, ...extra });

function forum(answer: (url: string) => Response | Promise<Response>) {
  const calls: { readonly url: string; readonly init: RequestInit | undefined }[] = [];

  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });

    return answer(url);
  };

  return { calls, transport };
}

const read = async (f: ReturnType<typeof forum>, link = ref(), offset = 0) => readDiscourseTopic(f.transport, link, 2_000, offset);

const textOf = (result: Awaited<ReturnType<typeof read>>): string => (result.kind === "page" ? result.page.text : "");

test("only a topic of an official Blizzard forum is read as JSON", () => {
  assert.deepEqual(discourseTopic(`${TOPIC}?u=someone#post_4`), { href: TOPIC + "?u=someone", prefix: "https://us.forums.blizzard.com/en/wow", id: 900, post: undefined });
  assert.equal(discourseTopic("https://eu.forums.blizzard.com/en/wow/t/900")?.id, 900);
  assert.equal(discourseTopic(`${TOPIC}/55`)?.post, 55);
  assert.deepEqual(discourseTopic("https://us.forums.blizzard.com/en/wow/t/900/55"), { href: "https://us.forums.blizzard.com/en/wow/t/900/55", prefix: "https://us.forums.blizzard.com/en/wow", id: 900, post: 55 });

  for (const raw of [
    "https://forums.blizzard.com/en/wow/t/x/900", "https://blizzard.com/en/wow/t/x/900", "https://us.forums.blizzard.com.evil.example/en/wow/t/x/900",
    "https://evil.example/us.forums.blizzard.com/en/wow/t/x/900", "https://xus.forums.blizzard.com/en/wow/t/x/900", "http://us.forums.blizzard.com/en/wow/t/x/900",
    "https://us.forums.blizzard.com:8443/en/wow/t/x/900", "https://user:pw@us.forums.blizzard.com/en/wow/t/x/900",
    "https://us.forums.blizzard.com/en/wow/c/general/12", "https://us.forums.blizzard.com/t/x/900", "https://us.forums.blizzard.com/en/wow/t/x/900/1/2",
    "https://us.forums.blizzard.com/en/wow/t/x/900.json", "https://us.forums.blizzard.com/en/wow/t/x", "https://us.forums.blizzard.com/en/wow/t/../../admin/900",
  ]) assert.equal(discourseTopic(raw), null, raw);
});

test("a post becomes readable text: paragraphs, bold, lists, quotes, emoji and entities", () => {
  assert.equal(clean(postText(OP), 1_000), "Elixirs now last **1 hour** & flasks cost less.\n\n- **Alchemy**\n-- Flask of the Titans needs 20 Gromsblood (was 30).\n- Dungeons give more herbs.\n\nWe’ll keep watching prices.");

  const quoted = '<aside class="quote no-group" data-username="Ann"><div class="title"><div class="quote-controls"></div><img src="https://x.example/a.png" class="avatar"> Ann:</div><blockquote><p>First line</p><p>Second &lt;line&gt;</p></blockquote></aside><p>Agreed <img src="https://emoji.example/joy.png" title=":joy:" class="emoji" alt=":joy:"></p>';
  assert.equal(clean(postText(quoted), 1_000), "Ann:\n\n> First line\n> Second <line>\n\nAgreed :joy:");

  const rest = '<ol><li>One</li><li>Two</li></ol><div class="lightbox-wrapper"><a class="lightbox" href="https://x.example/i.png"><img src="https://x.example/i.png" alt="image"><div class="meta"><span>image1920×1080 142 KB</span></div></a></div><script>alert(1)</script><h2>Notes</h2><p>a&nbsp;b &#8217; &#x2014; &#0; &bogus;</p><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>';
  assert.equal(clean(postText(rest), 1_000), "1. One\n2. Two\n\n[image]\n\n## Notes\n\na b ’ — &bogus;\n\nA | B |\n\n1 | 2 |");
});

test("the original post comes first and is whole; hidden, deleted and staff-only posts are left out", async () => {
  const f = forum(() => Response.json(topicJson(posts(
    { post_number: 2, username: "Ann", cooked: "<p>Thanks for the update!</p>", created_at: "2026-12-11T11:00:00Z" },
    { post_number: 3, username: "Bob", cooked: "<p>flagged text</p>", hidden: true },
    { post_number: 4, username: "Cy", cooked: "<p>gone</p>", deleted_at: "2026-12-11T12:00:00Z" },
    { post_number: 5, username: "Di", cooked: "<p>mod note</p>", post_type: 4 },
    { post_number: 6, username: "Ed", cooked: "<p>I agree with Ann.</p>", reply_to_post_number: 2 },
  ))));

  const result = await read(f);
  assert.ok(result.kind === "page");
  assert.equal(result.page.title, "Consumables are live");
  assert.equal(result.page.url, TOPIC);
  const text = result.page.text;

  assert.ok(text.startsWith("Original post (#1) by Kaivax (staff), 2026-12-11\n\nElixirs now last **1 hour** & flasks cost less."));
  assert.match(text, /Flask of the Titans needs 20 Gromsblood \(was 30\)\.\n- Dungeons give more herbs\./u);
  assert.match(text, /We’ll keep watching prices\./u);
  assert.match(text, /Reply \(#2\) by Ann, 2026-12-11\n\nThanks for the update!/u);
  assert.match(text, /Reply \(#6\) by Ed, reply to #2\n\nI agree with Ann\./u);
  assert.doesNotMatch(text, /flagged text|gone|mod note/u);
  assert.equal(result.page.nextOffset, undefined);

  assert.deepEqual(f.calls.map(call => call.url), ["https://us.forums.blizzard.com/en/wow/t/900.json"]);
  assert.equal(f.calls[0]?.init?.redirect, "manual", "a redirect is never followed to another address");
});

test("the reply that the link names is read even when it is not on the first page, and comes before the other replies", async () => {
  const f = forum(url => url.endsWith("/t/consumables-are-live/900/57.json")
    ? Response.json(topicJson([{ post_number: 56, cooked: "<p>near</p>" }, { post_number: 57, username: "Zed", cooked: "<p>The linked answer.</p>" }]))
    : Response.json(topicJson(posts({ post_number: 2, username: "Ann", cooked: "<p>First reply.</p>" }), { posts_count: 90 })));

  const result = await read(f, ref(`${TOPIC}/57`));
  const text = textOf(result);

  assert.ok(text.startsWith("Original post (#1)"));
  assert.ok(text.indexOf("Linked reply (#57) by Zed") > text.indexOf("We’ll keep watching"));
  assert.ok(text.indexOf("Linked reply (#57)") < text.indexOf("Reply (#2) by Ann"));
  assert.doesNotMatch(text, /near/u, "the neighbours of the linked reply are not read");
  assert.match(text, /This extract includes 3 of 90 posts\./u);
  assert.deepEqual(f.calls.map(call => call.url), ["https://us.forums.blizzard.com/en/wow/t/900.json", "https://us.forums.blizzard.com/en/wow/t/consumables-are-live/900/57.json"]);
});

test("a linked reply on the first page needs no second request, and one that cannot be read is said so", async () => {
  const onPage = forum(() => Response.json(topicJson(posts({ post_number: 2, username: "Ann", cooked: "<p>First reply.</p>" }))));
  assert.match(textOf(await read(onPage, ref(`${TOPIC}/2`))), /Linked reply \(#2\) by Ann/u);
  assert.equal(onPage.calls.length, 1);

  const deleted = forum(() => Response.json(topicJson(posts({ post_number: 2, cooked: "<p>gone</p>", deleted_at: "2026-12-11T12:00:00Z" }))));
  const gone = textOf(await read(deleted, ref(`${TOPIC}/2`)));
  assert.match(gone, /The reply that the link points to \(#2\) could not be read\./u);
  assert.match(gone, /^Original post \(#1\)/u);
  assert.equal(deleted.calls.length, 1, "a post that the first page shows as deleted is not asked for again");

  const missing = forum(url => url.endsWith("/57.json") ? new Response("not found", { status: 404 }) : Response.json(topicJson(posts(), { posts_count: 90 })));
  const lost = textOf(await read(missing, ref(`${TOPIC}/57`)));
  assert.match(lost, /The reply that the link points to \(#57\) could not be read\./u);
  assert.match(lost, /^Original post \(#1\)/u, "the original post still comes back");
  assert.equal(missing.calls.length, 2);

  const badSlug = forum(() => Response.json(topicJson(posts(), { slug: "../../admin" })));
  assert.match(textOf(await read(badSlug, ref(`${TOPIC}/57`))), /could not be read/u);
  assert.equal(badSlug.calls.length, 1, "a slug that is not plain is never put in an address");
});

test("a failed or stalled reply request keeps the original and reports the number of posts read", async () => {
  for (const answer of [() => new Response("unavailable"), () => new Promise<Response>(() => undefined)]) {
    const f = forum(url => url.endsWith("/57.json") ? answer() : Response.json(topicJson(posts(), { posts_count: 90 })));
    const text = textOf(await readDiscourseTopic(f.transport, ref(`${TOPIC}/57`), 100));
    assert.match(text, /We’ll keep watching prices\./u);
    assert.match(text, /#57\) could not be read/u);
    assert.match(text, /This extract includes 1 of 90 posts\./u);
  }
});

test("a long topic is cut in sections that keep the original post first", async () => {
  const many = Array.from({ length: 19 }, (_, index) => ({ post_number: index + 2, username: `User${index}`, cooked: `<p>${"reply words ".repeat(250)}</p>` }));
  const f = forum(() => Response.json(topicJson(posts(...many))));

  const pages: string[] = [];
  let offset = 0;

  for (let step = 0; step < 10; step += 1) {
    const section = await read(f, ref(), offset);
    assert.ok(section.kind === "page");
    assert.equal(section.page.text.length <= 16_000, true);
    pages.push(section.page.text);

    if (section.page.nextOffset === undefined) break;
    offset = section.page.nextOffset;
  }

  assert.ok(pages.length >= 2 && pages.length < 10, `${pages.length} sections`);
  assert.ok(pages[0]?.startsWith("Original post (#1)"));
  assert.doesNotMatch(pages.slice(1).join(""), /Original post/u);
  assert.match(pages.at(-1) ?? "", /Reply \(#20\) by User18/u);
});

test("a read that fails in any way is a failed read, so the browser path can take over", async () => {
  const answers = {
    "redirect": () => new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
    "not found": () => new Response("nope", { status: 404 }),
    "html": () => new Response("<html>blocked</html>", { status: 200 }),
    "another topic": () => Response.json(topicJson(posts(), { id: 901 })),
    "private message": () => Response.json(topicJson(posts(), { archetype: "private_message" })),
    "invisible": () => Response.json(topicJson(posts(), { visible: false })),
    "no original post": () => Response.json(topicJson([{ post_number: 2, cooked: "<p>reply</p>" }])),
    "hidden original post": () => Response.json(topicJson([{ post_number: 1, cooked: "<p>x</p>", hidden: true }])),
    "wrong shape": () => Response.json({ id: 900, post_stream: {} }),
    "throw": (): Response => { throw new Error("network"); },
  } satisfies Record<string, () => Response>;

  for (const [name, answer] of Object.entries(answers)) assert.deepEqual(await read(forum(answer)), { kind: "failed" }, name);
});

test("a stalled cancellation cannot hold up the forum fallback", { timeout: 1_000 }, async () => {
  const stalled = forum(() => new Response(new ReadableStream<Uint8Array>({
    cancel: () => new Promise<void>(() => undefined),
  })));

  assert.deepEqual(await readDiscourseTopic(stalled.transport, ref(), 20), { kind: "failed" });
});

test("a slow or oversized reply stops at the deadline or the byte cap and is cancelled", async () => {
  const state = { cancelled: false, pulls: 0 };

  const stream = (pull: (controller: ReadableStreamDefaultController<Uint8Array>) => void) => {
    state.cancelled = false;
    state.pulls = 0;

    return new Response(new ReadableStream<Uint8Array>({ pull(controller) { state.pulls += 1; pull(controller); }, cancel() { state.cancelled = true; } }));
  };

  const started = Date.now();
  assert.deepEqual(await readDiscourseTopic(forum(() => stream(() => undefined)).transport, ref(), 100), { kind: "failed" });
  assert.ok(Date.now() - started < 2_000);
  assert.equal(state.cancelled, true);

  assert.deepEqual(await read(forum(() => stream(controller => controller.enqueue(new Uint8Array(128 * 1024).fill(0x20))))), { kind: "failed" });
  assert.equal(state.cancelled, true);
  assert.ok(state.pulls <= 8, `read ${state.pulls} chunks`);

  const late = forum(() => new Promise<Response>(() => undefined));
  assert.deepEqual(await readDiscourseTopic(late.transport, ref(), 50), { kind: "failed" });
});
