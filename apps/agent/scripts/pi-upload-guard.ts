import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { strictFields } from "@tiger/core/schema";
import { AGENT_CONFIG } from "./agent-config.ts";
import { cloudflareCredentials, inspectPiWorker, piCloudflare } from "./pi-cloudflare.ts";

const script = process.env["TIGER_TEAM_PI_SCRIPT"];

const credentials = cloudflareCredentials();

const namespaces = Schema.decodeUnknownSync(Schema.Array(Schema.String))(JSON.parse(process.env["TIGER_TEAM_PI_NAMESPACES"] ?? "null"));

const stage = process.argv[process.argv.indexOf("--stage") + 1];

if (script === undefined || credentials === null || script !== (stage === "prod" ? AGENT_CONFIG.name : `${AGENT_CONFIG.name}-${stage}`)) {
  throw new Error("The Pi upload must match the selected stage.");
}

const { account, token } = credentials;

const target = new URL(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/${script}`);

const api = piCloudflare(account, token);

const decodeDurable = Schema.decodeUnknownOption(Schema.Struct({ type: Schema.Literal("durable-object"), storage: Schema.Literal("sqlite") }), strictFields);

const decodeMetadata = Schema.decodeUnknownOption(Schema.Struct({
  exports: Schema.Record(Schema.String, Schema.Unknown).check(Schema.makeFilter(entries => Object.values(entries).every(entry => Option.isSome(decodeDurable(entry))))),
  migrations: Schema.optional(Schema.Undefined),
}));

const decodeMetadataPart = Schema.decodeUnknownOption(Schema.Union([Schema.String, Schema.instanceOf(File)]));

const transport = globalThis.fetch;

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);

  if (url.origin !== target.origin) return transport(request);
  const scriptPath = url.pathname === target.pathname;

  const secretPath = url.pathname.startsWith(`${target.pathname}/secrets/`);

  if (request.method === "DELETE" && !secretPath && (scriptPath || url.pathname.startsWith(`${target.pathname}/`))) {
    throw new Error("The Pi release cannot delete the Worker.");
  }

  if (request.method === "PUT" && scriptPath) {
    const part = (await request.clone().formData()).get("metadata");
    const value = decodeMetadataPart(part);

    if (Option.isNone(value)) throw new Error("The Pi upload needs Worker metadata.");
    const text = value.value instanceof File ? await value.value.text() : value.value;
    const upload = decodeMetadata(JSON.parse(text));
    const classes = AGENT_CONFIG.durable_objects.bindings.map(item => item.class_name).sort();

    if (Option.isNone(upload) || Object.keys(upload.value.exports).sort().join(",") !== classes.join(",")) {
      throw new Error("The Pi upload must preserve both SQLite classes.");
    }

    const live = await inspectPiWorker(api, script, stage === "prod");

    if (live.namespaces.join(",") !== namespaces.join(",")) throw new Error("The existing Pi namespaces changed before the upload.");
  }

  return transport(request);
};
