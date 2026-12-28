#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")/../.."
if [ "$#" -eq 0 ]; then
    scratch=$(mktemp -d)
    trap 'rm -rf "$scratch"' EXIT
elif [ "$#" -eq 2 ]; then
    scratch=$1
else
    printf '%s\n' 'Usage: sh addon/test/work-orders-roundtrip.test.sh [PRIVATE_TEST_DIR WOW_CLIENT]' >&2
    exit 2
fi

node --input-type=module - "$scratch" "${2:-}" <<'JS'
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import * as Effect from "effect/Effect";
import { WorkOrderStore } from "./apps/bot/src/stores/work-order-store.ts";
import { run as runEffect, runPreparedAddon } from "./apps/bot/test/run-effect.ts";
import { prepareAddonRequest } from "./apps/bot/src/addon-api.ts";
import { craftEvent, INSTALL_ONE, NAMES, OFFICERS, openFixture, RAID_CHANNEL, RAID_START, UPLOAD } from "./apps/bot/test/core/addon-fixture.ts";

const run = promisify(execFile);
const [directory, userClient] = process.argv.slice(2);
const install = "roundtrip-install-account";
const member = "600000000000000001";
const now = userClient ? new Date().toISOString() : UPLOAD;
const fixture = await openFixture();
fixture.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Test requester', 'raider', '[]', ?)").run(member, now);
const officer = await fixture.device("officer");
const scannedAt = userClient ? Math.floor(Date.parse(now) / 1000) : RAID_START;
await fixture.data.storeEvents(officer, INSTALL_ONE, [{ ...craftEvent(1, NAMES.m1, scannedAt, {
  op: "book", profession: "tailoring",
  recipes: [{ recipe_name: "Stitch Runecloth Bag", item_name: "Runecloth Bag", item_id: 14046, recipe_id: 18405 }],
}), at: scannedAt }], now);
const { update_key } = await fixture.memberInstall(member);
const env = { DB: fixture.d1, JOBS: { send() { assert.fail("Unexpected job"); } }, DISCORD_OFFICERS_CHANNEL_ID: OFFICERS, DISCORD_RAID_CHANNEL_ID: RAID_CHANNEL };
const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const request = new Request("http://127.0.0.1" + req.url, {
      method: req.method, headers: req.headers, body: body.length ? body : undefined,
    });
    const response = await runPreparedAddon(env, prepareAddonRequest(request, env, userClient ? new Date().toISOString() : now));
    if (!response) { res.writeHead(404).end(); return; }
    res.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error(error);
    res.writeHead(500).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");

