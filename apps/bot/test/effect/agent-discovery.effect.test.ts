import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import { LeaseLost } from "../../src/capabilities/lease.ts";
import { InvalidInput, runEffect } from "../../src/capabilities/contract.ts";
import { CapabilityCatalog, discoverCapabilities } from "../../src/capabilities/discovery.ts";
import { COMMAND_DEFINITIONS } from "../../src/commands.ts";


it.effect("discover_capabilities runEffect rejects invalid input before handler, and preserves faults", () =>
  Effect.gen(function* () {
    const guide = {
      commandTypes: { "1": "slash_command" },
      optionTypes: { "3": "string" },
      integrationTypes: { "0": "server_installation" },
      contexts: { "0": "server_channel" },
      defaults: { required: false, autocomplete: false, default_member_permissions: "no extra Discord permission" },
      permissions: {},
      limits: "limits",
    };

    let serviceReads = 0;

    const services = Context.make(CapabilityCatalog, {
      blocked: [],
      commands: COMMAND_DEFINITIONS,
      commandFieldGuide: guide,
      tools: () => Effect.sync(() => {
        serviceReads += 1;

        return [
          { name: "forever_news", description: "First. Second." },
          { name: "my_loot" },
        ];
      }),
    });

    const viaEffect = yield* Effect.result(runEffect(discoverCapabilities, {}, services));
    assert.ok(Result.isSuccess(viaEffect));
    assert.equal(serviceReads, 1);

    for (const invalid of [{ extra: 1 }, null]) {
      const badEffect = yield* Effect.result(runEffect(discoverCapabilities, invalid, services));
      assert.ok(Result.isFailure(badEffect) && badEffect.failure instanceof InvalidInput && badEffect.failure.capability === "discover_capabilities");
    }

    assert.equal(serviceReads, 1, "invalid direct input must not read the catalog");

    const unregistered = Context.make(CapabilityCatalog, {
      blocked: [],
      commands: [],
      commandFieldGuide: guide,
      tools: () => Effect.succeed([{ name: "unregistered_tool" }]),
    });

    const unregisteredExit = yield* Effect.exit(runEffect(discoverCapabilities, {}, unregistered));
    assert.ok(Exit.isFailure(unregisteredExit) && Cause.squash(unregisteredExit.cause) instanceof Error);

    for (const fault of [new Error("catalog fault"), new LeaseLost("catalog lease lost")]) {
      const broken = Context.make(CapabilityCatalog, {
      blocked: [],
        commands: [],
        commandFieldGuide: guide,
        tools: () => Effect.promise(() => Promise.reject(fault)),
      });

      const exit = yield* Effect.exit(runEffect(discoverCapabilities, {}, broken));
      assert.ok(Exit.isFailure(exit) && Cause.squash(exit.cause) === fault);
    }
  }));
