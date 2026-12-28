import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { openMigratedDatabase } from "../../../../packages/core/test/data-test-adapter.ts";
import { officerMembersAccess } from "../../src/agent-parity-officer.ts";
import { botOperationLayer } from "../../src/operation-layer.ts";
import {
  MemberRank,
} from "../../src/capabilities/officer-members.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

const NOW = "2026-12-15T12:00:00.000Z";

const GM = "300000000000000001";

const MEMBER = "300000000000000002";

const unexpected = (): never => assert.fail("unexpected job");

it.effect("officerMembersAccess roster target and main preserve active, departed, legacy, malformed, and confirmed-main behavior", () =>
  Effect.gen(function* () {
    const DEPARTED = "300000000000000005";
    const TRIAL_MEMBER = "300000000000000006";
    const OFFICERS_CHANNEL = "500000000000000010";

    const { database, d1 } = yield* Effect.acquireRelease(
      Effect.sync(openMigratedDatabase),
      ({ database }) => Effect.sync(() => database.close()),
    );

    const insert = database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at, founding, left_at) VALUES (?, ?, ?, ?, ?, ?, ?)");

    insert.run(GM, "Leader", "gm", "[]", NOW, 0, null);
    insert.run(MEMBER, "T*ess", "trial", '["loot"]', NOW, 1, null);
    insert.run(DEPARTED, "Old", "raider", "[]", NOW, 0, NOW);
    insert.run(TRIAL_MEMBER, "Novice", "trial", "[]", NOW, 0, null);
    database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Tess', 'Thorn', 'mage', '', 'ranged', 1)").run(MEMBER);
    database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Alt', 'Name', 'warrior', '', 'melee', 0)").run(MEMBER);
    database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, 'Gone', 'Main', 'priest', '', 'healer', 1, ?)").run(MEMBER, NOW);
    database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, 'Alt', 'Only', 'warrior', '', 'melee', 0)").run(TRIAL_MEMBER);
    database.prepare("INSERT INTO characters (member_id, first_name, last_name, class, spec, role, is_main, archived_at) VALUES (?, 'Old', 'Main', 'priest', '', 'healer', 1, ?)").run(TRIAL_MEMBER, NOW);

    const env = { DISCORD_GUILD_ID: "200000000000000001", DISCORD_BOT_TOKEN: "test-token", DISCORD_OFFICERS_CHANNEL_ID: OFFICERS_CHANNEL };
    const layer = botOperationLayer({ DB: d1 });
    const access = (requester: string) => officerMembersAccess(env, withDiscordGlobalLimit(unexpected, createDiscordGlobalLimit()), { requester, requestId: "req-1", now: NOW });
    const targetOf = (requester: string, memberId: string) => Context.get(access(requester).rank(undefined), MemberRank).roster.target(memberId).pipe(Effect.provide(layer));
    const mainOf = (memberId: string) => Context.get(access(GM).rank(undefined), MemberRank).roster.main(memberId).pipe(Effect.provide(layer));

    assert.deepEqual(yield* targetOf(GM, MEMBER), { displayName: "T*ess", rank: "trial", founding: true, duties: ["loot"] });
    assert.equal(yield* targetOf(GM, DEPARTED), null);
    assert.equal(yield* targetOf(GM, "300000000000000009"), null);
    assert.deepEqual(yield* mainOf(MEMBER), { name: "Tess Thorn", className: "mage", role: "ranged" });
    assert.equal(yield* mainOf(TRIAL_MEMBER), null);

    database.prepare("UPDATE members SET rank = 'reserve', founding = 0, duties = '[\"legacy\"]' WHERE id = ?").run(MEMBER);
    assert.deepEqual(yield* targetOf(GM, MEMBER), { displayName: "T*ess", rank: "reserve", founding: false, duties: ["legacy"] });

    for (const raw of ["not json", "", "{}", "null", "123", '"loot"', "[1]", '["loot", 2]']) {
      database.prepare("UPDATE members SET rank = 'trial', duties = ? WHERE id = ?").run(raw, MEMBER);
      assert.deepEqual(yield* targetOf(GM, MEMBER), { displayName: "T*ess", rank: "trial", founding: false, duties: [] }, raw);
    }
  }));
