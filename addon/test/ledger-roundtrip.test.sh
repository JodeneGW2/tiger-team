#!/usr/bin/env sh
# The loot lists end to end: the reply of the bot -> the Go writer of the installer -> the Lua reader of the addon.
set -eu
cd "$(dirname "$0")/../.."
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
trap 'exit 1' HUP INT TERM

cat > "$scratch/bridge-main.go" <<'GO'
package main

import (
	"os"
	"time"

	"tigerteam.gg/qm-uploader/internal/ledgerdata"
)

func main() {
	raw, err := os.ReadFile(os.Args[1])
	if err != nil {
		panic(err)
	}

	_, file, err := ledgerdata.Render(raw, time.Unix(1795651200, 0))
	if err != nil {
		panic(err)
	}

	if err := os.WriteFile(os.Args[2], file, 0o600); err != nil {
		panic(err)
	}
}
GO

printf '{"Replace":{"cmd/qm-installer/main.go":"%s"}}\n' "$scratch/bridge-main.go" > "$scratch/overlay.json"
(
    cd tools/qm-uploader
    go build -overlay="$scratch/overlay.json" -buildvcs=false -o "$scratch/ledger-bridge" ./cmd/qm-installer
)

node --input-type=module - "$scratch" <<'JS'
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { DEADLINE, INSTALL_ONE, NAMES, award, given, openFixture, roster } from "./apps/bot/test/core/addon-fixture.ts";
import { prepareAddonRequest } from "./apps/bot/src/addon-api.ts";
import { runPreparedAddon } from "./apps/bot/test/run-effect.ts";

const directory = process.argv[2];
const NOW = "2026-12-09T12:00:00.000Z";
const f = await openFixture();

try {
  const officer = await f.device("officer");
  const rule = await f.night();
  const shield = { slot: "roundtrip:1", item: "Contract \"Shield\" || Ünïcode 日本語", itemId: 55_001 };
  const decided = rule.decide("ordinary", "main", ["m1", "m2"]);

  f.claim("m1", shield.item, "main");
  f.claim("m2", shield.item, "main");
  await f.store(officer, INSTALL_ONE, [roster(1, 0, [NAMES.m1, NAMES.m2]), award(2, 2400, { ...shield, order: 1, revision: f.revision(), ...decided.fields }), given(3, 2410, NAMES[decided.winner], shield)]);
  assert.equal((await f.settleAll(DEADLINE)).outcome, "settled");
  const member = await f.memberInstall("m3");
  const ledgerEnv = { DB: f.d1, JOBS: { async send() {} } };
  const response = await runPreparedAddon(ledgerEnv, prepareAddonRequest(new Request("https://tigerteam.gg/api/addon/ledger", {
    method: "GET", headers: { "CF-Connecting-IP": "203.0.113.9", authorization: "Bearer " + member.update_key },
  }), ledgerEnv, NOW));

  assert.equal(response?.status, 200);
  const body = await response.text();
  const reply = JSON.parse(body);

  assert.equal(reply.awards.length, 1);
  await writeFile(directory + "/ledger.json", body);
  await writeFile(directory + "/expect.txt", [reply.revision, reply.you, reply.awards[0].item_name, reply.awards[0].id, reply.ledgers.ordinary.length, reply.ledgers.ordinary[0].name].join("\n") + "\n");
} finally {
  f.database.close();
}
JS

"$scratch/ledger-bridge" "$scratch/ledger.json" "$scratch/LedgerData.lua"

lua - "$scratch/LedgerData.lua" "$scratch/expect.txt" <<'LUA'
local path, expect = arg[1], arg[2]
dofile(path)
local want = {}
for line in io.lines(expect) do want[#want + 1] = line end
local Ledger = assert(dofile("addon/TigerQuartermaster/Ledger.lua"))
local raw = assert(TigerQuartermasterLedgerData, "the file sets no global")
assert(raw.revision == want[1], "revision " .. tostring(raw.revision))
assert(raw.you == want[2], "you " .. tostring(raw.you))
local model = Ledger.load(raw)
assert(model.state == "ready", "state " .. tostring(model.state))
assert(#model.awards == 1 and model.awards_total == 1, "awards")
-- The server doubles each pipe, and the game shows the doubled pair as one.
assert(raw.awards[1].item_name == want[3], "item name " .. tostring(raw.awards[1].item_name))
assert(raw.awards[1].id == tonumber(want[4]), "award id " .. tostring(raw.awards[1].id))
assert(#model.ledgers.ordinary.rows == tonumber(want[5]), "ordinary rows")
assert(model.ledgers.ordinary.rows[1].name == want[6], "first name " .. tostring(model.ledgers.ordinary.rows[1].name))
assert(model.own.ordinary ~= nil, "the caller has an own row")
print("PASS the reply of the bot reaches the Lua reader through the Go writer")
LUA
