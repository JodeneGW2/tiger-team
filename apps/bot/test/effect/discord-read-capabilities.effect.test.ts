import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Match from "effect/Match";
import * as Result from "effect/Result";
import type * as Schema from "effect/Schema";
import { type ChatContract } from "../../src/capabilities/chat-tool.ts";
import { InvalidInput, runEffect, type Capability, type FailureOf, type Operations, type OutputOf, type Stop } from "../../src/capabilities/contract.ts";
import {
  channelPermissionsAction, DiscordReadRefusal, DiscordReads, discordReadActions, findDiscordMemberAction,
  listChannelsAction, listRolesAction, readChannelMessagesAction, recentAdminChangesAction, type GuildMember, type Server,
} from "../../src/capabilities/discord-reads.ts";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { MEMBER, NOW, OFFICER } from "../discord-admin-fixture.ts";

import { runCapability, withFakeOperation } from "../run-effect.ts";

const CHANNEL_ID = "820000000000000000";

const GUILD = "700000000000000000";

const REFUSED = "Only a current officer or the GM can use this Discord tool.";

const SERVER: Server = {
  highest: 50,
  roles: [
    { id: GUILD, name: "@everyone", managed: false, position: 0, permissions: "0" },
    { id: "710000000000000001", name: "Officer", managed: false, position: 40, permissions: "8" },
    { id: "710000000000000002", name: "Member", managed: false, position: 10, permissions: "0" },
    { id: "710000000000000003", name: "Bot", managed: true, position: 60, permissions: "0" },
  ],
  channels: [
    { id: "720000000000000001", name: "general", type: 0, parent_id: null, permission_overwrites: [] },
    { id: "720000000000000002", name: "Rooms", type: 4, parent_id: null, permission_overwrites: [] },
  ],
};

const unused = (job: string) => () => { throw new Error(`The job ${job} ran.`); };

const unusedEffect = (job: string) => () => Effect.sync(() => { throw new Error(`The job ${job} ran.`); });

function reads(jobs: Partial<DiscordReads["Service"]> = {}): Context.Context<DiscordReads> {
  return Context.make(DiscordReads, {
    guildId: GUILD, requester: OFFICER, rankKeys: () => new Map(), officerServer: unusedEffect("officerServer"), readableServer: unusedEffect("readableServer"),
    permissionNames: () => [], channelBits: unused("channelBits"), planOperations: () => [], memberRoles: unusedEffect("memberRoles"), memberPage: unusedEffect("memberPage"),
    rosterRanks: unusedEffect("rosterRanks"), rosterMains: unusedEffect("rosterMains"), canReplyWithChannel: () => Effect.succeed(true), messages: unusedEffect("messages"), history: unusedEffect("history"), failureReceipts: unusedEffect("failureReceipts"), ...jobs,
  });
}

type ReadContract = typeof discordReadActions[number]["contract"];

type ReadFailure = InvalidInput | FailureOf<ReadContract>;

function entry<C extends ReadContract, E extends FailureOf<C> | Stop>(capability: Capability<C, DiscordReads | Operations, E>, args: Schema.Json) {
  return {
    name: capability.contract.name,
    run: (services: Context.Context<DiscordReads>, input: Schema.Json = args): Promise<Result.Result<OutputOf<ReadContract>, ReadFailure>> => runCapability(capability, input, services),
    runEffect: (services: Context.Context<DiscordReads>, input: Schema.Json = args): Effect.Effect<OutputOf<ReadContract>, ReadFailure | Stop> => withFakeOperation(runEffect(capability, input, services)),
  };
}

function person(index: number, names: Partial<GuildMember["user"]> & { readonly nick?: string } = {}): GuildMember {
  const baseUser = {
    id: String(800_000_000_000_000_000n + BigInt(index)),
    username: names.username ?? `user${index}`,
    global_name: names.global_name ?? null,
  };

  const user: GuildMember["user"] = names.bot === undefined ? baseUser : { ...baseUser, bot: names.bot };

  if (names.nick !== undefined) return { user, roles: [], nick: names.nick };

  return { user, roles: [] };
}

