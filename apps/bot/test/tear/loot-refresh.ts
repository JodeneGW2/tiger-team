import { readdirSync, readFileSync } from "node:fs";
import { splitStatements } from "@anomaly/tear-cloudflare";
import type { D1Database } from "@tiger/core/d1-types";
import * as Schema from "effect/Schema";
import { runLootBoard } from "../../src/loot-board.ts";
import { run } from "../run-effect.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const migrationDir = new URL("../../../../packages/core/migrations/", import.meta.url);

const now = "2026-11-02T18:00:00.000Z";

const writeTime = "2026-11-02T18:00:01.000Z";

const cronTime = "2026-11-02T18:00:02.000Z";

const source = Schema.Literals(["cron", "write"]);

const options = Schema.Struct({ first: source, other: Schema.Literals(["write", "write-and-cron"]) });

const message = Schema.Struct({ content: Schema.String });

async function seed(db: D1Database): Promise<void> {
  for (const file of readdirSync(migrationDir).filter(name => name.endsWith(".sql")).sort()) {
    for (const sql of splitStatements(readFileSync(new URL(file, migrationDir), "utf8"))) {
      await db.prepare(sql).run();
    }
  }

  await db.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES ('officer', 'Officer', 'raider', '[]', ?)").bind(now).run();
  await db.prepare("INSERT INTO raids (id, starts_at, ends_at, instance, size, status) VALUES (1, '2026-11-02T17:00:00Z', '2026-11-02T19:00:00Z', 'Test raid', 10, 'done')").run();
  await db.prepare("INSERT INTO qm_seasons (id, name, status, seed, started_by, started_at) VALUES (1, 'Test season', 'open', 'test', 'officer', ?)").bind(now).run();
  await db.prepare("INSERT INTO qm_drops (id, season_id, raid_id, boss, item_name, prized, state, opened_by, opened_at, winner_id, delivered_at) VALUES (1, 1, 1, 'Boss', 'Original item', 0, 'delivered', 'officer', ?, 'officer', ?)").bind(now, now).run();
}

export async function raceLootRefresh(db: D1Database, input: typeof options.Encoded) {
  const { first, other } = Schema.decodeUnknownSync(options)(input);
  const env = { DB: db, DISCORD_BOT_TOKEN: "synthetic", DISCORD_LOOT_STANDINGS_CHANNEL_ID: "900000000000000001" };
  let nextId = 0;
  let waitingForWrite = false;
  let discordCallsWhileWaiting = 0;
  const events: string[] = [];
  const contents = new Map<string, string>();

  const transport: typeof fetch = async (url, init) => {
    if (waitingForWrite) discordCallsWhileWaiting++;
    const path = new URL(String(url)).pathname;

    if (init?.method === "POST") {
      const id = String(++nextId);
      contents.set(id, Schema.decodeUnknownSync(message)(JSON.parse(Schema.decodeUnknownSync(Schema.String)(init.body))).content);

      return Response.json({ id });
    }

    if (init?.method === "PATCH") {
      const content = Schema.decodeUnknownSync(message)(JSON.parse(Schema.decodeUnknownSync(Schema.String)(init.body))).content;

      if (content.startsWith("**Loot standings ·")) {
        events.push("refresh");

        if (events.length === 1) {
          waitingForWrite = true;
          await db.prepare("UPDATE qm_drops SET item_name = 'Corrected item' WHERE id = 1").run();
          events.push("write");
          const write = run(env.DB, runLootBoard(env, writeTime, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "write"));
          const cron = other === "write-and-cron" ? run(env.DB, runLootBoard(env, cronTime, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "cron")) : Promise.resolve();
          await Promise.all([write, cron]);
          waitingForWrite = false;
        }
      }

      contents.set(path.split("/").at(-1) ?? "", content);

      return Response.json({});
    }

    return Response.json(path === "/users/@me" ? { id: "bot" } : []);
  };

  await seed(db);
  await run(env.DB, runLootBoard(env, now, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), "write"));
  await db.prepare("UPDATE qm_seasons SET name = 'Edited season' WHERE id = 1").run();
  await run(env.DB, runLootBoard(env, now, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), first));

  return { events, discordCallsWhileWaiting, correctedItemPosted: [...contents.values()].some(content => content.includes("Corrected item")) };
}
