import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import ts from "typescript";
import { looseStruct, positiveInt } from "@tiger/core/schema";
import { publicRosterSchema } from "@tiger/core/public-roster";
import { ADDON_FEATURES } from "@tiger/core/addon-features";
import { questions } from "@tiger/core/application";
import { roleGroups } from "./roles.ts";
import roster from "../data/roster.json" with { type: "json" };
import { siteCssHref } from "@tiger/ui";
import { siteCss } from "@tiger/ui/styles";

const decodePublicRoster = Schema.decodeUnknownSync(publicRosterSchema);

const decodeAddress = Schema.decodeUnknownSync(Schema.Struct({ port: positiveInt }));

const decodeKnowledge = Schema.decodeUnknownSync(Schema.Array(looseStruct({ url: Schema.String })));

const RECRUITING_TEXT = [/open roles/iu, /\bwe need\b/iu, /still need/iu, /\d+ open\b/iu, /roster is full/iu, /no openings/iu, /role is filled/iu, /founding seats/iu, /seats filled/iu];

const DOCUMENT_SCRIPT_LIMIT = 92_000;

const EVENTS_SCRIPT_LIMIT = 494_000;

const ACTIVITY_SCRIPT_LIMIT = 638_000;

function relativeStaticImports(file: string, content: string): string[] {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const specifiers: string[] = [];

  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    const { moduleSpecifier } = statement;

    if (moduleSpecifier === undefined || !ts.isStringLiteral(moduleSpecifier)) continue;
    const target = moduleSpecifier.text;

    if ((target.startsWith("./") || target.startsWith("../")) && (target.endsWith(".js") || target.endsWith(".mjs"))) {
      specifiers.push(resolve(dirname(file), target));
    }
  }

  return specifiers;
}

async function staticChunkBytes(...entries: string[]) {
  const seen = new Set<string>();
  const pending = entries.map(entry => resolve(entry));
  let raw = 0;
  let gzip = 0;

  while (pending.length > 0) {
    const file = pending.pop();

    if (file === undefined || seen.has(file)) continue;
    seen.add(file);

    const content = await readFile(file);
    raw += content.byteLength;
    gzip += gzipSync(content).byteLength;

    for (const target of relativeStaticImports(file, content.toString("utf8"))) {
      if (!seen.has(target)) pending.push(target);
    }
  }

  return { raw, gzip };
}

