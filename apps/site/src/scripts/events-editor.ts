import { Temporal } from "@js-temporal/polyfill";
import {
  DUNGEON_DURATIONS,
  DUNGEON_DURATION_MINUTES,
  DUNGEON_REMINDER_MINUTES,
  RAID_ROLE_DEFAULTS,
  RAID_DURATION_MINUTES,
} from "@tiger/core/contracts";
import { Html } from "effect/ui/html";
import {
  eventEditorStart,
  calendarDates,
  eventTimeParts,
  eventTimeValue,
  eventGuildTime,
  eventChannelName,
  eventMonthLabel,
  type GuildEvent,
} from "../lib/events.ts";
import {
  ref,
  weekdays,
  click,
  control,
  status,
  hidden,
  eventAction,
  type Tags,
  type Model,
  type Fields,
} from "./events-model.ts";
import { Button } from "effect/ui/kit";

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function roles({ tank, healer, dps }: { tank: number; healer: number; dps: number }) {
  return { raidTank: String(tank), raidHealer: String(healer), raidDps: String(dps) };
}

export function newFields(event: GuildEvent | null, kind: string): Fields {
  const start = eventEditorStart(event, zone, Temporal.Now.instant().toString());
  const parts = eventTimeParts(start.localTime.slice(11));
  const saved = (id: string) => event?.options.find((option) => option.id === id)?.capacity ?? 0;
  const minutes = event ? (Date.parse(event.endsAt) - Date.parse(event.startsAt)) / 60000 : DUNGEON_DURATION_MINUTES;

  return {
    kind: event?.kind ?? kind,
    title: event?.title ?? "",
    description: event?.description ?? "",
    startDate: start.localTime.slice(0, 10),
    startHour: parts.hour,
    startMinute: parts.minute,
    startPeriod: parts.period,
    durationMinutes: String(minutes),
    savedDuration: DUNGEON_DURATIONS.some((choice) => choice.minutes === minutes) ? "" : String(minutes),
    capacity: event?.kind === "battleground" && event.capacity !== null ? String(event.capacity) : "",
    raidSize: String(event?.kind === "raid" && !event.unofficial ? (event.capacity ?? 20) : 20),
    raidSizeNumber: String(event?.unofficial ? (event.capacity ?? 10) : 10),
    ...roles(
      event?.kind === "raid" ? { tank: saved("tank"), healer: saved("healer"), dps: saved("dps") } : RAID_ROLE_DEFAULTS[20],
    ),
    optional: event?.optional ?? false,
    reminder: event?.reminderMinutes.includes(DUNGEON_REMINDER_MINUTES) ?? true,
    repeatWeekly: false,
    repeatUntil: "",
  };
}

export function changeField(fields: Fields, name: string, value: string): Fields {
  const next = { ...fields, [name]: value };

  if (name === "kind")
    return { ...next, durationMinutes: String(value === "raid" ? RAID_DURATION_MINUTES : DUNGEON_DURATION_MINUTES) };
  const size = Number(value);

  if (name === "raidSize" && (size === 10 || size === 20 || size === 40)) return { ...next, ...roles(RAID_ROLE_DEFAULTS[size]) };

  return next;
}

function guildTime(f: Fields, timeZone: string) {
  const time = eventTimeValue(f.startHour, f.startMinute, f.startPeriod);

  try {
    return time === null || !f.startDate
      ? "Enter a date and time to see guild Central Time."
      : `Guild time · ${eventGuildTime(`${f.startDate}T${time}`, timeZone)}.`;
  } catch {
    return "This local time is missing or repeated because of a clock change. Choose another time.";
  }
}

type TextField = { [K in keyof Fields]: Fields[K] extends string ? K : never }[keyof Fields];

function input(h: Tags, f: Fields, name: TextField) {
  return h.input
    .ref(Html.ref(name, "input"))
    .attr("name", name)
    .value(f[name])
    .on("input", ({ value }) => eventAction.Field({ name, value }));
}

function select(h: Tags, f: Fields, name: TextField) {
  return h.select
    .ref(Html.ref(name, "select"))
    .attr("name", name)
    .value(f[name])
    .on("change", ({ value }) => eventAction.Field({ name, value }));
}

function check(h: Tags, f: Fields, name: "optional" | "reminder" | "repeatWeekly") {
  return h.input
    .ref(Html.ref(name, "input"))
    .attrs({ type: "checkbox", name })
    .checked(f[name])
    .on("change", ({ checked }) => eventAction.Check({ name, checked }));
}

