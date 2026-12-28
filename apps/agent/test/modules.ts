import { readdirSync } from "node:fs";

export function workerModules() {
  const wasm = readdirSync("dist").filter(name => /^[0-9a-f]{40}-quickjs\.wasm$/u.test(name));

  if (wasm.length !== 1) throw new Error("The build must hold exactly one QuickJS WebAssembly module.");

  return [{ type: "ESModule" as const, path: "dist/worker.js" }, ...wasm.map(name => ({ type: "CompiledWasm" as const, path: `dist/${name}` }))];
}

export function agentWorker() {
  return {
    name: "agent",
    modules: workerModules(),
    compatibilityDate: "2026-10-16",
    compatibilityFlags: ["nodejs_compat", "nodejs_compat_do_not_populate_process_env"],
    durableObjects: { CONVERSATIONS: { className: "TigerConversation", useSQLite: true }, BOT_RUNS: { className: "BotRun", useSQLite: true } },
  };
}

export const botCaller = {
  name: "caller", modules: true, compatibilityDate: "2026-10-16", serviceBindings: { AGENT: "agent" },
  script: `export default { async fetch(request, env) {
    const input = await request.json();
    const path = new URL(request.url).pathname;
    if (path === "/start") return Response.json(await env.AGENT.startBot(input));
    if (path === "/complete") return Response.json(await env.AGENT.completeBotTool(input));
    if (path === "/abort") return Response.json(await env.AGENT.abortBot(input));
    if (path === "/image") return Response.json(await env.AGENT.describeImage(input));
    if (path === "/ready") return Response.json(await env.AGENT.ready());
    return Response.json(await env.AGENT.pollBot(input));
  } };`,
} as const;
