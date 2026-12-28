#!/usr/bin/env sh
# Check the saved Lua table, Go reader, authenticated Worker and Sentry envelope together.
set -eu
cd "$(dirname "$0")/../.."
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
trap 'exit 1' HUP INT TERM

# Exercise every Worker trigger, category, site and source file in both readers.
node --input-type=module - > "$scratch/labels" <<'JS'
import { CATEGORIES, SITES, TRIGGERS, SHIPPED_FILES } from "./apps/bot/src/domain/addon-diagnostics.ts";
const lists = [CATEGORIES, SITES, [...TRIGGERS], [...SHIPPED_FILES]];
for (let i = 0; i < Math.max(...lists.map(list => list.length)); i++) {
  console.log(...lists.map(list => list[i % list.length]));
}
JS

lua - "$scratch/labels" > "$scratch/save.lua" <<'LUA'
local Store = assert(dofile("addon/TigerQuartermaster/Store.lua"))
local context = "raid_tools_event@RaidTools.lua:12042"
local db = {install_id = "PRIVATE_SENTINEL"}
local evidence = {
    schema = 2, category = "secret_value", site = "cooldown_target",
    trigger = "UNIT_SPELLCAST_SUCCEEDED", combat = true, encounter = false,
    interface = 16001, build = 71139,
    stack = {"RaidTools.lua:12042", "RaidTools.lua:12484"},
    trail = {{event = "UNIT_SPELLCAST_SENT", ago = 1}},
}
for n = 1, 25 do
    if n == 11 then
        Store = assert(dofile("addon/TigerQuartermaster/Store.lua"))
        Store.clean_diagnostics(db)
    end
    Store.record_diagnostic(db, "0.14.11", "addon_action_failed", context, evidence, 1800000000 + n)
end
Store.clean_diagnostics(db)
local key = "0.14.11|" .. context
local qa = {
    seconds = 600, frames = 36000, stalls = 2, frame_max_ms = 95, events = 1200, slow_events = 3,
    slow_max_ms = 40, restricted = 0, messages_in = 10, messages_out = 100000000, memory_high_kb = 51200,
}
assert(db.diagnostic_details[key], "the detail is kept")
db.diagnostic_qa = {[key] = qa}
Store.clean_diagnostics(db)
assert(db.diagnostic_qa[key].frames == qa.frames)

local function write(value)
    if type(value) == "table" then
        io.write("{")
        for k, v in pairs(value) do
            io.write("[")
            write(k)
            io.write("]=")
            write(v)
            io.write(",")
        end
        io.write("}")
    elseif type(value) == "string" then
        io.write(string.format("%q", value))
    else
        io.write(tostring(value))
    end
end
local function save(data)
    io.write("TigerQuartermasterDB = ")
    write(data)
    io.write("\n")
end
local function copy(value)
    if type(value) ~= "table" then return value end
    local out = {}
    for k, v in pairs(value) do out[k] = copy(v) end
    return out
end
-- Each control is the saved file above with one change. The reader must send the detail without the QA, or nothing.
local function control(change)
    local file = copy(db)
    change(file)
    save(file)
end
save(db)
control(function(file) file.diagnostic_qa[key].extra = 1 end)
control(function(file) file.diagnostic_qa[key].seconds = nil end)
control(function(file) file.diagnostic_qa[key].frames = 100000001 end)
control(function(file) file.diagnostic_qa[key].frames = "36000" end)
control(function(file) file.diagnostic_details = nil end)
control(function(file) file.diagnostics_disabled = true end)
for row in io.lines(arg[1]) do
    local category, site, trigger, file = row:match("^(%S+) (%S+) (%S+) (%S+)$")
    local sample = {}
    Store.record_diagnostic(sample, "0.14.11", "addon_action_failed", context, {
        category = category, site = site, trigger = trigger, stack = {file .. ":1"},
    }, 1800000000)
    local detail = sample.diagnostic_details["0.14.11|" .. context]
    assert(detail and detail.trigger == trigger and detail.stack[1] == file .. ":1", row)
    save(sample)
end
LUA

cat > "$scratch/main.go" <<'GO'
package main

import (
    "bytes"
    "encoding/json"
    "os"

    "tigerteam.gg/qm-uploader/internal/diagnostics"
)