function keyStep(key: string): number {
  if (key === "ArrowLeft") return -1;

  if (key === "ArrowRight") return 1;

  if (key === "ArrowUp") return -7;

  return key === "ArrowDown" ? 7 : 0;
}

function dateGrid(h: Tags, { month, selected, focus }: { month: string; selected: string; focus: string }, working: boolean) {
  const dates = calendarDates(month);
  const tabDate = dates.some((day) => day.date === focus) ? focus : `${month}-01`;
  const today = Temporal.Now.plainDateISO(zone).toString();

  return h.div
    .class("events-date-grid")
    .attrs({ "data-date-grid": "", role: "group", "aria-label": "Choose start date" })
    .children(
      weekdays.map((day) => h.span(day)),
      dates.map(({ date, inMonth }) =>
        Button(h, { props: { disabled: working }, onPress: eventAction.PickDate({ date }) })
          .key(date)
          .ref(ref("date-" + date))
          .attrs({
            "aria-label": Temporal.PlainDate.from(date).toLocaleString(undefined, { dateStyle: "full" }),
            "aria-pressed": date === selected ? "true" : "false",
            tabindex: date === tabDate ? "0" : "-1",
            "data-date": date,
            "data-outside": String(!inMonth),
            "data-today": String(date === today),
          })
          .on(
            "keydown",
            ({ key }) => {
              const days = keyStep(key);

              return days === 0 ? undefined : eventAction.MoveDate({ date, days });
            },
            { preventDefault: true },
          )
          .children(String(Number(date.slice(-2)))),
      ),
    );
}

function clock(h: Tags, f: Fields, m: Model) {
  const timeZone = m.editing?.timeZone ?? zone;

  const period = (value: string) =>
    h.label(
      h.input
        .ref(Html.ref("startPeriod" + value, "input"))
        .attrs({ type: "radio", name: "startPeriod", "data-start-period": "", value, "aria-label": value, required: "" })
        .checked(f.startPeriod === value)
        .on("change", eventAction.Field({ name: "startPeriod", value })),
      h.span(value),
    );

  const time = (name: "startHour" | "startMinute") =>
    input(h, f, name)
      .attrs({ type: "number", step: "1", inputmode: "numeric", required: "" })
      .on("focus", eventAction.SelectTime({ name }))
      .on("click", eventAction.SelectTime({ name }));

  const month = (step: 1 | -1) =>
    h.button
      .disabled(m.working)
      .attrs({
        type: "button",
        "aria-label": (step === 1 ? "Next" : "Previous") + " month for start date",
      })
      .on("click", eventAction.DateMonth({ step }))
      .children(step === 1 ? "Next" : "Previous");

  return [
    h.div.class("events-fields events-start-fields").children(
      h.div.class("events-date-field").children(
        h.span.id("start-date-label").children("Date"),
        input(h, f, "startDate").attrs({ type: "hidden", "data-start-date": "" }),
        control(h, "date-toggle", m.working)
          .class("events-date-trigger")
          .attrs({
            "aria-labelledby": "start-date-label start-date-value",
            "aria-controls": "start-date-calendar",
            "aria-expanded": m.picker ? "true" : "false",
          })
          .children(
            h.span
              .id("start-date-value")
              .children(
                f.startDate
                  ? Temporal.PlainDate.from(f.startDate).toLocaleString(undefined, { dateStyle: "medium" })
                  : "Choose a date",
              ),
            h.span.class("events-chevron").attr("aria-hidden", "true"),
          ),
      ),
      h.fieldset
        .class("events-clock")
        .attr("aria-describedby", "event-editor-zone")
        .children(
          h.legend("Time"),
          h.div
            .class("events-clock-fields")
            .children(
              time("startHour").attrs({ "data-start-time": "", min: "1", max: "12", "aria-label": "Start hour" }),
              h.span.class("events-clock-separator").attr("aria-hidden", "true").children(":"),
              time("startMinute")
                .attrs({ "data-start-minute": "", min: "0", max: "59", "aria-label": "Start minute" })
                .on("blur", click("pad-minute")),
              h.div.class("events-clock-period").children(period("AM"), period("PM")),
            ),
        ),
    ),
    h.div
      .id("start-date-calendar")
      .class("events-date-picker")
      .attrs({ "data-date-picker": "", hidden: hidden(!m.picker) })
      .children(
        h.div
          .class("events-month")
          .children(month(-1), h.h3.attr("data-date-month-label", "").children(eventMonthLabel(m.dateMonth)), month(1)),
        h.div
          .children(m.picker && dateGrid(h, { month: m.dateMonth, selected: f.startDate, focus: m.dateFocus }, m.working)),
      ),
    h.div.class("events-time-help").children(
      h.p
        .class("events-help")
        .id("event-editor-zone")
        .children(timeZone === zone ? "Use your local time." : `Use the saved time zone (${timeZone}).`),
      h.p
        .class("events-help")
        .attrs({ "data-guild-time": "", role: "status", "aria-live": "polite" })
        .children(guildTime(f, timeZone)),
    ),
  ];
}

