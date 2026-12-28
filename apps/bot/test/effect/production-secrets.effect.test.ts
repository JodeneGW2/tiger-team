import assert from "node:assert/strict";
import { it } from "@effect/vitest";
import { fromApiToken } from "@distilled.cloud/cloudflare/Credentials";
import { putScript } from "@distilled.cloud/cloudflare/workers";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { inheritedProductionSecrets, PRODUCTION_SECRET_NAMES } from "../../production-secrets.ts";
import { productionReleaseFetch, PRODUCTION_ACCOUNT } from "../../scripts/production-release.ts";

const VERSION = "11111111-1111-4111-8111-111111111111";

const DEPLOYMENT = "22222222-2222-4222-8222-222222222222";

function metadataTransport(): typeof fetch {
  return async input => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;

    if (path.endsWith("/secrets")) return Response.json({ success: true, result: PRODUCTION_SECRET_NAMES.map(name => ({ name, type: "secret_text" })) });

    if (path.endsWith("/deployments")) return Response.json({ success: true, result: { deployments: [{ id: DEPLOYMENT, versions: [{ version_id: VERSION, percentage: 100 }] }] } });

    if (path.endsWith("/versions")) return Response.json({ success: true, result: { items: [{ id: VERSION }] } });
    throw new Error("The readiness check may only read metadata.");
  };
}

it.effect("the native SDK serializes inherited bindings and the release transport forces strict mode", () =>
  Effect.gen(function* () {
    let uploaded = false;
    const metadata = metadataTransport();

    const guarded = productionReleaseFetch(async (input, init) => {
      const request = new Request(input, init);

      if (request.method === "GET") return metadata(request);
      assert.equal(new URL(request.url).searchParams.get("bindings_inherit"), "strict");
      const part = (await request.formData()).get("metadata");
      const text = Predicate.isString(part) ? part : await (part instanceof Blob ? part : (() => { throw new Error("Expected metadata part"); })()).text();
      assert.deepEqual(Schema.decodeUnknownSync(Schema.Struct({ bindings: Schema.Array(Schema.Json) }))(JSON.parse(text)).bindings, inheritedProductionSecrets());
      uploaded = true;

      return Response.json({ success: false, errors: [{ code: 10000, message: "Synthetic refusal" }] }, { status: 403 });
    });

    const http = HttpClient.make(request => Effect.promise(async () => {
      const web = Result.getOrThrow(HttpClientRequest.toWebResult(request));

      return HttpClientResponse.fromWeb(request, await guarded(web));
    }));

    yield* putScript({ accountId: PRODUCTION_ACCOUNT, scriptName: "tiger-team", metadata: { mainModule: "worker.js", bindings: inheritedProductionSecrets() }, files: new File(["export default {}"], "worker.js", { type: "application/javascript+module" }) }).pipe(
      Effect.provide(fromApiToken({ apiToken: Redacted.make("synthetic-sdk-token") })),
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.exit,
    );
    assert.equal(uploaded, true);
  }));
