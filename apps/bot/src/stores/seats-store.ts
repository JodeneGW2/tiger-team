import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { DEFAULT_SEAT_CLASSES, SEAT_ROLES, type ClassSlug, type SeatClasses, type SeatPreferences, type SeatRole } from "@tiger/core/seat-board";
import type { D1Database } from "@tiger/core/d1-types";
import { tryD1, type D1Failed } from "./d1.ts";
import { normalizeClassList } from "./seat-class-text.ts";

export const SEAT_CLASSES_KEY = "seat_classes";

export interface SeatClassesSource {
  readonly source: "settings" | "prod_var";
  readonly role: SeatRole | null;
}

export interface ResolvedSeatClasses {
  readonly classes: SeatClasses;
  readonly invalid: readonly SeatClassesSource[];
}

export interface SaveSeatClassesInput {
  readonly role: SeatRole;
  readonly classes: readonly ClassSlug[];
  readonly actorId: string;
  readonly now: string;
}

const mapSchema = Schema.Record(
  Schema.String,
  Schema.NullOr(Schema.Array(Schema.String)).pipe(Schema.catchDecoding(() => Effect.succeedSome(null))),
);

const decodeMap = Schema.decodeUnknownOption(mapSchema);

type ClassMap = typeof mapSchema.Type;

function readMap(text: string | null | undefined): ClassMap | null {
  if (text === undefined || text === null || text.trim().length === 0) return null;

  try {
    const parsed = decodeMap(JSON.parse(text));

    return Option.isSome(parsed) ? parsed.value : null;
  } catch {
    return null;
  }
}

function readEntry(map: ClassMap, role: SeatRole): ClassSlug[] | null | undefined {
  if (!Object.hasOwn(map, role)) return undefined;
  const entry = map[role];

  return entry === undefined || entry === null ? null : normalizeClassList(entry);
}

export function resolveSeatClasses(settingsValue: string | null | undefined, prodVar: string | null | undefined): ResolvedSeatClasses {
  const invalid: SeatClassesSource[] = [];

  const layers: readonly { readonly source: SeatClassesSource["source"]; readonly text: string | null | undefined }[] = [
    { source: "settings", text: settingsValue },
    { source: "prod_var", text: prodVar },
  ];

  const maps = layers.map(layer => {
    const map = readMap(layer.text);

    if (map === null && layer.text !== undefined && layer.text !== null && layer.text.trim().length > 0) invalid.push({ source: layer.source, role: null });

    return { source: layer.source, map };
  });

  const classes: Record<SeatRole, ClassSlug[]> = { ...DEFAULT_SEAT_CLASSES };

  for (const role of SEAT_ROLES) {
    for (const layer of maps) {
      if (layer.map === null) continue;
      const entry = readEntry(layer.map, role);

      if (entry === undefined) continue;

      if (entry === null) {
        invalid.push({ source: layer.source, role });
        continue;
      }

      classes[role] = entry;
      break;
    }
  }

  return { classes, invalid };
}

const preferenceSchema = Schema.String.pipe(
  Schema.decodeTo(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(60)), SchemaTransformation.trim()),
);

const decodePreferenceRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));

const decodePreference = Schema.decodeUnknownOption(preferenceSchema);

export function resolveSeatPreferences(prodVar: string | null | undefined): SeatPreferences {
  if (prodVar === undefined || prodVar === null || prodVar.trim().length === 0) return {};
  const preferences: Partial<Record<SeatRole, string>> = {};

  try {
    const parsed = decodePreferenceRecord(JSON.parse(prodVar));

    if (Option.isNone(parsed)) return {};

    for (const role of SEAT_ROLES) {
      const note = decodePreference(parsed.value[role]);

      if (Option.isSome(note)) preferences[role] = note.value;
    }
  } catch {
    return {};
  }

  return preferences;
}

const SAVE_SEAT_CLASSES_SQL = `
  INSERT INTO settings (key, value, updated_at, updated_by)
  VALUES (?, json_object(?, json(?)), ?, ?)
  ON CONFLICT(key) DO UPDATE SET
    value = CASE WHEN json_valid(settings.value) AND json_type(settings.value) = 'object'
      THEN json_set(settings.value, ?, json(?))
      ELSE json_object(?, json(?)) END,
    updated_at = excluded.updated_at,
    updated_by = excluded.updated_by
`;

export class SeatsStore extends Context.Service<SeatsStore, {
  readonly readSeatClasses: (prodVar: string | undefined) => Effect.Effect<ResolvedSeatClasses, D1Failed>;
  readonly saveSeatClasses: (input: SaveSeatClassesInput) => Effect.Effect<void, D1Failed>;
}>()("tiger/bot/SeatsStore") {
  static layer(db: D1Database): Layer.Layer<SeatsStore> {
    return Layer.succeed(SeatsStore, SeatsStore.of({
      readSeatClasses: prodVar => tryD1("seats.readSeatClasses", async () => {
        const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(SEAT_CLASSES_KEY).first<{ readonly value: string }>();

        return resolveSeatClasses(row?.value ?? null, prodVar);
      }),

      saveSeatClasses: input => tryD1("seats.saveSeatClasses", async () => {
        const list = JSON.stringify(input.classes);

        await db.prepare(SAVE_SEAT_CLASSES_SQL)
          .bind(SEAT_CLASSES_KEY, input.role, list, input.now, input.actorId, `$.${input.role}`, list, input.role, list)
          .run();
      }),
    }));
  }
}
