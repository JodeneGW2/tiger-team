import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { PARTY_BUFF_RULES, RAID_BUFF_RULES } from "@tiger/core/raid-buffs";
import { readiness, type PlanningBoard } from "@tiger/core/raid-readiness";
import { strictFields } from "@tiger/core/schema";
import { reportPlan, reportSections, type ReportSections } from "@tiger/ui/roster-cards";
import { orderParameters } from "./capabilities/effect-parameters.ts";

export const reportInstructions = `Compose sections in the order most useful for this particular question. Use [] for a short plain answer.
Each section has type and props. Give each a short title. Mix or repeat types where useful. Do not repeat the reply.
Metrics selects up to four counts. Groups compares the listed groups in order ([] means all). Players shows named players by their listed ids in your chosen order.
Buffs shows missing or provided buffs for one group (0 means raid). Checklist gives practical steps. Options compares two to four possible plans with a label and tradeoff each. Note explains a trade-off.
For example, compare two groups with {"type":"Groups","props":{"title":"Healer coverage","groups":[2,5]}} then show missing buffs for the weaker group.
Use only real ids and group numbers. Never supply HTML, links or controls. All sections are read-only.`;

const schema = orderParameters(Schema.toJsonSchemaDocument(Schema.toType(reportPlan), strictFields).schema);

const decodeReportPlan = Schema.decodeUnknownOption(reportPlan, strictFields);

const decodeReportSections = Schema.decodeUnknownSync(reportSections, strictFields);

export const sectionsFormat = { type: "array", items: schema.items, maxItems: 6 };

const labels = { open: "Open", filled: "Seated", tanks: "Tanks", healers: "Healers", damage: "DPS", reserves: "Reserves", away: "Away", withdrawn: "Withdrawn" };

export function composeReport(input: Schema.Json, board: PlanningBoard): ReportSections {
  const parsed = decodeReportPlan(input);

  if (Option.isNone(parsed) || !parsed.value.length) return [];
  const data = readiness(board);
  const counts = { ...data, open: data.size - data.filled, away: data.away.length, withdrawn: data.withdrawn.length };
  const sections: ReportSections[number][] = [];

  for (const section of parsed.value) {
    const rows: ReportSections[number]["rows"][number][] = [];

    Match.value(section).pipe(
      Match.discriminatorsExhaustive("type")({
        Metrics: current => {
          for (const key of new Set(current.props.metrics)) rows.push({ label: labels[key], value: String(counts[key]) });
        },
        Groups: current => {
          const groups = current.props.groups.length ? current.props.groups : data.groups.map(group => group.group);

          for (const number of new Set(groups)) {
            const group = data.groups.find(item => item.group === number);

            if (group) rows.push({ label: `Group ${number} · ${group.count}/${group.capacity}`, value: `Healers ${group.healers} · Buffs ${group.provided.length}` });
          }
        },
        Players: current => {
          for (const id of new Set(current.props.ids)) {
            const player = board.players.find(item => item.id === id && !item.blocked);

            if (!player) continue;
            const seat = board.seats.find(item => item.id === id);

            const placeOf = () => {
              if (!seat) return "Unassigned";

              if (seat.group === null) return "Reserve";

              return seat.group ? `Group ${seat.group}` : "Main roster";
            };

            const place = placeOf();
            rows.push({ label: player.name, value: [seat?.role ?? player.class, place].join(" · ") });
          }
        },
        Buffs: current => {
          const { group, show } = current.props;
          const have = group ? data.groups.find(item => item.group === group)?.provided : data.provided;

          if (!have) return;
          const rules = group ? PARTY_BUFF_RULES : RAID_BUFF_RULES;

          for (const rule of rules) {
            if (have.includes(rule.name) === (show === "provided")) rows.push({ label: rule.name, value: rule.requirement.className });
          }

          if (!rows.length) rows.push({ label: show === "missing" ? "All buffs covered" : "No buffs covered", value: "" });
        },
        Checklist: current => {
          for (const label of current.props.items) rows.push({ label, value: "" });
        },
        Options: current => {
          for (const choice of current.props.choices) rows.push({ label: choice.label, value: choice.tradeoff });
        },
        Note: current => {
          rows.push({ label: current.props.text, value: "" });
        },
      }),
    );

    if (rows.length) sections.push({ type: section.type, title: section.props.title, rows });
  }

  return decodeReportSections(sections);
}
