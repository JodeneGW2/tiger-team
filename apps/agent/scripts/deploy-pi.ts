import { PRODUCTION_ACCOUNT, requireProductionProxy, requireProductionStateStore } from "../../bot/scripts/production-release.ts";
import { cloudflareCredentials, piCloudflare } from "./pi-cloudflare.ts";
import { buildPi, releasePi } from "./pi-release.ts";

requireProductionProxy(process.env);

const credentials = cloudflareCredentials();

if (credentials?.account !== PRODUCTION_ACCOUNT) throw new Error("Select the Tiger Team Cloudflare account for the Pi release.");

await requireProductionStateStore(globalThis.fetch);

buildPi();

await releasePi(piCloudflare(PRODUCTION_ACCOUNT, credentials.token), "prod");
