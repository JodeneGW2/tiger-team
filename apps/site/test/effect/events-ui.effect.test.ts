import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HtmlServer } from "effect/ui/html";
import { newFields } from "../../src/scripts/events-editor.ts";
import { initialModel, type Model } from "../../src/scripts/events-model.ts";
import { eventsComponent } from "../../src/scripts/events-ui.ts";
import { guildEventSchema } from "../../src/lib/events.ts";

const markup = await readFile(new URL("../../src/components/EventsApp.astro", import.meta.url), "utf8");

const initial = initialModel(false, "2030-06");

const session = { memberId: "1", displayName: "Test member", csrfToken: "fixture", canManage: true, canManageRosters: true };

const event = Schema.decodeUnknownSync(guildEventSchema)({
  id: "10",
  creatorId: "1",
  title: "Practice",
  description: "Fixture",
  kind: "raid",
  unofficial: true,
  startsAt: "2030-06-10T10:00:00Z",
  endsAt: "2030-06-10T11:21:00Z",
  timeZone: "UTC",
  channelId: "3",
  version: 1,
  status: "published",
  capacity: 20,
  options: [{ id: "tank", label: "Tank", capacity: null }],
  repeat: null,
  reminderMinutes: [],
});

function render(changes: Partial<Model>) {
  return Effect.gen(function* () {
    const component = eventsComponent({ ...initial, session, ...changes });
    const result = yield* HtmlServer.renderToHtml(component, {}, { static: true });

    assert.deepEqual(result.failures, []);

    return result.html;
  });
}

it.effect("the app renders its required controls and each field that the save request reads", () =>
  Effect.gen(function* () {
    const page = markup + (yield* render({ editor: newFields(null, "dungeon"), working: true }));

    for (const control of ["data-events-app", "data-events-root", "data-events-bootstrap", "data-create", "data-google-calendar"]) {
      assert.ok(page.includes(control), control);
    }

    for (const field of ["title", "description", "startDate", "startHour", "startMinute", "startPeriod", "durationMinutes", "capacity", "repeatUntil"]) {
      assert.ok(page.includes(`name="${field}"`), field);
    }

    assert.match(page, /<button(?=[^>]*data-create)[^>]*disabled/u);
  }),
);

it.effect("member raids keep saved duration and group capacity without role limits", () =>
  Effect.gen(function* () {
    const editor = newFields(event, "raid");
    const form = yield* render({ editing: event, editor });

    assert.equal(editor.raidSizeNumber, "20");
    assert.match(form, /81 minutes \(saved\)/u);
    assert.doesNotMatch(form, /name="raidTank"/u);
    const details = yield* render({ selected: event, detailTime: "2030-06-01T00:00:00Z" });

    assert.match(details, /Tank · 0<\/h4>/u);
    assert.match(details, /data-event-google-calendar/u);
  }),
);
