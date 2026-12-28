import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { logBotEvent, logName } from "./bot-log.ts";
import { classSpecs, specRole } from "@tiger/core/character-classes";
import type { MemberRoleConfig } from "./member-roles.ts";
import type { BotLogStore } from "./stores/bot-log-store.ts";
import type { D1Failed } from "./stores/d1.ts";
import { mapRoleError, RoleStore } from "./stores/role-store.ts";

const decodeChoices = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ role_id: Schema.String, mode: Schema.Literals(["give", "remove"]) })));

export function applyMemberRoleOverrides(wanted: Set<string>, stored: string, managed: readonly string[]): void {
  for (const choice of decodeChoices(JSON.parse(stored))) {
    if (!managed.includes(choice.role_id)) continue;

    if (choice.mode === "give") wanted.add(choice.role_id);
    else wanted.delete(choice.role_id);
  }
}

export const migrateMemberRoleOverrides = (
  config: Pick<MemberRoleConfig, "classes" | "raids">,
  now: string,
): Effect.Effect<void, D1Failed, RoleStore | BotLogStore> =>
  Effect.gen(function* () {
    const roleStore = yield* RoleStore;
    const pending = yield* roleStore.listPendingRoleOverrides().pipe(Effect.mapError(mapRoleError));
    const managed = [...Object.values(config.classes), ...Object.values(config.raids)];

    for (const main of pending) {
      const stored = decodeChoices(JSON.parse(main.overrides));
      const wanted = new Set([config.classes[main.class.trim().toLowerCase()], config.raids[main.role]].flatMap(id => id === undefined ? [] : [id]));
      applyMemberRoleOverrides(wanted, main.overrides, managed);
      const classes = Object.entries(config.classes).flatMap(([code, id]) => wanted.has(id) ? [code] : []);
      const roles = Object.entries(config.raids).flatMap(([code, id]) => wanted.has(id) ? [code] : []);
      const className = classes.length === 1 ? classes[0] : undefined;
      const role = roles.length === 1 ? roles[0] : undefined;
      const specs = className === undefined ? [] : classSpecs(className);
      const supports = (spec: string) => specRole(className ?? "", spec) === role || className === "druid" && spec === "feral" && (role === "tank" || role === "melee");

      if (className === undefined || role === undefined || !specs.some(supports) || stored.some(choice => !managed.includes(choice.role_id))) {
        yield* logBotEvent(`role-transition:${main.member_id}:${now.slice(0, 10)}`, `Saved roles kept for ${yield* logName(main.member_id)}. Set the main character class and combat role to resolve them.`, now);
        continue;
      }

      const spec = main.class.trim().toLowerCase() === className && specs.includes(main.spec.toLowerCase()) && supports(main.spec.toLowerCase()) ? main.spec : "";

      yield* roleStore.applyMigratedRoleOverride({
        memberId: main.member_id,
        characterId: main.id,
        nextClass: className,
        nextSpec: spec,
        nextRole: role,
        prevClass: main.class,
        prevSpec: main.spec,
        prevRole: main.role,
        overrides: main.overrides,
      }).pipe(Effect.mapError(mapRoleError));
    }
  });
