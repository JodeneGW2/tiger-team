import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import * as Schema from "effect/Schema";
import { URL } from "node:url";
import { AGENT_CONFIG, agentBundle } from "./agent-config.ts";

export async function agentBuildId(): Promise<string> {
  const modules = (await readdir(agentBundle)).filter(name => !name.endsWith(".map")).sort();
  const hash = createHash("sha256").update(JSON.stringify(AGENT_CONFIG));

  for (const name of modules) {
    const bytes = await readFile(new URL(name, agentBundle));

    hash.update(JSON.stringify([name, bytes.length])).update(bytes);
  }

  return hash.digest("hex");
}

const schemaRevision = 1;

const decodePackageDependencies = Schema.decodeUnknownSync(Schema.Struct({
  dependencies: Schema.Struct({ "@earendil-works/pi-durable": Schema.String, agents: Schema.String }),
}));

export async function agentSchemaId(): Promise<string> {
  const packageFile = new URL("../package.json", import.meta.url);

  const { dependencies } = decodePackageDependencies(JSON.parse(await readFile(packageFile, "utf8")));

  return createHash("sha256").update(JSON.stringify([
    schemaRevision,
    AGENT_CONFIG.durable_objects,
    AGENT_CONFIG.migrations,
    dependencies["@earendil-works/pi-durable"],
    dependencies.agents,
  ])).digest("hex");
}
