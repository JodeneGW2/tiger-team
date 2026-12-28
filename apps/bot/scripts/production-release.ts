import { STATE_STORE_VERSION } from "@alchemy.run/cloudflare/StateStore/Api";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { looseStruct, strictFields } from "@tiger/core/schema";
import { AGENT_EVAL_SECRET_NAMES, BLIZZARD_SECRET_NAMES, GOOGLE_CALENDAR_SECRET_NAMES, INCIDENT_FIXER_SECRET_NAMES, PRODUCTION_SECRET_NAMES, WARCRAFT_LOGS_SECRET_NAMES, productionSecretNames } from "../production-secrets.ts";

export const PRODUCTION_ACCOUNT = "63133a2beff56fd228463c29d8f98339";

const origin = "https://api.cloudflare.com";

const scriptPath = `/client/v4/accounts/${PRODUCTION_ACCOUNT}/workers/scripts/tiger-team`;

export function productionStateStoreUrl(environment: NodeJS.ProcessEnv = process.env): URL {
  const domain = environment["WORKERS_DEV_DOMAIN"]?.trim();

  if (!domain) {
    throw new Error("WORKERS_DEV_DOMAIN is required for production release operations.");
  }

  const url = new URL(`https://alchemy-state-store.${domain}`);

  if (url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.port !== "" || url.username !== "" || url.password !== "") {
    throw new Error("WORKERS_DEV_DOMAIN must be a valid bare hostname.");
  }

  return url;
}

const uuidString = Schema.String.check(Schema.isUUID());

const decodeStateStoreVersion = Schema.decodeUnknownOption(Schema.Struct({ version: Schema.Literal(STATE_STORE_VERSION) }));

const decodeString = Schema.decodeUnknownOption(Schema.String);

const decodeBlob = Schema.decodeUnknownSync(Schema.instanceOf(Blob));

export async function requireProductionStateStore(transport: typeof fetch, environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const stateStore = productionStateStoreUrl(environment);
  const response = await transport(new URL("/version", stateStore), { redirect: "error", signal: AbortSignal.timeout(10000) });
  const version = response.ok ? await response.json().catch(() => undefined) : undefined;

  if (Option.isNone(decodeStateStoreVersion(version))) {
    throw new Error(`Production requires Cloudflare State Store version ${STATE_STORE_VERSION}. Follow docs/recovery.md.`);
  }
}

export function parseProductionPlanRead(request: Request, environment: NodeJS.ProcessEnv = process.env): URL {
  const stateStore = productionStateStoreUrl(environment);
  const url = new URL(request.url);

  if (!["GET", "HEAD"].includes(request.method)) throw new Error("The production plan cannot make a remote write.");

  if (url.protocol !== "https:" || url.port || url.username || url.password) throw new Error("The production plan URL is invalid.");

  if (url.hostname === stateStore.hostname) {
    const paths = ["/", "/version", "/state/stacks", "/state/stacks/tiger-team/stages", "/state/stacks/tiger-team/stages/prod/resources", "/state/stacks/tiger-team/stages/prod/replaced-resources", "/state/stacks/tiger-team/stages/prod/output"];

    if (!paths.includes(url.pathname) && !url.pathname.startsWith("/state/stacks/tiger-team/stages/prod/resources/")) throw new Error("The production plan state path is outside its scope.");
  } else {
    const verify = url.pathname === "/client/v4/user/tokens/verify";

    if (url.hostname !== "api.cloudflare.com" || !verify && !url.pathname.startsWith(`/client/v4/accounts/${PRODUCTION_ACCOUNT}/`)) throw new Error("The production plan account is outside its scope.");

    if (url.pathname.includes("/secrets_store/") || !verify && url.pathname.includes("/tokens/")) throw new Error("The production plan cannot read credential stores.");
  }

  return url;
}

const decodeSecretList = Schema.decodeUnknownSync(Schema.Struct({ success: Schema.Literal(true), result: Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String })) }));

const decodeDeployments = Schema.decodeUnknownSync(Schema.Struct({ success: Schema.Literal(true), result: Schema.Struct({ deployments: Schema.Array(Schema.Struct({ id: uuidString, versions: Schema.Array(Schema.Struct({ version_id: uuidString, percentage: Schema.Finite })) })).check(Schema.isMinLength(1)) }) }));

const decodeVersions = Schema.decodeUnknownSync(Schema.Struct({ success: Schema.Literal(true), result: Schema.Struct({ items: Schema.Array(Schema.Struct({ id: uuidString })).check(Schema.isMinLength(1)) }) }));

