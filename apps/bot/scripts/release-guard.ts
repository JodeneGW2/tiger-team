import { productionReadiness, productionReleaseFetch, requireProductionProxy, requireProductionStateStore } from "./production-release.ts";

requireProductionProxy(process.env);

await requireProductionStateStore(globalThis.fetch);

await productionReadiness(globalThis.fetch);

globalThis.fetch = productionReleaseFetch(globalThis.fetch);