function raidFields(h: Tags, m: Model, f: Fields) {
  const memberGroup = m.editing?.unofficial === true;
  const size = Number(memberGroup ? f.raidSizeNumber : f.raidSize);
  const total = Number(f.raidTank) + Number(f.raidHealer) + Number(f.raidDps);
  const raid = f.kind === "raid";

  const role = (label: string, name: TextField) =>
    h.label(
      label,
      input(h, f, name)
        .disabled(memberGroup)
        .attrs({ type: "number", min: "1", max: "40", step: "1", inputmode: "numeric", required: "" }),
    );

  return h.fieldset
    .class("events-raid")
    .attrs({ "data-raid-fields": "", hidden: hidden(!raid) })
    .disabled(!raid)
    .children(
      h.legend("Raid group"),
      h.label.attrs({ "data-official-size-field": "", hidden: hidden(memberGroup) }).children(
        "Raid size",
        select(h, f, "raidSize")
          .attr("data-raid-size", "")
          .disabled(memberGroup)
          .children(Object.keys(RAID_ROLE_DEFAULTS).map((value) => h.option.attr("value", value).children(value + " players"))),
      ),
      h.label
        .attrs({ "data-member-size-field": "", hidden: hidden(!memberGroup) })
        .children(
          "Group size (10 to 40 players)",
          input(h, f, "raidSizeNumber")
            .disabled(!memberGroup)
            .attrs({ "data-raid-size-number": "", type: "number", min: "10", max: "40", step: "1", inputmode: "numeric" }),
        ),
      !memberGroup &&
        h.div
          .class("events-raid-roles")
          .children(role("Tanks", "raidTank"), role("Healers", "raidHealer"), role("DPS", "raidDps")),
      h.p
        .class("events-help")
        .attrs({ "data-raid-total": "", role: "status", "aria-live": "polite", hidden: hidden(memberGroup) })
        .children(
          total === size
            ? `${total} of ${size} places are assigned.`
            : `The places must add up to ${size}. Now they add up to ${Number.isFinite(total) ? total : "an unknown number"}.`,
        ),
      h.label
        .class("events-checkbox")
        .attrs({ "data-optional-field": "", hidden: hidden(memberGroup) })
        .children(check(h, f, "optional").attr("data-optional", ""), "Optional run"),
      h.label
        .class("events-checkbox")
        .attrs({ "data-repeat-field": "", hidden: hidden(!!m.editing) })
        .children(check(h, f, "repeatWeekly").attr("data-repeat-weekly", ""), "Repeat weekly"),
      h.label
        .attrs({ "data-repeat-until": "", hidden: hidden(!!m.editing || !f.repeatWeekly) })
        .children(
          h.span("Last date ", h.span.class("events-optional").children("(optional)")),
          input(h, f, "repeatUntil").attr("type", "date"),
        ),
    );
}

function formLabel(kind: Fields["kind"]): string {
  if (kind === "dungeon") return "Dungeon";

  if (kind === "battleground") return "Battleground";

  return kind === "raid" ? "Raid" : "Event";
}

function postSummary(f: Fields, memberGroup: boolean): string {
  if (memberGroup) return `Posts in #optional-raids as a member raid group. ${Number(f.raidSizeNumber)} players.`;

  if (f.kind === "raid" && f.optional) return "Optional raids post in #optional-raids.";

  if (f.kind === "dungeon") return "1 tank, 1 healer and 3 DPS.";

  if (f.kind === "battleground") return "All roles share one waiting list.";

  return f.kind === "raid" ? "Confirm the roster in Discord before it posts in #official-raids." : "The channel and signup options stay the same.";
}