export function requireProductionProxy(environment: NodeJS.ProcessEnv): void {
  const proxy = environment.AGENT_VAULT_VAULT === "tiger-team" && Boolean(environment.HTTPS_PROXY) && environment.NODE_USE_ENV_PROXY === "1";
  const actions = environment.GITHUB_ACTIONS === "true" && Boolean(environment.CLOUDFLARE_API_TOKEN) && environment.CLOUDFLARE_API_TOKEN !== "vault-managed-placeholder";

  if (!proxy && !actions) throw new Error("Run the production release through the Tiger Team Agent Vault proxy or the GitHub Actions release job.");
}

function releaseToken(environment: NodeJS.ProcessEnv): string | undefined {
  const token = environment.CLOUDFLARE_API_TOKEN;

  return environment.GITHUB_ACTIONS === "true" && token && token !== "vault-managed-placeholder" ? token : undefined;
}

async function readMetadata(transport: typeof fetch, path: string, environment: NodeJS.ProcessEnv) {
  const token = releaseToken(environment);
  const response = await transport(`${origin}${scriptPath}${path}`, { signal: AbortSignal.timeout(10000), headers: token ? { Authorization: `Bearer ${token}` } : {} });

  if (!response.ok) throw new Error(`Production metadata check failed: HTTP ${response.status}.`);

  return response.json();
}

export async function productionReadiness(transport: typeof fetch, environment: NodeJS.ProcessEnv = process.env) {
  const [secrets, active, latest] = await Promise.all([
    readMetadata(transport, "/secrets", environment).then(decodeSecretList),
    readMetadata(transport, "/deployments", environment).then(decodeDeployments),
    readMetadata(transport, "/versions?per_page=1", environment).then(decodeVersions),
  ]);

  const bound = new Set(secrets.result.flatMap(binding => binding.type === "secret_text" ? [binding.name] : []));
  const required = productionSecretNames(environment);
  const missing = required.filter(name => !bound.has(name));

  if (missing.length) throw new Error(`Production secret bindings are missing: ${missing.join(", ")}.`);
  const serving = active.result.deployments[0]?.versions;
  const version = latest.result.items[0]?.id;

  if (!serving || serving.length !== 1 || serving[0]?.percentage !== 100 || serving[0].version_id !== version) {
    throw new Error("The latest production version must serve 100% of traffic before secret inheritance.");
  }

  return { ready: true, secretBindings: required.length, version, credentialValuesRead: false } as const;
}

const decodeUploadMetadata = Schema.decodeUnknownSync(Schema.Struct({ bindings: Schema.Array(looseStruct({ name: Schema.String, type: Schema.String })) }));

const decodeInherited = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.Literals([...PRODUCTION_SECRET_NAMES, ...GOOGLE_CALENDAR_SECRET_NAMES, ...WARCRAFT_LOGS_SECRET_NAMES, ...BLIZZARD_SECRET_NAMES, ...INCIDENT_FIXER_SECRET_NAMES, ...AGENT_EVAL_SECRET_NAMES]), type: Schema.Literal("inherit") }), strictFields);

export async function validateProductionUpload(request: Request, environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const form = await request.clone().formData();
  const part = form.get("metadata");
  const string = decodeString(part);
  const text = Option.isSome(string) ? string.value : await decodeBlob(part).text();
  const metadata = decodeUploadMetadata(JSON.parse(text));
  const required = new Set(productionSecretNames(environment));
  const protectedNames = new Set<string>([...PRODUCTION_SECRET_NAMES, ...GOOGLE_CALENDAR_SECRET_NAMES, ...WARCRAFT_LOGS_SECRET_NAMES, ...BLIZZARD_SECRET_NAMES, ...INCIDENT_FIXER_SECRET_NAMES, ...AGENT_EVAL_SECRET_NAMES]);
  const names = new Set<string>();

  for (const binding of metadata.bindings) {
    if (!protectedNames.has(binding.name)) continue;

    if (!required.has(binding.name)) throw new Error("An optional secret inheritance requires its release setting.");
    const parsed = decodeInherited(binding);

    if (Option.isNone(parsed) || names.has(binding.name)) throw new Error("A production secret must be inherited once, without a value or rename.");
    names.add(binding.name);
  }

  if (names.size !== required.size) throw new Error("The upload omits a required production secret binding.");
}

export function productionReleaseFetch(transport: typeof fetch): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const upload = url.origin === origin && [scriptPath, `${scriptPath}/versions`].includes(url.pathname) && ["PUT", "POST"].includes(request.method);

    if (!upload) return transport(request);
    await validateProductionUpload(request);
    await productionReadiness(transport);
    url.searchParams.set("bindings_inherit", "strict");

    return transport(new Request(url, request));
  };
}
