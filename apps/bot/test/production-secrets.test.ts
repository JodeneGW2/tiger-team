import assert from "node:assert/strict";
import { test } from "node:test";
import { STATE_STORE_VERSION } from "@alchemy.run/cloudflare/StateStore/Api";
import { inheritedProductionSecrets, PRODUCTION_SECRET_NAMES, productionSecretNames } from "../production-secrets.ts";
import { parseProductionPlanRead, productionReadiness, productionReleaseFetch, PRODUCTION_ACCOUNT, requireProductionProxy, requireProductionStateStore, validateProductionUpload } from "../scripts/production-release.ts";

const VERSION = "11111111-1111-4111-8111-111111111111";

const DEPLOYMENT = "22222222-2222-4222-8222-222222222222";

const root = `https://api.cloudflare.com/client/v4/accounts/${PRODUCTION_ACCOUNT}/workers/scripts/tiger-team`;

test("the release requires the installed provider's state store contract", async () => {
  const state = (version: number): typeof fetch => async (input, init) => {
    const request = new Request(input, init);

    assert.equal(request.method, "GET");
    assert.equal(new URL(request.url).pathname, "/version");
    assert.equal(request.redirect, "error");

    return Response.json({ version });
  };

  const stateEnv = { WORKERS_DEV_DOMAIN: "example.workers.dev" };

  await requireProductionStateStore(state(STATE_STORE_VERSION), stateEnv);
  await assert.rejects(requireProductionStateStore(state(7), stateEnv), /requires Cloudflare State Store version/u);
  await assert.rejects(requireProductionStateStore(state(STATE_STORE_VERSION), {}), /WORKERS_DEV_DOMAIN/u);
});

for (const [title, flag, names] of [
  ["the eval signing secret is inherited only for an enabled release", "TIGER_TEAM_AGENT_EVAL", ["AGENT_EVAL_SECRET"]],
  ["the incident fixer URL is inherited only for an enabled release", "TIGER_TEAM_INCIDENT_FIXER", ["INCIDENT_FIXER_WEBHOOK_URL"]],
  ["Google Calendar inheritance stays disabled until its release setting is enabled", "TIGER_TEAM_GOOGLE_CALENDAR", ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]],
  ["Warcraft Logs inheritance stays disabled until its release setting is enabled", "TIGER_TEAM_WARCRAFT_LOGS", ["WCL_CLIENT_ID", "WCL_CLIENT_SECRET"]],
  ["uploads accept inherited Blizzard bindings only when enabled and reject leaked plaintext otherwise", "TIGER_TEAM_BLIZZARD_AH", ["BLIZZARD_CLIENT_ID", "BLIZZARD_CLIENT_SECRET"]],
] as const) {
  test(title, async () => {
    const enabled = { [flag]: "1" };
    const disabled = { [flag]: "0" };
    const bindings = productionSecretNames(enabled).map(name => ({ name, type: "inherit" }));

    assert.deepEqual(productionSecretNames(disabled), PRODUCTION_SECRET_NAMES);
    assert.deepEqual(productionSecretNames(enabled), [...PRODUCTION_SECRET_NAMES, ...names]);
    await validateProductionUpload(upload(bindings), enabled);
    await assert.rejects(validateProductionUpload(upload(bindings), {}), /release setting/u);
    await assert.rejects(validateProductionUpload(upload(bindings), disabled), /release setting/u);
    await assert.rejects(validateProductionUpload(upload(inheritedProductionSecrets()), enabled), /omits a required/u);

    for (const name of names) {
      await assert.rejects(validateProductionUpload(upload([...inheritedProductionSecrets(), { name, type: "inherit" }]), {}), /release setting/u);
      await assert.rejects(validateProductionUpload(upload([...bindings, { name, type: "inherit" }]), enabled), /once/u);
      await assert.rejects(validateProductionUpload(upload(bindings.map(binding => binding.name === name ? { ...binding, text: "synthetic-only" } : binding)), enabled), /without a value/u);
    }
  });
}

function metadataTransport(options: { readonly missing?: boolean; readonly split?: boolean; readonly unpublished?: boolean; readonly authorization?: (string | null)[] } = {}): typeof fetch {
  return async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    options.authorization?.push(new Headers(init?.headers).get("authorization"));

    if (path.endsWith("/secrets")) return Response.json({ success: true, result: PRODUCTION_SECRET_NAMES.slice(options.missing ? 1 : 0).map(name => ({ name, type: "secret_text" })) });

    if (path.endsWith("/deployments")) return Response.json({ success: true, result: { deployments: [{ id: DEPLOYMENT, versions: [{ version_id: VERSION, percentage: options.split ? 50 : 100 }] }] } });

    if (path.endsWith("/versions")) return Response.json({ success: true, result: { items: [{ id: options.unpublished ? DEPLOYMENT : VERSION }] } });
    throw new Error("The readiness check may only read metadata.");
  };
}

function upload<T extends { readonly name?: string; readonly type?: string }>(bindings: readonly T[]) {
  const form = new FormData();
  form.set("metadata", new Blob([JSON.stringify({ main_module: "worker.js", bindings })], { type: "application/json" }));
  form.set("worker.js", new Blob(["export default {}"]), "worker.js");

  return new Request(root, { method: "PUT", body: form });
}