it.effect("Discord read runEffect rejects invalid input, stays lazy, and matches run on refusals", () =>
  withFakeOperation(Effect.gen(function* () {
    const seen: string[] = [];

    const refuse = (job: string) => () => Effect.suspend(() => {
      seen.push(job);

      return Effect.fail(new DiscordReadRefusal({ reason: Match.value(job).pipe(
        Match.withReturnType<DiscordReadRefusal["reason"]>(),
        Match.when("officer", () => "officer_server"),
        Match.when("readable", () => "readable_server"),
        Match.orElse(() => "history"),
      ), message: REFUSED }));
    });

    const services = reads({ officerServer: refuse("officer"), readableServer: refuse("readable"), history: refuse("history") });

    const valid = [
      entry(listChannelsAction, {}),
      entry(listRolesAction, {}),
      entry(listRolesAction, { policy: true }),
      entry(listRolesAction, { rank: "Member" }),
      entry(channelPermissionsAction, { channelId: CHANNEL_ID }),
      entry(channelPermissionsAction, { channelId: CHANNEL_ID, roleIds: [] }),
      entry(channelPermissionsAction, { channelId: CHANNEL_ID, memberId: MEMBER }),
      entry(findDiscordMemberAction, { name: "ab" }),
      entry(readChannelMessagesAction, { channelId: CHANNEL_ID }),
      entry(recentAdminChangesAction, {}),
    ] as const;

    const rejectAll = <C extends ChatContract, E extends FailureOf<C> | Stop>(capability: Capability<C, DiscordReads | Operations, E>, inputs: readonly Schema.Json[]) =>
      Effect.gen(function* () {
        for (const bad of inputs) {
          const label = `${capability.contract.name} ${JSON.stringify(bad)}`;
          const badEffect = yield* Effect.result(runEffect(capability, bad, services));
          assert.ok(Result.isFailure(badEffect) && badEffect.failure instanceof InvalidInput && badEffect.failure.capability === capability.contract.name, `${label} effect`);
          assert.deepEqual(seen, [], "mixed or unknown arguments reach no job");
        }
      });

    yield* rejectAll(listRolesAction, [
      { policy: true, rank: "Member" },
      { policy: false },
      { policy: true, unknown: 1 },
      { rank: "Member", unknown: 1 },
      { rank: "a".repeat(101) },
    ]);

    yield* rejectAll(channelPermissionsAction, [
      { channelId: CHANNEL_ID, roleIds: [], memberId: MEMBER },
      { channelId: CHANNEL_ID, roleIds: ["840000000000000001"], memberId: MEMBER },
      { channelId: CHANNEL_ID, unknown: 1 },
      { channelId: CHANNEL_ID, roleIds: [], unknown: 1 },
      { channelId: CHANNEL_ID, memberId: MEMBER, unknown: 1 },
    ]);

    for (const item of valid) {
      const pending = item.runEffect(services);
      assert.deepEqual(seen, [], "runEffect stays lazy until executed");
      const direct = yield* Effect.promise(() => item.run(services));
      const fromEffect = yield* Effect.result(pending);
      assert.deepEqual(fromEffect, direct, item.name);
      assert.equal(seen.length, 2, item.name);
      seen.length = 0;
    }
  })));

