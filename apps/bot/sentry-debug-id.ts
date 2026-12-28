import { createHash } from "node:crypto";
import { URL } from "node:url";
import * as Schema from "effect/Schema";
import { looseStruct } from "@tiger/core/schema";

export const BOT_BUNDLE = new URL("./dist/worker-bundle/", import.meta.url);

const DEBUG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const SOURCE_MAP_COMMENT = /^\/\/# sourceMappingURL=[^\r\n]*\s*$(?![\s\S])/mu;

const registered = /\._sentryDebugIds\[s\]="([^"]+)"/u;

const commented = /^\/\/# debugId=(.+)$/mu;

function debugIdOf(code: string): string {
  const hex = createHash("sha256").update(code).digest("hex");

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${"89ab"[Number.parseInt(hex[16] ?? "0", 16) % 4]}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function registration(debugId: string): string {
  return `;(()=>{try{const s=new Error().stack;if(s){const g=globalThis;g._sentryDebugIds=g._sentryDebugIds||{};g._sentryDebugIds[s]="${debugId}";g._sentryDebugIdIdentifier="sentry-dbid-${debugId}"}}catch{}})();`;
}

export interface StampedBundle {
  readonly code: string;
  readonly map: string;
  readonly debugId: string;
}

const sourceMap = looseStruct({ debug_id: Schema.optional(Schema.String), debugId: Schema.optional(Schema.String) });

const decodeSourceMap = Schema.decodeUnknownSync(sourceMap);

export function readDebugId(code: string, map: string): string {
  const inCode = registered.exec(code)?.[1];
  const inComment = commented.exec(code)?.[1];
  const parsed = decodeSourceMap(JSON.parse(map));

  if (inCode === undefined || !DEBUG_ID.test(inCode)) throw new Error("The bundle does not register a debug ID.");

  if (inComment !== inCode || parsed.debug_id !== inCode || parsed.debugId !== inCode) throw new Error("The bundle and its source map disagree on the debug ID.");

  return inCode;
}

export function stampDebugId(code: string, map: string): StampedBundle {
  if (registered.test(code)) return { code, map, debugId: readDebugId(code, map) };

  const debugId = debugIdOf(code);
  const tail = `\n${registration(debugId)}\n//# debugId=${debugId}\n`;
  const link = SOURCE_MAP_COMMENT.exec(code);
  const stamped = link === null ? `${code.trimEnd()}${tail}` : `${code.slice(0, link.index).trimEnd()}${tail}${code.slice(link.index)}`;

  return { code: stamped, map: JSON.stringify({ ...decodeSourceMap(JSON.parse(map)), debug_id: debugId, debugId }), debugId };
}

interface OutputOptions {
  readonly dir?: string | undefined;
}

interface BundleChunk {
  type: "chunk";
  fileName: string;
  code: string;
}

interface BundleAsset {
  type: "asset";
  fileName: string;
  source: string | Uint8Array;
}

export function sentryDebugIds() {
  return {
    name: "sentry-debug-ids",
    generateBundle(_options: OutputOptions, bundle: Record<string, BundleChunk | BundleAsset>): void {
      for (const file of Object.values(bundle)) {
        const map = bundle[`${file.fileName}.map`];

        if (file.type !== "chunk" || map?.type !== "asset") continue;

        const stamped = stampDebugId(file.code, Buffer.from(map.source).toString("utf8"));

        file.code = stamped.code;
        map.source = stamped.map;
      }
    },
  };
}