func main() {
    data, err := os.ReadFile(os.Args[1])
    if err != nil { panic(err) }
    for _, line := range bytes.Split(bytes.TrimSpace(data), []byte{'\n'}) {
        reports, err := diagnostics.Read(line)
        if err != nil { panic(err) }
        if err := json.NewEncoder(os.Stdout).Encode(reports); err != nil { panic(err) }
    }
}
GO
printf '{"Replace":{"cmd/qm-installer/main.go":"%s"}}\n' "$scratch/main.go" > "$scratch/overlay.json"
go -C tools/qm-uploader run -overlay="$scratch/overlay.json" -buildvcs=false ./cmd/qm-installer "$scratch/save.lua" > "$scratch/reports.json"

node --input-type=module - "$scratch/reports.json" <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openFixture, UPLOAD } from "./apps/bot/test/core/addon-fixture.ts";
import { run, runPreparedAddon } from "./apps/bot/test/run-effect.ts";
import { prepareAddonRequest } from "./apps/bot/src/addon-api.ts";
import { forwardAddonDiagnostics } from "./apps/bot/src/alert-webhook.ts";

import { parseDiagnosticsBody } from "./apps/bot/src/domain/addon-diagnostics.ts";
const [reports, ...rest] = readFileSync(process.argv[2], "utf8").trim().split("\n").map(line => JSON.parse(line));
const qa = { seconds: 600, frames: 36000, stalls: 2, frame_max_ms: 95, events: 1200, slow_events: 3, slow_max_ms: 40, restricted: 0, messages_in: 10, messages_out: 100000000, memory_high_kb: 51200 };
const controls = rest.slice(0, 6);
const samples = rest.slice(6);
for (const batch of samples) {
  assert.equal(batch.length, 1);
  assert.ok(batch[0].detail && parseDiagnosticsBody({ reports: batch }));
}
assert.equal(reports.length, 1);
assert.deepEqual(reports[0].detail?.qa, qa);
// Negative controls: a bad QA is dropped alone, a QA without a valid detail goes nowhere, and an opt-out sends nothing.
for (const batch of controls.slice(0, 4)) {
  assert.equal(batch?.length, 1);
  assert.equal(batch[0].detail?.hits, 25);
  assert.equal(batch[0].detail?.qa, undefined);
  assert.ok(parseDiagnosticsBody({ reports: batch }));
}
assert.equal(controls[4]?.length, 1);
assert.equal(controls[4][0].detail, undefined);
assert.equal(controls[5], null);
assert.equal(reports[0].detail?.encounter, false);
assert.equal(reports[0].detail?.hits, 25);
assert.equal(reports[0].detail?.sessions, 2);
assert.equal(reports[0].detail?.span, 24);
const f = await openFixture();
const installer = await f.memberInstall("m1");
const env = { DB: f.d1, JOBS: { async send() {} }, SENTRY_INCIDENTS_ENABLED: "true", SENTRY_DSN: "https://synthetic@sentry.invalid/1" };
const sent = [];
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), "https://sentry.invalid/api/1/envelope/");
  assert.doesNotMatch(init.body, /PRIVATE_SENTINEL/u);
  sent.push(JSON.parse(init.body.split("\n")[2]));
  return new Response(null, { status: 200 });
};
for (let i = 0; i < 2; i++) {
  const request = new Request("https://example.invalid/api/addon/diagnostics", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + installer.update_key },
    body: JSON.stringify({ reports, uploader: { kind: "member", version: "0.8.6" } }),
  });
  const reply = await runPreparedAddon(env, prepareAddonRequest(request, env, UPLOAD));
  assert.equal(reply?.status, 200);
  await run(env, forwardAddonDiagnostics(env));
}
f.database.close();
assert.equal(sent.length, 1);
assert.equal(sent[0].tags.addon_version, "0.14.11");
assert.deepEqual(sent[0].contexts.qa, qa);
assert.equal(JSON.stringify(sent[0].tags).includes("frames"), false);
assert.equal(sent[0].fingerprint.length, 4);
assert.deepEqual(sent[0].exception.values[0].stacktrace.frames.map(frame => frame.lineno), [12484, 12042]);
assert.match(JSON.stringify(sent[0].breadcrumbs), /UNIT_SPELLCAST_SENT/u);
import { spawnSync } from "node:child_process";
for (const [version, status] of [["0.14.11", 0], ["0.14.12", 3], [undefined, 2]]) {
  const input = JSON.stringify({ ...sent[0], tags: { ...sent[0].tags, addon_version: version } });
  const replay = spawnSync(process.execPath, ["apps/bot/scripts/qa-replay.ts"], { input, encoding: "utf8" });
  assert.equal(replay.status, status, replay.stderr);
  if (status === 0) assert.match(replay.stdout, /PASS cooldown_target/u);
}
JS