it.effect("Discord read runEffect agrees with run on success, domain refusals, and LeaseLost", () =>
  withFakeOperation(Effect.gen(function* () {
    const services = reads({
      rankKeys: () => new Map([["710000000000000001", "officer"]]),
      officerServer: () => Effect.succeed(SERVER),
      readableServer: () => Effect.succeed(SERVER),
      channelBits: () => 1n << 10n,
      memberRoles: () => Effect.succeed(["710000000000000002"]),
      memberPage: () => Effect.succeed([person(0, { username: "Rowan" })]),
      rosterRanks: () => Effect.succeed([]),
      messages: () => Effect.succeed([{ id: "900000000000000001", content: "hi", timestamp: NOW, author: { id: OFFICER, username: "Officer" } }]),
      history: () => Effect.succeed({ readableChannels: [], ownDmChannels: [], changes: [], steps: [] }),
      failureReceipts: () => Effect.succeed([]),
    });

    const checks = [
      entry(listChannelsAction, {}),
      entry(listRolesAction, {}),
      entry(listRolesAction, { policy: true }),
      entry(listRolesAction, { rank: "Officer" }),
      entry(channelPermissionsAction, { channelId: "720000000000000001" }),
      entry(channelPermissionsAction, { channelId: "720000000000000001", roleIds: ["710000000000000002"] }),
      entry(channelPermissionsAction, { channelId: "720000000000000001", memberId: MEMBER }),
      entry(findDiscordMemberAction, { name: "kael" }),
      entry(readChannelMessagesAction, { channelId: "720000000000000001" }),
      entry(recentAdminChangesAction, {}),
    ] as const;

    for (const item of checks) {
      const direct = yield* Effect.promise(() => item.run(services));
      assert.deepEqual(yield* Effect.result(item.runEffect(services)), direct, item.name);
    }

    const missingRank = yield* Effect.promise(() => runCapability(listRolesAction, { rank: "Ghost" }, services));
    assert.deepEqual(yield* Effect.result(runEffect(listRolesAction, { rank: "Ghost" }, services)), missingRank);

    const missingChannel = yield* Effect.promise(() => runCapability(channelPermissionsAction, { channelId: "720000000000000099", roleIds: [] }, services));
    assert.deepEqual(yield* Effect.result(runEffect(channelPermissionsAction, { channelId: "720000000000000099", roleIds: [] }, services)), missingChannel);

    const lost = new LeaseLost("The run is closed.");
    const fail = () => Effect.die(lost);
    const officer = { officerServer: () => Effect.succeed(SERVER) };
    const readable = { readableServer: () => Effect.succeed(SERVER) };

    const jobs = [
      ["officerServer", entry(listChannelsAction, {}), { officerServer: fail }],
      ["officerServer policy", entry(listRolesAction, { policy: true }), { officerServer: fail }],
      ["readableServer", entry(readChannelMessagesAction, { channelId: "720000000000000001" }), { readableServer: fail }],
      ["history", entry(recentAdminChangesAction, {}), { history: fail }],
      ["memberRoles", entry(channelPermissionsAction, { channelId: "720000000000000001", memberId: MEMBER }), { ...officer, memberRoles: fail }],
      ["memberPage", entry(findDiscordMemberAction, { name: "ab" }), { ...officer, memberPage: fail }],
      ["rosterRanks", entry(findDiscordMemberAction, { name: "ab" }), { ...officer, memberPage: () => Effect.succeed([]), rosterRanks: fail }],
      ["messages", entry(readChannelMessagesAction, { channelId: "720000000000000001" }), { ...readable, messages: fail }],
      ["failureReceipts", entry(recentAdminChangesAction, {}), { history: () => Effect.succeed({ readableChannels: [], ownDmChannels: [], changes: [], steps: [] }), failureReceipts: fail }],
    ] as const;

    for (const [label, item, override] of jobs) {
      const exit = yield* Effect.exit(item.runEffect(reads(override)));
      assert.ok(Exit.isFailure(exit) && Cause.squash(exit.cause) === lost, `${label} runEffect`);
    }
  })));

it.effect("Discord read parameter schemas match runtime defaults, limits, and member role continuation", () =>
  withFakeOperation(Effect.gen(function* () {
    assert.deepEqual(readChannelMessagesAction.contract.parameters["required"], ["channelId"]);
    assert.deepEqual(recentAdminChangesAction.contract.parameters["required"] ?? [], []);

    const badAfter = yield* Effect.result(runEffect(findDiscordMemberAction, { name: "kael", after: "800000000000000001" }, reads()));
    assert.ok(Result.isFailure(badAfter) && badAfter.failure instanceof InvalidInput);

    const roleId = "710000000000000002";

    const services = reads({
      officerServer: () => Effect.succeed(SERVER),
      memberPage: () => Effect.succeed([{ ...person(0, { username: "Rowan" }), roles: [roleId] }]),
      rosterMains: () => Effect.succeed({ levelsObservedAt: null, members: [] }),
    });

    const found = yield* Effect.result(runEffect(findDiscordMemberAction, { role: roleId, after: "700000000000000001" }, services));
    assert.ok(Result.isSuccess(found));
    assert.ok("incomplete" in found.success);
    assert.equal(found.success.incomplete, false);
    assert.equal(found.success.nextAfter, null);
  })));
