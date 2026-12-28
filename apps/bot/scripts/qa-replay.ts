import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import { positiveInt } from "@tiger/core/schema";

const tagList = Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.String })).check(Schema.isMaxLength(128));

const exception = Schema.Struct({
  values: Schema.Array(Schema.Struct({ stacktrace: Schema.Struct({
    frames: Schema.Array(Schema.Struct({ filename: Schema.String, lineno: Schema.optional(Schema.NullOr(positiveInt)), lineNo: Schema.optional(Schema.NullOr(positiveInt)) })),
  }) })).check(Schema.isMinLength(1), Schema.isMaxLength(1)),
});

const decodeException = Schema.decodeUnknownOption(exception);

const envelope = Schema.Struct({
  tags: Schema.Union([tagList, Schema.Record(Schema.String, Schema.String)]),
  contexts: Schema.optional(Schema.Struct({ addon: Schema.Struct({ build: positiveInt, interface: positiveInt }) })),
  exception: Schema.optional(Schema.NullOr(exception)),
  entries: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({ type: Schema.String, data: Schema.Unknown })))),
});

const scenario = Schema.Literals(["insufficient", "new", "loot_target_guid", "cooldown_target"]);

type Scenario = typeof scenario.Type;

function classifyScenario(event: typeof envelope.Type): Scenario {
  const input = event.tags;

  if (Array.isArray(input) && new Set(input.map(tag => tag.key)).size !== input.length) return "insufficient";
  const tags = Array.isArray(input) ? Object.fromEntries(input.map(tag => [tag.key, tag.value])) : input;

  if (tags.incident_source !== "tiger-team-quartermaster" || tags.alert_type !== "addon_diagnostics"
    || tags.addon_schema !== "2" || !tags.addon_category || !tags.addon_site || !tags.addon_trigger
    || !tags.addon_version || !event.contexts) return "insufficient";

  const entries = event.entries?.filter(entry => entry.type === "exception") ?? [];

  if (entries.length + Number(Boolean(event.exception)) !== 1) return "insufficient";
  const entryError = entries[0] === undefined ? undefined : Option.getOrUndefined(decodeException(entries[0].data));
  const error = event.exception ?? entryError;
  const frame = error?.values[0]?.stacktrace.frames.at(-1);

  if (!frame?.filename || !(frame.lineno ?? frame.lineNo)) return "insufficient";

  if (tags.addon_version !== "0.14.11" || tags.addon_category !== "secret_value") return "new";

  if (tags.addon_site === "loot_target_guid" && tags.addon_trigger === "LOOT_OPENED"
    && frame.filename === "ClientAdapter.lua") return "loot_target_guid";

  if (tags.addon_site === "cooldown_target" && tags.addon_trigger === "UNIT_SPELLCAST_SUCCEEDED"
    && frame.filename === "RaidTools.lua") return "cooldown_target";

  return "new";
}

export const scenarioFor = envelope.pipe(
  Schema.decodeTo(scenario, {
    decode: SchemaGetter.transform(classifyScenario),
    encode: SchemaGetter.forbidden(() => "Scenario classification is decode-only."),
  }),
  Schema.catchDecoding(() => Effect.succeedSome("insufficient" as const)),
);

const decodeScenario = Schema.decodeUnknownSync(scenarioFor);

async function readScenario() {
  const chunks: Buffer[] = [];
  let size = 0;

  for await (const chunk of process.stdin) {
    size += chunk.length;

    if (size > 262144) return "insufficient";
    chunks.push(chunk);
  }

  try {
    return decodeScenario(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    return "insufficient";
  }
}

if (import.meta.main) {
  const scenario = await readScenario();

  if (scenario === "new") {
    console.error("New incident. Add a synthetic case that reproduces the failure.");
    process.exitCode = 3;
  } else if (scenario === "insufficient") {
    console.error("Insufficient evidence. Check schema 2 detail, version, category, site, trigger, build, interface and stack.");
    process.exitCode = 2;
  } else {
    const result = spawnSync("lua", ["addon/test/qa-regression.lua", scenario], {
      cwd: fileURLToPath(new URL("../../../", import.meta.url)),
      stdio: ["ignore", "inherit", "inherit"],
      timeout: 30000,
    });

    if (result.error || result.signal) {
      console.error("Replay could not run. Check the addon development shell.");
      process.exitCode = 2;
    } else if (result.status !== 0) {
      console.error("Check the failed assertion against the incident before changing code.");
      process.exitCode = 1;
    } else {
      console.log("Known incident. The synthetic case passed. This does not prove a live fix.");
    }
  }
}
