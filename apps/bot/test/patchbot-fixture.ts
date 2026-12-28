import type { WithDb } from "./run-effect.ts";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { openMigratedDatabase, SqliteD1 } from "../../../packages/core/test/data-test-adapter.ts";
import { PATCHBOT_SOURCES } from "../src/patchbot-feed.ts";
import type { PatchbotEnv } from "../src/patchbot-jobs.ts";
import fakeDiscord from "./fake-discord/api.ts";
import { fakeMessageId } from "./fake-discord/messages.ts";

export const PATCHBOT_CHANNEL = "300000000000000010";

export function feedItem(id: number, category = "Forever", date = "2026-10-03T22:10:00Z", title = "New Forever news"): string {
  return `<item><guid>https://www.wowhead.com/news=${id}</guid><title>${title}</title>
    <category>${category}</category><link>https://www.wowhead.com/news=${id}/news</link>
    <pubDate>${date}</pubDate><description><![CDATA[<p>News &amp; updates.</p>Continue reading »]]></description></item>`;
}

export function feed(...items: readonly string[]): string {
  return `<rss version="2.0"><channel><title>Wowhead News</title>${items.join("")}</channel></rss>`;
}

export interface IcyPostFixture {
  readonly id: number;
  readonly date_gmt: string;
  readonly slug: string;
  readonly categories: readonly number[];
  readonly title: { readonly rendered: string };
  readonly excerpt: { readonly rendered: string };
}

export function icyPost(id: number, categories: readonly number[] = [2910], date = "2026-10-03T22:10:00", slug = `forever-news-${id}`): IcyPostFixture {
  return {
    id, date_gmt: date, slug, categories,
    title: { rendered: "Forever &#8211; news &amp; more" },
    excerpt: { rendered: "<p>Icy &amp; summary.</p>\n" },
  };
}

export function icyList(...posts: readonly IcyPostFixture[]): string {
  return JSON.stringify(posts);
}

export function changesEntry(id: string, date = "2026-10-03", label = "Hotfix", summary = "Changes &amp; fixes."): string {
  return `<li id="${id}"><div class="bt-build-id"><h2><time dateTime="${date}">October 3, 2026</time></h2><span class="pn-version">${label}</span></div>`
    + `<div class="bt-build-body"><p>${summary}<!-- --> <a href="/talents">talents</a></p><ul><li><span>Line</span></li></ul></div></li>`;
}

export function changesPage(...entries: readonly string[]): string {
  return `<html><section><ul><li id="30675695"><div class="bt-build-id"><h2><time dateTime="2026-10-29">Oct 29</time></h2><span class="pn-version">Blue</span></div>`
    + `<div class="bt-build-body"><p>Forum post</p></div></li></ul></section><ol class="bt-builds pn-builds">${entries.join("")}</ol></html>`;
}

export type FixtureSource = "wowhead" | "icy-veins" | "foreverchanges";

const SOURCE_PATH: Readonly<Record<FixtureSource, string>> = {
  "wowhead": "/__patchbot-feed",
  "icy-veins": "/__patchbot-feed/icy-veins",
  "foreverchanges": "/__patchbot-feed/foreverchanges",
};

export function patchbotFixture() {
  const { database, d1 } = openMigratedDatabase();
  const fakeDatabase = new DatabaseSync(":memory:");
  fakeDatabase.exec(readFileSync(new URL("./fake-discord/migrations/0001_calls.sql", import.meta.url), "utf8"));
  const fakeEnv = { FAKE_DB: new SqliteD1(fakeDatabase) };
  const env: WithDb<PatchbotEnv> & { readonly DISCORD_PATCHBOT_CHANNEL_ID: string } = { DB: d1, DISCORD_APPLICATION_ID: "100000000000000001", DISCORD_GUILD_ID: "200000000000000001", DISCORD_BOT_TOKEN: "local-test-token", DISCORD_PATCHBOT_CHANNEL_ID: PATCHBOT_CHANNEL };

  const transport: typeof fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const source = PATCHBOT_SOURCES.find(candidate => candidate.url === url)?.key;
    const request = new Request(source === undefined ? input : `https://fake.test${SOURCE_PATH[source]}`, init);

    return fakeDiscord.fetch(request, fakeEnv);
  };

  return {
    database,
    fakeDatabase,
    env,
    transport,
    async setFeed(xml: string, status = 200, source: FixtureSource = "wowhead"): Promise<void> {
      await fakeDiscord.fetch(new Request(`https://fake.test${SOURCE_PATH[source]}`, {
        method: "POST", body: JSON.stringify({ xml, status }),
      }), fakeEnv);
    },
    posts() {
      return this.messages().filter(row => String(row["body"]).includes('"embeds"'));
    },
    messages() {
      const rooms = new Set([PATCHBOT_CHANNEL, ...this.threadIds()]);

      return fakeDatabase.prepare("SELECT path, body FROM calls WHERE method = 'POST' AND path LIKE '/api/v10/channels/%/messages' ORDER BY seq").all()
        .filter(row => rooms.has(String(row["path"]).split("/")[4] ?? ""));
    },
    threads() {
      return fakeDatabase.prepare("SELECT seq, path, body FROM calls WHERE method = 'POST' AND path = ? ORDER BY seq").all(`/api/v10/channels/${PATCHBOT_CHANNEL}/threads`);
    },
    threadIds(): readonly string[] {
      return fakeDatabase.prepare("SELECT seq FROM calls WHERE method = 'POST' AND path = ? ORDER BY seq").all(`/api/v10/channels/${PATCHBOT_CHANNEL}/threads`).map(row => fakeMessageId(Number(row["seq"])));
    },
    feedCalls(source: FixtureSource = "wowhead"): number {
      return Number(fakeDatabase.prepare("SELECT COUNT(*) AS count FROM calls WHERE path = ?").get(SOURCE_PATH[source])?.["count"]);
    },
    close(): void {
      database.close();
      fakeDatabase.close();
    },
  };
}