test("the built website shows no recruiting text and keeps the apply button", async context => {
  let currentRoster = decodePublicRoster(roster);

  const progress = { raids: [{
    id: 1, starts_at: "2026-12-17T02:00:00Z", ends_at: "2026-12-17T04:00:00Z", instance: "Test raid", status: "done",
    bosses: [
      { boss: "First boss", position: 1, status: "killed", pulls: 1, killed_at: "2026-12-17T02:45:00Z" },
      { boss: "Second boss", position: 2, status: "killed", pulls: 2, killed_at: null },
    ],
  }] };

  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify(
      Match.value(request.url).pipe(
        Match.when("/public/roster.json", () => currentRoster),
        Match.when("/public/progress.json", () => progress),
        Match.when("/public/prized.json", () => ({ revision: 0, prized: [] })),
        Match.orElse(() => ({ loot: [] })),
      ),
    ));
  });

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = decodeAddress(server.address());
  const site = fileURLToPath(new URL("../../", import.meta.url));

  async function build() {
    await promisify(execFile)(process.execPath, [fileURLToPath(new URL("../../../../node_modules/astro/bin/astro.mjs", import.meta.url)), "build"], {
      cwd: site, env: { ...process.env, PUBLIC_WORKER_URL: `http://127.0.0.1:${address.port}` }, timeout: 60_000,
    });
  }

  try {
    await build();
    const raiding = await readFile(`${site}/dist/raiding.html`, "utf8");
    assert.ok(raiding.includes('<time datetime="2026-12-17T02:45:00Z">Dec 16, 2026</time>'), "The kill date uses the guild time zone.");
    assert.ok(raiding.includes("<dt>Second boss</dt><dd>—</dd>"), "A missing kill date has a dash.");

    const sitemap = await readFile(`${site}/dist/sitemap.xml`, "utf8");
    const listed = Array.from(sitemap.matchAll(/<loc>https:\/\/tigerteam\.gg\/([^<]*)<\/loc>/gu), match => match[1] || "index");

    assert.ok(listed.length > 7);

    await Promise.all(listed.map(path => stat(`${site}/dist/${path}.html`)));

    const pages = ["index.html", "team.html", "raiding.html", "kb.json", ...(await readdir(`${site}/dist/roles`)).map(name => `roles/${name}`)];

    async function checkPages() {
      for (const page of pages) {
        const file = await readFile(`${site}/dist/${page}`, "utf8");
        const content = page === "kb.json" ? JSON.stringify(decodeKnowledge(JSON.parse(file)).filter(section => !section.url.startsWith("/loot"))) : file;

        for (const pattern of RECRUITING_TEXT) assert.doesNotMatch(content, pattern, `${page} has no text that matches ${pattern}`);
      }
    }

    await checkPages();

    currentRoster = decodePublicRoster({ ...roster, characters: [{ first_name: "Test", last_name: "Player", class: "shaman", spec: "restoration", role: "healer", rank: "raider", crew: "onyx" }] });
    await build();

    await checkPages();

    assert.match(await readFile(`${site}/dist/index.html`, "utf8"), /class="apply" href="\/apply"/u);

    const positions = questions.find(question => question.key === "position")?.choices ?? [];

    for (const slug of roleGroups.flat()) {
      const page = await readFile(`${site}/dist/roles/${slug}.html`, "utf8");
      const position = positions.find(choice => choice.value === slug);
      const link = `/apply?role=${encodeURIComponent(slug)}`;

      assert.equal(page.includes(link), position !== undefined, `${slug} has a role-specific application link only when open`);
    }

    async function pageScripts(page: string) {
      const html = await readFile(join(site, "dist", page + ".html"), "utf8");
      const scripts: string[] = [];

      for (const match of html.matchAll(/<script\b[^>]*\bsrc="(\/_astro\/[^"]+\.js)"/gu)) {
        if (match[1]) scripts.push(join(site, "dist", match[1]));
      }

      assert.ok(scripts.length > 0, `Missing scripts on ${page}`);

      return staticChunkBytes(...scripts);
    }

    const document = await pageScripts("team");
    const events = await pageScripts("events");
    const activity = await pageScripts("activity");

    for (const [page, bytes] of Object.entries({ document, events, activity })) {
      context.diagnostic(`${page} loads ${bytes.raw} bytes of JavaScript (${bytes.gzip} with gzip).`);
    }

    assert.ok(document.raw < DOCUMENT_SCRIPT_LIMIT, `the shared page script and its static imports stay under ${DOCUMENT_SCRIPT_LIMIT} bytes (got ${document.raw})`);

    assert.ok(events.raw < EVENTS_SCRIPT_LIMIT, `Events must load less than ${EVENTS_SCRIPT_LIMIT} bytes of scripts (got ${events.raw})`);
    assert.ok(activity.raw < ACTIVITY_SCRIPT_LIMIT, `Activity must load less than ${ACTIVITY_SCRIPT_LIMIT} bytes of scripts (got ${activity.raw})`);

    assert.equal(await readFile(`${site}/dist${siteCssHref}`, "utf8"), siteCss);

    for (const page of ["index.html", "team.html", "loot-system.html", "roles/tank.html", "404.html"]) {
      const html = await readFile(`${site}/dist/${page}`, "utf8");

      assert.ok(html.includes(`<link rel="stylesheet" href="${siteCssHref}">`), page);
      assert.equal(html.includes(siteCss.slice(0, 200)), false, `${page} has no inline copy of the site CSS`);
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("staticChunkBytes sums transitive static imports once and skips dynamic imports", async () => {
  const folder = await mkdtemp(join(tmpdir(), "tiger-site-chunks-"));

  try {
    await writeFile(join(folder, "entry.js"), 'import{a}from"./mid.js";import"./side.js";import{s}from"./shared.js";const text="import \\"./fake.js\\"";export function load(){return[a,s,text,import("./lazy.js")];}');
    await writeFile(join(folder, "mid.js"), 'export{s as a}from"./shared.js";import"./deep.js";');
    await writeFile(join(folder, "side.js"), 'import"./entry.js";console.log("ok");');
    await writeFile(join(folder, "shared.js"), "export const s=1;");
    await writeFile(join(folder, "deep.js"), "console.log(2);");
    await writeFile(join(folder, "lazy.js"), "x".repeat(DOCUMENT_SCRIPT_LIMIT));

    let expected = 0;

    for (const name of ["entry.js", "mid.js", "side.js", "shared.js", "deep.js"]) {
      expected += (await stat(join(folder, name))).size;
    }

    const bytes = await staticChunkBytes(join(folder, "entry.js"), join(folder, "side.js"));

    assert.equal(bytes.raw, expected);
    await writeFile(join(folder, "deep.js"), "x".repeat(DOCUMENT_SCRIPT_LIMIT));
    assert.ok((await staticChunkBytes(join(folder, "entry.js"))).raw >= DOCUMENT_SCRIPT_LIMIT);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("ready addon screenshots have both sizes", async () => {
  for (const feature of ADDON_FEATURES) {
    for (const shot of feature.shots.filter(item => item.ready)) {
      for (const suffix of ["", "-600", ...(shot.fullWidth === undefined ? [] : ["-full"])]) {
        const file = new URL(`../../public/images/addon/${shot.file}${suffix}.webp`, import.meta.url);

        assert.ok((await stat(file)).isFile(), file.pathname);
      }
    }
  }
});