try {
  const configSource = resolve("tools/qm-uploader/internal/config/config.go");
  const overlaySource = join(directory, "config.go");
  const source = await readFile(configSource, "utf8");
  const production = 'const DefaultAPIBase = "https://tigerteam.gg"';
  assert(source.includes(production));
  await writeFile(overlaySource, source.replace(production, `const DefaultAPIBase = "http://127.0.0.1:${server.address().port}"`));
  const overlay = join(directory, "overlay.json");
  await writeFile(overlay, JSON.stringify({ Replace: { [configSource]: overlaySource } }));
  const binary = join(directory, "qm-installer");
  await run("go", ["build", "-C", "tools/qm-uploader", "-buildvcs=false", "-overlay", overlay, "-o", binary, "./cmd/qm-installer"]);

  const config = join(directory, "config", "TigerQuartermaster");
  await mkdir(config, { recursive: true, mode: 0o700 });
  if (userClient) {
    const shadowClient = join(directory, "_forever_");
    const shadowAddon = join(shadowClient, "Interface", "AddOns", "TigerQuartermaster");
    await mkdir(shadowAddon, { recursive: true });
    await writeFile(join(shadowAddon, "TigerQuartermaster.toc"), "## Interface: 16001\n");
    await symlink(join(userClient, "WTF"), join(shadowClient, "WTF"));
    await writeFile(join(config, "installer.json"), JSON.stringify({ update_key, wow_path: shadowClient }), { mode: 0o600 });
    const crafter = "600000000000000002";
    fixture.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Test crafter', 'raider', '[]', ?)").run(crafter, now);
    const requester = await fixture.memberInstall(crafter);
    const seed = await runPreparedAddon(env, prepareAddonRequest(new Request("http://127.0.0.1/api/addon/orders", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + requester.update_key },
      body: JSON.stringify({ request_key: "local-test-order", recipe: "tailoring:18405", quantity: 2, materials: "have", target_member_id: member }),
    }), env, now));
    assert.equal(seed?.status, 200);
    await writeFile(join(directory, "ready"), "Work order test backend ready\n", { mode: 0o600 });
    await once(server, "close");
  } else {
    const client = join(directory, "_forever_");
    const addon = join(client, "Interface", "AddOns", "TigerQuartermaster");
    await mkdir(addon, { recursive: true });
    await writeFile(join(addon, "TigerQuartermaster.toc"), "## Interface: 16001\n");
    const save = join(client, "WTF", "Account", "TEST", "SavedVariables", "TigerQuartermaster.lua");
    await mkdir(dirname(save), { recursive: true });
    await writeFile(save, `TigerQuartermasterDB={["install_id"]=${JSON.stringify(install)}}`);
    await writeFile(join(config, "installer.json"), JSON.stringify({ update_key, wow_path: client }), { mode: 0o600 });
    const cli = async (...args) => (await run(binary, args, { env: { ...process.env, XDG_CONFIG_HOME: dirname(config) } })).stdout;
    const pairing = join(directory, "pairing.txt");
    await writeFile(pairing, await cli("orders", "bind", install));
    const results = join(directory, "results.txt");
    const saveOrder = String.raw`    local function encode(value)
        if type(value) == "string" then return string.format("%q", value) end
        if type(value) ~= "table" then return tostring(value) end
        local fields = {}
        for key, item in pairs(value) do fields[#fields + 1] = "[" .. encode(key) .. "]=" .. encode(item) end
        return "{" .. table.concat(fields, ",") .. "}"
    end
    local save = assert(io.open(arg[1], "wb"))
    save:write("TigerQuartermasterDB=" .. encode(db))
    save:close()
    assert(command.id)`;
    const lua = join(directory, "roundtrip.lua");
    await writeFile(lua, String.raw`
local W = dofile("addon/TigerQuartermaster/WorkOrders.lua")
dofile(arg[1])
local db = TigerQuartermasterDB
local function read(path)
    local file = assert(io.open(path, "rb"))
    local text = file:read("*a")
    file:close()
    return text
end
if arg[3] == "queue" then
    assert(W.apply_import(db, read(arg[2])))
    local command = assert(W.queue(db, {op = "create", recipe = "tailoring:18405", quantity = 2, materials = "have", note = "Étoffe"}))
${saveOrder}
elseif arg[3] == "changed" then
    -- The save was restored and holds the id of a settled command with other content.
    assert(#db.orders.queue == 1)
    assert(W.apply_import(db, read(arg[2])))
    assert(#db.orders.queue == 0)
    local receipt = db.orders.receipts[1]
    assert(receipt.outcome == "refused" and receipt.reason == "command_changed", "the restored command was not refused")
    assert((receipt.order_id or "") == "", "the restored command took the order of the old one")
else
    assert(#db.orders.queue == 1)
    local text
    if arg[3] == "inbox" then
        dofile(arg[2])
        text = assert(TigerTeamInboxDB.payload)
    else
        text = read(arg[2])
    end
    assert(W.apply_import(db, text))
    assert(#db.orders.queue == 0)
    local order = assert(db.orders.snapshot.requested[1])
    assert(order.recipe_name == "Stitch Runecloth Bag" and order.note == "Étoffe" and order.quantity == 2)
    assert(order.item_id == 14046 and order.recipe_id == 18405, "the icon and the materials need the numeric ids")
    assert(type(order.item_id) == "number" and type(order.recipe_id) == "number")
    assert(order.requester_name == "Test requester" and order.target_name == "" and order.crafter_name == "", "the names of the people reach the snapshot")
    assert(order.target_member_id == "" and order.crafter_id == "", "no target and no crafter are empty text")
    assert(db.orders.receipts[1].outcome == "applied" and db.orders.receipts[1].order_id == order.order_id)
end
  `);
    await run("lua", [lua, save, pairing, "queue"]);
    await cli("sync");
    await cli("sync");
    await writeFile(results, await cli("orders", "export-string"));
    await run("lua", [lua, save, results, "confirm"]);
    const inbox = join(dirname(save), "TigerTeamInbox.lua");
    await run("lua", [lua, save, inbox, "inbox"]);
    const inboxText = await readFile(inbox, "utf8");
    assert(inboxText.includes("QMWO1~S~" + install) && !inboxText.includes("Étoffe"));
    assert.equal(await readFile(join(client, "Interface", "AddOns", "TigerTeamInbox", "TigerTeamInbox.toc"), "utf8").then((toc) => toc.includes("## LoadOnDemand: 1")), true);
    assert.equal(fixture.count("SELECT COUNT(*) AS n FROM guild_work_orders"), 1);
    assert(!((await readFile(join(addon, "CraftsData.lua"), "utf8")).includes("Étoffe")));
    console.log("PASS one Lua request reaches the Worker once and returns as a private installer receipt and as the account inbox");

    // The save is restored from a copy that still holds the settled command: the
    // same id with the same content is the same command and is not sent again.
    // The same id with other content is not the command that was settled: it is
    // refused as changed and never sent, and the addon never reads the old
    // order as its result.
    const queuedSave = await readFile(save, "utf8");
    assert(queuedSave.includes('["quantity"]=2'));
    await writeFile(save, queuedSave);
    await cli("sync");
    await cli("sync");
    assert.equal(fixture.count("SELECT COUNT(*) AS n FROM guild_work_orders"), 1, "a restored save sent a settled command again");
    await writeFile(save, queuedSave.replace('["quantity"]=2', '["quantity"]=3'));
    await cli("sync");
    await cli("sync");
    assert.equal(fixture.count("SELECT COUNT(*) AS n FROM guild_work_orders"), 1, "a command that changed under its id was sent");
    const refusal = await cli("orders", "export-string");
    assert(/~refused~command_changed~~create~rq-cmd-/.test(refusal), "the refusal that names its command is not in the results document");
    await writeFile(results, refusal);
    await run("lua", [lua, save, results, "changed"]);
    await writeFile(save, queuedSave);
    console.log("PASS a restored save never takes the result of a settled command for a command with other content");

    // The automatic path: no bind command. The save of the account names a roster
    // character that the member owns, and a sibling account names one that the
    // member does not own.
    const other = "600000000000000009";
    fixture.database.prepare("INSERT INTO members (id, display_name, rank, duties, joined_at) VALUES (?, 'Other member', 'raider', '[]', ?)").run(other, now);
    const addCharacter = fixture.database.prepare("INSERT INTO characters (id, member_id, first_name, last_name, class, spec, role, is_main) VALUES (?, ?, ?, ?, 'mage', 'frost', 'ranged', 0)");
    addCharacter.run(7001, member, "Willow", "Requester");
    addCharacter.run(7002, other, "Fern", "Other");
    const autoRoot = join(directory, "auto");
    const autoClient = join(autoRoot, "_forever_");
    const autoAddon = join(autoClient, "Interface", "AddOns", "TigerQuartermaster");
    const autoConfig = join(autoRoot, "config", "TigerQuartermaster");
    await mkdir(autoAddon, { recursive: true });
    await mkdir(autoConfig, { recursive: true, mode: 0o700 });
    await writeFile(join(autoAddon, "TigerQuartermaster.toc"), "## Interface: 16001\n");
    const identity = (name) => `["identity"]={["v"]=1,["name"]=${JSON.stringify(name)},["realm"]="Forever",["guild"]="Tiger Team",["at"]=${Math.floor(Date.now() / 1000) - 60}}`;
    const autoInstall = "roundtrip-auto-account";
    const autoSave = join(autoClient, "WTF", "Account", "AUTO", "SavedVariables", "TigerQuartermaster.lua");
    const siblingSave = join(autoClient, "WTF", "Account", "SIBLING", "SavedVariables", "TigerQuartermaster.lua");
    const siblingText = `TigerQuartermasterDB={["install_id"]="roundtrip-sibling-account",${identity("Fern")}}`;
    await mkdir(dirname(autoSave), { recursive: true });
    await mkdir(dirname(siblingSave), { recursive: true });
    await writeFile(autoSave, `TigerQuartermasterDB={["install_id"]=${JSON.stringify(autoInstall)},${identity("Willow")}}`);
    await writeFile(siblingSave, siblingText);
    const autoKey = (await fixture.memberInstall(member, "Auto PC")).update_key;
    await writeFile(join(autoConfig, "installer.json"), JSON.stringify({ update_key: autoKey, wow_path: autoClient }), { mode: 0o600 });
    const autoCli = async (...args) => (await run(binary, args, { env: { ...process.env, XDG_CONFIG_HOME: dirname(autoConfig) } })).stdout;

    // A member who made an order in Discord uses the same D1 operation as the bot.
    const discord = await runEffect(fixture.d1, Effect.flatMap(WorkOrderStore, store => store.create({
      source: "discord", key: "discord-roundtrip-0001", requesterId: member, recipe: "tailoring:18405",
      quantity: 1, materials: "none", now,
    })));
    assert.equal(discord.outcome, "created");
    const before = fixture.count("SELECT COUNT(*) AS n FROM guild_work_orders");
    const requested = String(fixture.count("SELECT COUNT(*) AS n FROM guild_work_orders WHERE requester_id = '" + member + "'"));

    await autoCli("sync");
    await autoCli("sync");
    const autoInbox = join(dirname(autoSave), "TigerTeamInbox.lua");
    const autoLua = join(directory, "auto-roundtrip.lua");
    await writeFile(autoLua, String.raw`
local W = dofile("addon/TigerQuartermaster/WorkOrders.lua")
dofile(arg[1])
local db = TigerQuartermasterDB
dofile(arg[2])
local inbox = TigerTeamInboxDB
if arg[3] == "queue" then
    assert(not (db.orders and db.orders.binding_id), "the save is not paired before the board opens")
    assert(W.pair(db, inbox.pairing, inbox.pairing_epoch))
    assert(W.apply_import(db, inbox.payload))
    assert(#db.orders.snapshot.requested == tonumber(arg[4]), "the order of Discord is in the inbox")
    local command = assert(W.queue(db, {op = "create", recipe = "tailoring:18405", quantity = 2, materials = "have", note = "game"}))
${saveOrder}
else
    assert(#db.orders.queue == 1)
    assert(W.apply_import(db, inbox.payload))
    assert(#db.orders.queue == 0)
    assert(#db.orders.snapshot.requested == tonumber(arg[4]) + 1, "the order of Discord and the order of the game share one list")
    assert(db.orders.receipts[1].outcome == "applied")
end
  `);
    await run("lua", [autoLua, autoSave, autoInbox, "queue", requested]);
    await autoCli("sync");
    await autoCli("sync");
    await autoCli("sync");
    await run("lua", [autoLua, autoSave, autoInbox, "confirm", requested]);
    assert.equal(fixture.count("SELECT COUNT(*) AS n FROM guild_work_orders"), before + 1, "the game order landed exactly once");
    await assert.rejects(readFile(join(dirname(siblingSave), "TigerTeamInbox.lua")), { code: "ENOENT" }, "the sibling account gets no inbox");
    assert.equal(await readFile(siblingSave, "utf8"), siblingText, "the sibling save is not touched");
    assert.equal(await readFile(join(autoClient, "WTF", "Account", "AUTO", "SavedVariables", "TigerTeamInbox.lua"), "utf8").then((text) => text.includes("QMWO1~B~" + autoInstall)), true);
    console.log("PASS a new member account binds itself, a Discord order reaches the inbox and a game order lands once");

    // The server revokes the key. The next pass drops the private orders of the
    // installer, ends the export, and turns the inbox into a withdrawal that the
    // addon applies when the board opens. The older copy of the inbox that the
    // game still holds cannot pair the account again.
    const olderInbox = join(directory, "older-inbox.lua");
    await writeFile(olderInbox, await readFile(autoInbox, "utf8"));
    const revoked = await runPreparedAddon(env, prepareAddonRequest(new Request("http://127.0.0.1/api/addon/install/forget", {
      method: "POST", headers: { authorization: "Bearer " + autoKey },
    }), env, now));
    assert.equal(revoked?.status, 200);
    await assert.rejects(autoCli("sync"), /401|unauthorized|key/i, "the revoked key is refused");
    await assert.rejects(autoCli("orders", "export-string"), /refused the key|ended|key/i, "a revoked key exports no orders");
    const withdrawn = await readFile(autoInbox, "utf8");
    assert(withdrawn.includes("withdrawn_epoch") && !withdrawn.includes("payload") && !withdrawn.includes("pairing") && !withdrawn.includes("Étoffe"));
    const withdrawLua = join(directory, "auto-withdraw.lua");
    await writeFile(withdrawLua, String.raw`
local W = dofile("addon/TigerQuartermaster/WorkOrders.lua")
dofile(arg[1])
local db = TigerQuartermasterDB
dofile(arg[3])
local older = TigerTeamInboxDB
dofile(arg[2])
local inbox = TigerTeamInboxDB
assert(not inbox.payload and not inbox.pairing and type(inbox.withdrawn_epoch) == "number")
assert(db.orders.binding_id and #db.orders.snapshot.requested > 0, "the account holds private orders before the withdrawal")
assert(W.withdraw(db, inbox.withdrawn_epoch))
assert(not db.orders.binding_id and not db.orders.opt_in and not db.orders.snapshot and #db.orders.queue == 0 and #db.orders.receipts == 0)
assert(db.install_id and db.identity, "the rest of the save stays")
local ok, reason = W.pair(db, older.pairing, older.pairing_epoch)
assert(not ok and reason == "stale_pairing", "the older copy of the inbox does not pair again")
assert(not W.queue(db, {op = "claim", order_id = "wo_" .. string.rep("1", 32)}))
  `);
    await run("lua", [withdrawLua, autoSave, autoInbox, olderInbox]);

    // The game was running. Its logout saves the older cache over the withdrawal.
    // The helper file of the inbox add-on is not a saved file: it still names the
    // install and its withdrawn epoch, and holds no order, key or name.
    const helperFile = join(autoClient, "Interface", "AddOns", "TigerTeamInbox", "TigerTeamInbox.lua");
    await writeFile(autoInbox, await readFile(olderInbox, "utf8"));
    const helperText = await readFile(helperFile, "utf8");
    assert(helperText.includes("TigerTeamInboxWithdrawn") && helperText.includes(JSON.stringify(autoInstall)));
    assert(!/payload|pairing|QMWO1|Willow|Étoffe/.test(helperText) && !helperText.includes(autoKey));
    const replayLua = join(directory, "auto-replay.lua");
    await writeFile(replayLua, String.raw`
local W = dofile("addon/TigerQuartermaster/WorkOrders.lua")
dofile(arg[1])
local db = TigerQuartermasterDB
dofile(arg[2])
local older = TigerTeamInboxDB
assert(older.payload and older.pairing, "the game wrote the older cache back")
dofile(arg[3])
local ended = math.max(TigerTeamInboxWithdrawn[db.install_id] or 0, TigerTeamInboxWithdrawn["*"] or 0)
assert(ended > 0 and ended >= older.pairing_epoch, "the helper withdraws the epoch of the older cache")
assert(db.orders.binding_id and #db.orders.snapshot.requested > 0, "the account still holds private orders")
assert(W.withdraw(db, ended))
assert(not db.orders.binding_id and not db.orders.snapshot and #db.orders.queue == 0)
local ok, reason = W.pair(db, older.pairing, older.pairing_epoch)
assert(not ok and reason == "stale_pairing", "the older cache does not pair again")
  `);
    await run("lua", [replayLua, autoSave, autoInbox, helperFile]);
    console.log("PASS a revoked key withdraws the private orders from the installer, the inbox and the addon");
  }
} finally {
  if (server.listening) {
    server.close();
    await once(server, "close");
  }
  fixture.database.close();
}
JS
