import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Command, Renderer } from "effect/ui";
import { Html } from "effect/ui/html";
import { eventAction as action, type Tags } from "./events-model.ts";
import type { Board } from "./roster-model.ts";
import { PARTY_BUFF_RULES, RAID_BUFF_RULES } from "@tiger/core/contracts";

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function buffHint(rule: (typeof PARTY_BUFF_RULES)[number], ready: boolean, hasWarlock: boolean) {
  const requirement = rule.requirement;

  if (requirement.kind === "pet")
    return hasWarlock
      ? "Blood Pact needs an Imp. Check which pet your Warlock has out."
      : "Blood Pact is missing. Add a Warlock with an Imp.";

  const spec = requirement.kind === "spec" ? capitalize(requirement.specSubstring.replace("marksman", "marksmanship")) + " " : "";
  const provider = spec + capitalize(requirement.className);

  return ready ? `A ${provider} can provide ${rule.name}.` : `${rule.name} is missing. Add a ${provider}.`;
}

const panelRef = Html.ref("buff-panel", "section");

const hintRef = Html.ref("buff-hint", "div");

const iconRef = Html.ref("buff-icon", "button");

export const measureHint = Command.make(
  "MeasureBuffHint",
  { args: { scope: Schema.String, index: Schema.Number } },
  ({ scope, index }) => Effect.gen(function* () {
    const refs = yield* Renderer.Refs;
    const panel = yield* refs.lookup(panelRef.at(scope));
    const detail = yield* refs.lookup(hintRef.at(scope));
    const icon = yield* refs.lookup(iconRef.at(scope + "-" + index));

    if (Option.isNone(panel) || Option.isNone(detail) || Option.isNone(icon)) return action.Done();
    const bounds = panel.value.getBoundingClientRect();
    const position = icon.value.getBoundingClientRect();
    const left = Math.max(0, Math.min(position.left - bounds.left, bounds.width - detail.value.offsetWidth));
    const height = detail.value.offsetHeight;
    const bottom = position.top < height + 6 ? bounds.bottom - position.bottom - height - 6 : bounds.bottom - position.top + 6;

    return action.PositionHint({ scope, left, bottom });
  }),
);

export function buffStrip(h: Tags, board: Board, scope: string, provided: readonly string[], group?: number, hasWarlock = false) {
  const rules = group ? PARTY_BUFF_RULES : RAID_BUFF_RULES;
  const hint = board.hint?.scope === scope ? board.hint : null;
  const hide = action.Hint({ scope, hint: "", index: -1 });

  const escape = scope.startsWith("report-") && !board.narrow ? action.Board({ name: "close-assistant" }) : hide;

  return h.section
    .ref(panelRef.at(scope))
    .class("buff-panel")
    .attrs({ "aria-label": (group ? "Group " + group : "Raid") + " buffs", "data-buffs": scope })
    .children(
      h.strong(`${group ? "Buffs" : "Raid buffs"} ${provided.length}/${rules.length}`),
      h.div
        .class("buff-strip")
        .on("pointerleave", hide)
        .on("keydown", ({ key }) => (key === "Escape" ? escape : undefined))
        .children(
          rules.map((rule, index) => {
            const ready = provided.includes(rule.name);
            const uncertain = rule.requirement.kind === "pet" && hasWarlock;
            const label = buffHint(rule, ready, hasWarlock);
            const show = action.Hint({ scope, hint: label, index });

            return h.button
              .ref(iconRef.at(scope + "-" + index))
              .attrs({ type: "button", "aria-label": label, "data-state": ready ? "ready" : uncertain ? "check" : "missing" })
              .on("focus", show)
              .on("blur", hide)
              .on("click", show)
              .on("pointerenter", show)
              .children(h.img.attrs({ src: `/images/buffs/${rule.icon}.jpg`, alt: "", draggable: "false" }));
          }),
        ),
      h.div
        .ref(hintRef.at(scope))
        .class("buff-hint")
        .style({ left: hint && hint.left + "px", bottom: hint && hint.bottom + "px" })
        .children(hint?.hint ?? ""),
    );
}
