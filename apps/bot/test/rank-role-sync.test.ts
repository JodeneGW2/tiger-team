import assert from "node:assert/strict";
import { test } from "node:test";
import { syncRankRoles } from "../src/rank-role-sync.ts";
import { PROD_VARS } from "../prod-vars.ts";
import { runPure } from "./run-effect.ts";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";

for (const rank of ["gm", "officer", "raider", "trial", "reserve", "member"] as const) {
  test(`${rank} uses the required founding roles and can clear the mark`, async () => {
    const rankRoles = JSON.parse(PROD_VARS.DISCORD_RANK_ROLE_IDS);
    const gmRole = PROD_VARS.DISCORD_GM_ROLE_ID;
    const held = new Set<string>([rank === "gm" ? gmRole : rankRoles[rank]]);

    const transport: typeof fetch = async (input, init) => {
      const role = new URL(String(input)).pathname.split("/").at(-1);
      assert.ok(role);
      assert.notEqual(role, gmRole, "rank commands do not write a role above the bot");

      if (init?.method === "PUT") held.add(role);

      if (init?.method === "DELETE") held.delete(role);

      return new Response(null, { status: 204 });
    };

    const env = { ...PROD_VARS, DISCORD_BOT_TOKEN: "test-token" };
    assert.equal(await runPure(syncRankRoles(env, "200000000000000001", rank, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), true)), true);
    const expected = rank === "gm" ? [gmRole, rankRoles.founding] : [rankRoles[rank], rankRoles.founding];
    assert.deepEqual(held, new Set(expected));
    assert.equal(await runPure(syncRankRoles(env, "200000000000000001", rank, withDiscordGlobalLimit(transport, createDiscordGlobalLimit()), false)), true);
    assert.deepEqual(held, new Set([rank === "gm" ? gmRole : rankRoles[rank]]));
  });
}
