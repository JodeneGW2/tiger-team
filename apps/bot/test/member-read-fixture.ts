import assert from "node:assert/strict";
import { createDiscordGlobalLimit, withDiscordGlobalLimit } from "@tiger/core/discord";
import type { quietStack } from "./quiet-stack.ts";
import type { withSkillPointer } from "../src/agent-catalog.ts";
import { run as runEffect } from "./run-effect.ts";
import { agentToolDefinitions } from "../src/agent-definitions.ts";
import { toolbox } from "../src/agent-tools.ts";
import { PrivacyLedger } from "../src/privacy-ledger.ts";
import { NO_INTAKE } from "../src/outside-content.ts";
import { rolesOf } from "../src/agent-tool-registry.ts";
import type { D1Database, D1PreparedStatement, D1Result, D1Value } from "@tiger/core/d1-types";

export interface MemberReadHooks {
  readonly onMemberCheckBefore?: (count: number) => Promise<void> | void;
  readonly onMemberCheckAfter?: (count: number) => void;
  readonly onRecordBefore?: (count: number, query: string) => Promise<void> | void;
  readonly onRecordAfter?: (count: number, query: string) => void;
}

export function observeMemberReads(base: D1Database, isRecordQuery: (query: string) => boolean, hooks: MemberReadHooks = {}) {
  let memberChecks = 0;
  let recordReads = 0;
  let totalReads = 0;

  const isMemberOnlyQuery = (query: string) => /\bFROM\s+members\b/iu.test(query) && !isRecordQuery(query);

  const runHooked = async <T>(query: string, execute: () => Promise<T>): Promise<T> => {
    totalReads += 1;

    if (isMemberOnlyQuery(query)) {
      memberChecks += 1;
      const count = memberChecks;
      await hooks.onMemberCheckBefore?.(count);
      const value = await execute();
      hooks.onMemberCheckAfter?.(count);

      return value;
    }

    if (isRecordQuery(query)) {
      recordReads += 1;
      const count = recordReads;
      await hooks.onRecordBefore?.(count, query);
      const value = await execute();
      hooks.onRecordAfter?.(count, query);

      return value;
    }

    return execute();
  };

  const wrapStatement = (query: string, stmt: D1PreparedStatement): D1PreparedStatement => ({
    bind: (...values: D1Value[]) => wrapStatement(query, stmt.bind(...values)),
    run: (): Promise<D1Result> => stmt.run(),
    first: <T extends object>() => runHooked(query, () => stmt.first<T>()),
    all: <T extends object>() => runHooked(query, () => stmt.all<T>()),
  });

  const db: D1Database = {
    prepare: query => wrapStatement(query, base.prepare(query)),
  };

  return {
    db,
    memberChecks: () => memberChecks,
    recordReads: () => recordReads,
    totalReads: () => totalReads,
  };
}

export function fakeDbReturning(rows: readonly object[]): D1Database {
  const statement: D1PreparedStatement = {
    bind: () => statement,
    run: async () => ({ success: true, meta: { changes: 0, last_row_id: 0 } }),
    first: async () => null,
    // SAFETY: synthetic D1 adapter returns test-supplied malformed rows for boundary validation.
    all: async <T extends object>() => ({ results: [...rows] as T[] }),
  };

  return { prepare: () => statement };
}

export async function checkMemberCatalog(stack: ReturnType<typeof quietStack>, row: Parameters<typeof toolbox>[2], expected: ReturnType<typeof withSkillPointer>) {
  const parts = (officer: boolean) => ({ holds: rolesOf(officer ? "officer" : "member"), dm: false, intake: NO_INTAKE, ledger: new PrivacyLedger(), question: "x" });

  for (const [audience, officer] of [["member", false], ["officer", true]] as const) {
    const offline = agentToolDefinitions(audience).find(entry => entry.function.name === expected.function.name);
    const runtime = (await runEffect(stack.env, toolbox(stack.env, withDiscordGlobalLimit(stack.transport, createDiscordGlobalLimit()), row, parts(officer)))).find(entry => entry.definition.function.name === expected.function.name)?.definition;

    assert.equal(JSON.stringify(offline), JSON.stringify(expected), `${audience} offline`);
    assert.equal(JSON.stringify(runtime), JSON.stringify(expected), `${audience} runtime`);
  }
}