export function editorView(h: Tags, m: Model, f: Fields) {
  const { editing, session, working } = m;
  const legacy = f.kind === "general";
  const raid = f.kind === "raid";
  const memberGroup = editing?.unofficial === true;
  const label = formLabel(f.kind);

  const summary = postSummary(f, memberGroup);

  const saveLabel = () => {
    if (editing) return "Save changes";

    if (!raid) return `Post run in ${eventChannelName(f.kind)}`;

    return session?.canManageRosters ? "Save and open roster" : "Save raid";
  };

  const save = saveLabel();

  return h.dialog
    .key("editor")
    .class("events-dialog events-editor")
    .attrs({ "data-editor": "", "aria-labelledby": "editor-title" })
    .modal(true)
    .on("cancel", click(m.picker ? "date-toggle" : "close-editor"))
    .on("close", click("close-editor"))
    .on("keydown", ({ key }) => (key === "Escape" && m.picker ? click("date-toggle") : undefined), { preventDefault: true })
    .children(
      h.div
        .class("events-dialog-head")
        .children(
          h.h2.id("editor-title").children(!editing ? "Organize a run" : legacy ? "Edit event" : "Edit run"),
          control(h, "close-editor", working).attr("aria-label", "Close form").children("Close"),
        ),
      h.form
        .attr("data-event-form", "")
        .on("submit", click("save"))
        .children(
          h.div.class("events-form-fields").children(
            h.div.class("events-form-column").children(
              h.label.attr("data-kind-field", "").children(
                "Event type",
                select(h, f, "kind")
                  .disabled(!!editing)
                  .children(
                    h.option.attr("value", "dungeon").children("Dungeon"),
                    h.option.attr("value", "battleground").children("Battleground"),
                    h.option
                      .disabled(!session?.canManage)
                      .attrs({ value: "raid", "data-raid-kind": "", hidden: hidden(!session?.canManage) })
                      .children(memberGroup ? "Member raid group" : "Raid"),
                    h.option.attrs({ value: "general", hidden: "" }).children("Guild event"),
                  ),
              ),
              h.p.class("events-help").attr("data-run-summary", "").children(summary),
              h.label(
                h.span.attr("data-name-label", "").children(legacy ? "Event name" : memberGroup ? "Raid group" : label),
                input(h, f, "title").attrs({
                  "data-name-input": "",
                  required: "",
                  maxlength: "120",
                  autocomplete: "off",
                  placeholder: label + " name",
                }),
              ),
              clock(h, f, m),
              h.label(
                "Duration",
                select(h, f, "durationMinutes").children(
                  DUNGEON_DURATIONS.map((choice) => h.option.attr("value", String(choice.minutes)).children(choice.label)),
                  f.savedDuration &&
                    h.option
                      .attrs({ "data-saved-duration": "", value: f.savedDuration })
                      .children(f.savedDuration + " minutes (saved)"),
                ),
              ),
            ),
            h.div.class("events-form-column").children(
              h.label.attrs({ "data-capacity-field": "", hidden: hidden(f.kind !== "battleground") }).children(
                h.span("Player places ", h.span.class("events-optional").children("(optional)")),
                input(h, f, "capacity")
                  .disabled(f.kind !== "battleground")
                  .attrs({ "data-capacity": "", type: "number", min: "1", max: "40", step: "1", placeholder: "No limit" }),
              ),
              raidFields(h, m, f),
              h.label(
                h.span("Notes ", h.span.class("events-optional").children("(optional)")),
                h.textarea
                  .ref(Html.ref("description", "textarea"))
                  .attrs({
                    name: "description",
                    maxlength: "2000",
                    rows: "2",
                    placeholder: "What should the group bring or know?",
                  })
                  .value(f.description)
                  .on("input", ({ value }) => eventAction.Field({ name: "description", value })),
              ),
              h.label
                .class("events-checkbox")
                .attrs({ "data-reminder-field": "", hidden: hidden(legacy) })
                .children(check(h, f, "reminder"), `Remind the group ${DUNGEON_REMINDER_MINUTES} minutes before the start`),
            ),
          ),
          h.footer
            .class("events-form-footer")
            .children(
              status(h, m, "editorNotice"),
              h.div
                .class("events-actions")
                .children(
                  h.button
                    .class("events-quiet")
                    .disabled(working)
                    .attrs({ type: "button", "data-discard": "" })
                    .on("click", click("close-editor"))
                    .children("Discard"),
                  h.button.class("events-primary").disabled(working).attrs({ type: "submit", "data-save": "" }).children(save),
                ),
            ),
        ),
    );
}