test("readiness uses existing secret names and the serving version only", async () => {
  assert.deepEqual(await productionReadiness(metadataTransport()), { ready: true, secretBindings: PRODUCTION_SECRET_NAMES.length, version: VERSION, credentialValuesRead: false });
  await assert.rejects(productionReadiness(metadataTransport({ missing: true })), /bindings are missing/u);
  await assert.rejects(productionReadiness(metadataTransport({ split: true })), /100%/u);
  await assert.rejects(productionReadiness(metadataTransport({ unpublished: true })), /100%/u);
  assert.throws(() => requireProductionProxy({}), /Agent Vault proxy/u);
  requireProductionProxy({ AGENT_VAULT_VAULT: "tiger-team", HTTPS_PROXY: "http://synthetic-proxy", NODE_USE_ENV_PROXY: "1" });
  const proxied: (string | null)[] = [];
  await productionReadiness(metadataTransport({ authorization: proxied }), { AGENT_VAULT_VAULT: "tiger-team", HTTPS_PROXY: "http://synthetic-proxy", NODE_USE_ENV_PROXY: "1", CLOUDFLARE_API_TOKEN: "vault-managed-placeholder" });
  assert.deepEqual(proxied, [null, null, null]);
  const actions: (string | null)[] = [];
  await productionReadiness(metadataTransport({ authorization: actions }), { GITHUB_ACTIONS: "true", CLOUDFLARE_API_TOKEN: "synthetic-actions-token" });
  assert.deepEqual(actions, Array(3).fill("Bearer synthetic-actions-token"));
  requireProductionProxy({ GITHUB_ACTIONS: "true", CLOUDFLARE_API_TOKEN: "synthetic-actions-token" });
  assert.throws(() => requireProductionProxy({ GITHUB_ACTIONS: "true", CLOUDFLARE_API_TOKEN: "vault-managed-placeholder" }), /Agent Vault proxy/u);
  assert.throws(() => requireProductionProxy({ CLOUDFLARE_API_TOKEN: "synthetic-actions-token" }), /Agent Vault proxy/u);
});

test("uploads must inherit every protected secret exactly once without any value", async () => {
  const bindings = inheritedProductionSecrets();
  await validateProductionUpload(upload(bindings));
  await assert.rejects(validateProductionUpload(upload(bindings.slice(1))), /omits/u);
  await assert.rejects(validateProductionUpload(upload([...bindings, bindings[0] ?? {}])), /once/u);
  await assert.rejects(validateProductionUpload(upload(bindings.map(binding => ({ ...binding, text: "synthetic-only" })))), /without a value/u);
  await assert.rejects(validateProductionUpload(upload(bindings.map(binding => ({ ...binding, type: "secret_text", text: "synthetic-only" })))), /without a value/u);
  await assert.rejects(validateProductionUpload(upload(bindings.map(binding => ({ ...binding, old_name: "other" })))), /without a value/u);
});

test("Calendar readiness requires both credentials and its flag combines with Blizzard", async () => {
  assert.deepEqual(productionSecretNames({}), PRODUCTION_SECRET_NAMES);
  await assert.rejects(productionReadiness(metadataTransport(), { TIGER_TEAM_GOOGLE_CALENDAR: "1" }), /GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET/u);
  assert.deepEqual(productionSecretNames({ TIGER_TEAM_GOOGLE_CALENDAR: "1", TIGER_TEAM_BLIZZARD_AH: "1" }), [...PRODUCTION_SECRET_NAMES, "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "BLIZZARD_CLIENT_ID", "BLIZZARD_CLIENT_SECRET"]);
});

test("Blizzard rejects plaintext with either release setting", async () => {
  const enabled = { TIGER_TEAM_BLIZZARD_AH: "1" };
  const bindings = productionSecretNames(enabled).map(name => ({ name, type: "inherit" }));
  assert.equal(bindings.length, PRODUCTION_SECRET_NAMES.length + 2);
  await assert.rejects(validateProductionUpload(upload([...inheritedProductionSecrets(), { name: "BLIZZARD_CLIENT_SECRET", type: "secret_text", text: "leaked" }]), {}), /release setting/u);
  await assert.rejects(validateProductionUpload(upload(bindings.map(binding => binding.name === "BLIZZARD_CLIENT_SECRET" ? { ...binding, type: "secret_text", text: "leaked" } : binding)), enabled), /without a value/u);
});

test("a missing binding or unpublished version prevents the upload transport from writing", async () => {
  for (const options of [{ missing: true }, { unpublished: true }]) {
    const reads = metadataTransport(options);

    const guarded = productionReleaseFetch(async (input, init) => {
      const request = new Request(input, init);
      assert.equal(request.method, "GET");

      return reads(request);
    });

    await assert.rejects(guarded(upload(inheritedProductionSecrets())));
  }
});

test("the read-only plan permits the native Access probe and refuses writes or unrelated state", () => {
  const stateEnv = { WORKERS_DEV_DOMAIN: "example.workers.dev" };
  const state = "https://alchemy-state-store.example.workers.dev";
  assert.equal(parseProductionPlanRead(new Request(state, { redirect: "manual" }), stateEnv).pathname, "/");
  parseProductionPlanRead(new Request(`${state}/version`), stateEnv);
  parseProductionPlanRead(new Request(`${state}/state/stacks/tiger-team/stages/prod/resources/Bot`), stateEnv);

  for (const request of [
    new Request(state, { method: "POST" }),
    new Request(`${state}/state/stacks/other/stages/prod/resources`),
    new Request(`${state}/state/stacks/tiger-team/stages/test/resources`),
    new Request("https://unrelated.test/"),
    new Request(`https://api.cloudflare.com/client/v4/accounts/${PRODUCTION_ACCOUNT}/secrets_store/stores`),
    new Request("https://api.cloudflare.com/client/v4/accounts/other/workers/scripts"),
  ]) assert.throws(() => parseProductionPlanRead(request, stateEnv));

  assert.throws(() => parseProductionPlanRead(new Request(`${state}/version`), {}), /WORKERS_DEV_DOMAIN/u);
});
