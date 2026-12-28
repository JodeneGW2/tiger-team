import assert from "node:assert/strict";
import { test } from "node:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { cardSchema } from "../src/card-schema.ts";
import { cardAnswer, dataReport, reportCanvas } from "../src/data-report.ts";
import { discordCards } from "../src/discord-cards.ts";
import { cardProps, rosterCards } from "../src/roster-cards.ts";

const STRICT = { onExcessProperty: "error" } as const;

const decodeDataReport = Schema.decodeUnknownOption(dataReport);

const decodeCardAnswer = Schema.decodeUnknownOption(cardAnswer);

const decodeReportCanvas = Schema.decodeUnknownOption(reportCanvas, STRICT);

const sampleReport = {
  title: "  Raid Summary  ",
  subtitle: "Week 1",
  kind: "DataTable" as const,
  source: "custom" as const,
  columns: [
    { label: "Name", format: "text" as const },
    { label: "Value", format: "number" as const },
  ],
  rows: [{ cells: ["Item", 42] }],
  stats: [],
};

test("cardSchema enforces component lookup, prototype safety, and strictness", () => {
  const catalog = cardSchema.createCatalog({
    components: {
      Strict: { props: Schema.Struct({ label: Schema.String }), strict: true },
      Loose: { props: Schema.Struct({ label: Schema.String }), strict: false },
    },
  });

  assert.equal(catalog.validate({ type: "Strict", props: { label: "ok" } }).success, true);
  assert.equal(catalog.validate({ type: "Strict", props: { label: "ok", extra: 1 } }).success, false);
  assert.equal(catalog.validate({ type: "Loose", props: { label: "ok", extra: 1 } }).success, true);
  assert.equal(catalog.validate({ type: "Missing", props: {} }).success, false);
  assert.equal(catalog.validate({ type: "toString", props: {} }).success, false);
});

test("discordCards trims input and rejects extra keys, mentions, fences, and newlines", () => {
  assert.equal(discordCards.validate({ type: "Section", props: { title: "  Note  ", text: "  Body  " } }).success, true);
  assert.equal(discordCards.validate({ type: "Section", props: { title: "Note", text: "Body", extra: true } }).success, false);
  assert.equal(discordCards.validate({ type: "Section", props: { title: "Line1\nLine2", text: "Body" } }).success, false);
  assert.equal(discordCards.validate({ type: "Section", props: { title: "Note", text: "ping @everyone" } }).success, false);
  assert.equal(discordCards.validate({ type: "Section", props: { title: "Note", text: "```ts```" } }).success, false);
});

test("rosterCards keeps strict and loose component policies and cardProps error text", () => {
  assert.equal(rosterCards.validate({ type: "Note", props: { title: "Tip", text: "Bring flasks" } }).success, true);
  assert.equal(rosterCards.validate({ type: "Note", props: { title: "Tip", text: "Bring flasks", extra: 1 } }).success, false);
  assert.equal(
    rosterCards.validate({
      type: "AddonSync",
      props: { title: "Sync", confirmedAt: "now", receivedAt: null, state: "pending", extra: 1 },
    }).success,
    true,
  );
  assert.throws(
    () => cardProps("Note", { title: "   ", text: "Body" }),
    { message: "Could not read this roster." },
  );
});

test("dataReport, cardAnswer, and reportCanvas keep validation parity", () => {
  const decoded = decodeDataReport({ ...sampleReport, ignored: true });

  assert.equal(Option.isSome(decoded), true);

  if (Option.isSome(decoded)) assert.equal(decoded.value.title, "Raid Summary");

  assert.equal(Option.isNone(decodeDataReport({ ...sampleReport, rows: [{ cells: ["OnlyOne"] }] })), true);
  assert.equal(Option.isNone(decodeDataReport({ ...sampleReport, rows: [{ cells: ["Bad", Number.NaN] }] })), true);
  assert.equal(Option.isNone(decodeDataReport({ ...sampleReport, rows: [{ cells: ["Bad", Number.POSITIVE_INFINITY] }] })), true);
  assert.equal(Option.isSome(decodeDataReport({ ...sampleReport, extra: 1 })), true);

  assert.equal(Option.getOrNull(decodeCardAnswer("  Ready  ")), "Ready");
  assert.equal(Option.isNone(decodeCardAnswer("hello @here")), true);
  assert.equal(Option.isNone(decodeCardAnswer("   ")), true);

  assert.equal(
    Option.isSome(decodeReportCanvas({
      kind: "Canvas",
      title: "Overview",
      answer: "Done",
      sections: [
        { type: "Report", report: sampleReport },
        { type: "Checklist", props: { title: "Steps", items: ["Check"] } },
      ],
    })),
    true,
  );
  assert.equal(
    Option.isNone(decodeReportCanvas({
      kind: "Canvas",
      title: "Overview",
      answer: "Done",
      extra: 1,
      sections: [
        { type: "Report", report: sampleReport },
        { type: "Checklist", props: { title: "Steps", items: ["Check"] } },
      ],
    })),
    true,
  );
  assert.equal(
    Option.isNone(decodeReportCanvas({
      kind: "Canvas",
      title: "Overview",
      answer: "Done",
      sections: [
        { type: "Report", report: sampleReport },
        { type: "Checklist", props: { title: "Steps", items: ["One"] } },
        { type: "Checklist", props: { title: "More", items: ["Two"] } },
      ],
    })),
    true,
  );
});
