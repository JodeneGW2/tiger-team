local W = assert(dofile("addon/TigerQuartermaster/WorkOrders.lua"))
local install = "abcdefghijklmnopqrst"
local binding = string.rep("a", 32)
local other = string.rep("b", 32)
local oid = "wo_" .. string.rep("1", 32)
local db = {install_id = install}
local function pair(b) return "QMWO1\tB\t" .. install .. "\t" .. b .. "\n" end
local function result(at, body, partial)
    return "QMWO1\tS\t" .. install .. "\t" .. binding .. "\t" .. at .. "\t" .. (partial or "0") .. "\n" .. (body or "") .. "END\n"
end
local function order(scope, key)
    return table.concat({"O", scope, oid, "open", "alchemy", key or "3132", "466c61736b", "", "2", "have", "123456789012345678", "", "", "", "100"}, "\t") .. "\n"
end
local pasted_db = {install_id = install}
local pasted_pair = (pair(binding):gsub("\t", "~"))
local pasted_result = (result("10", order("available")):gsub("\t", "~"))
assert(W.apply_import(pasted_db, pasted_pair))
assert(W.apply_import(pasted_db, pasted_result))
assert(pasted_db.orders.snapshot.available[1].recipe_name == "Flask")
assert(not W.apply_import(pasted_db, pasted_pair:gsub(install, "different-install-id")))
assert(not W.apply_import(pasted_db, pasted_result:gsub("available~", "available\t")))
assert(not W.apply_import(db, pair(binding):gsub(install, "different-install-id")))
assert(W.apply_import(db, pair(binding)))
assert(W.apply_import(db, pair(binding)))
local c = assert(W.queue(db, {op = "create", recipe = "Flask", quantity = 2, materials = "have"}, 1))
assert(c.request_key and c.id and #db.orders.queue == 1)
local d = assert(W.queue(db, {op = "claim", order_id = oid}, 2))
assert(not W.queue(db, {op = "cancel", order_id = oid}, 3))
assert(W.apply_import(db, result("10", order("available"), "1")))
assert(db.orders.snapshot.partial and db.orders.snapshot.available[1].recipe_key == "12")
assert(W.apply_import(db, result("9", "")))
assert(W.apply_import(db, result("0", "")))
assert(db.orders.snapshot.refreshed_at == 10)
local receipt = table.concat({"R", c.id, "applied", "", oid, "create", W.subject(c)}, "\t") .. "\n"
assert(not W.apply_import(db, result("11", receipt .. receipt)))
assert(#db.orders.queue == 2 and db.orders.snapshot.refreshed_at == 10)
assert(not W.apply_import(db, result("11", order("mine") .. order("mine"))))
assert(not W.apply_import(db, result("11", order("mine", "c080"))))
assert(not W.apply_import(db, result("11", ""):sub(1, -2)))
assert(W.apply_import(db, result("11", receipt .. order("mine"))))
assert(#db.orders.queue == 1 and #db.orders.receipts == 1)
assert(W.apply_import(db, result("11", receipt .. order("mine"))))
assert(#db.orders.receipts == 1 and db.orders.queue[1].id == d.id)
assert(W.apply_import(db, pair(other)))
assert(#db.orders.queue == 0 and #db.orders.receipts == 1 and not db.orders.snapshot)
assert(db.orders.receipts[1].command_id == d.id and db.orders.receipts[1].outcome == "unconfirmed")
assert(not db.orders.receipts[1].order_id)
local e = assert(W.queue(db, {op = "cancel", order_id = oid}, 4))
assert(e.id ~= d.id)
assert(W.apply_import(db, pair(other)) and #db.orders.queue == 1)
for i = 1, 31 do assert(W.queue(db, {op = "create", recipe = "Flask", quantity = 1, materials = "none"}, i)) end
assert(not W.queue(db, {op = "create", recipe = "Flask", quantity = 1, materials = "none"}, 1))
local longest_id = string.rep("x", 128)
local long_id_db = {install_id = longest_id}
assert(W.apply_import(long_id_db, pair(binding):gsub(install, longest_id)))
local long_id_command = assert(W.queue(long_id_db, {op = "create", recipe = "Flask", quantity = 1, materials = "none"}))
assert(#long_id_command.id <= 120 and #long_id_command.request_key <= 120)

-- The guild character of the account, and the pairing that the inbox hands over.
local id_db = {install_id = install}
assert(W.note_identity(id_db, "Alder-Forever", "Tiger Team", 1000.9))
assert(id_db.identity.v == 1 and id_db.identity.name == "Alder" and id_db.identity.realm == "Forever"
    and id_db.identity.guild == "Tiger Team" and id_db.identity.at == 1000)
assert(not W.note_identity(id_db, "Alder-Forever", "Tiger Team", 1000 + 86399), "an unchanged record is kept for a day")
assert(W.note_identity(id_db, "Alder-Forever", "Tiger Team", 1000 + 86400) and id_db.identity.at == 87400)
assert(W.note_identity(id_db, "Birch-Forever", "Tiger Team", 87401) and id_db.identity.name == "Birch")
assert(W.note_identity(id_db, "Cedar-Mirage-Raceway", "Tiger Team", 87402) and id_db.identity.realm == "Mirage-Raceway")
assert(W.note_identity(id_db, "Dune Stone-Forever", "Tiger Team", 87403) and id_db.identity.name == "Dune Stone")
local kept = id_db.identity
for _, bad in ipairs({
    {"Dune-Forever", "Another Guild", 90000}, {"Dune-Forever", nil, 90000}, {"Dune", "Tiger Team", 90000},
    {"Du  ne-Forever", "Tiger Team", 90000}, {"Du~ne-Forever", "Tiger Team", 90000}, {"Du:ne-Forever", "Tiger Team", 90000},
    {"Dune-For ever", "Tiger Team", 90000}, {"Dune-Forever", "Tiger Team", 0}, {"Dune-Forever", "Tiger Team", "now"},
    {"-Forever", "Tiger Team", 90000}, {"Dune-", "Tiger Team", 90000}, {string.rep("a", 49) .. "-Forever", "Tiger Team", 90000},
    {"Du\nne-Forever", "Tiger Team", 90000}, {false, "Tiger Team", 90000},
}) do
    assert(not W.note_identity(id_db, bad[1], bad[2], bad[3]), tostring(bad[1]))
    assert(id_db.identity == kept)
end
assert(not W.note_identity(false, "Dune-Forever", "Tiger Team", 90000))

local pair_db = {install_id = install}
assert(not W.pair(pair_db, pair(binding):gsub("\t", "~")), "a pairing needs the character of the account")
assert(not pair_db.orders)
assert(W.note_identity(pair_db, "Alder-Forever", "Tiger Team", 1000))
assert(not W.pair(pair_db, result("10", order("available")):gsub("\t", "~")), "only a pairing line pairs")
assert(not W.pair(pair_db, (pair(binding):gsub(install, "different-install-id"):gsub("\t", "~"))), "another install")
assert(not W.pair(pair_db, "QMWO1~B~" .. install .. "~" .. binding .. "~extra\n"))
assert(not W.pair(pair_db, "QMWO1~B~" .. install .. "~" .. binding .. "\nQMWO1~B~" .. install .. "~" .. other .. "\n"))
assert(not W.pair(pair_db, 12))
assert(not pair_db.orders)
assert(W.pair(pair_db, (pair(binding):gsub("\t", "~"))))
assert(pair_db.orders.opt_in and pair_db.orders.binding_id == binding)
assert(W.apply_import(pair_db, (result("10", order("available")):gsub("\t", "~"))))

-- A queue that no epoch owned is settled when the first epoch arrives, and a
-- repeat of the same epoch keeps the queue.
local old_db = {install_id = install, orders = {v = 1, opt_in = true, receipts = {}, queue = {
    {id = "cmd-old-0001", op = "claim", order_id = oid},
}}}
assert(W.note_identity(old_db, "Alder-Forever", "Tiger Team", 1000))
assert(W.pair(old_db, (pair(binding):gsub("\t", "~"))))
assert(#old_db.orders.queue == 0 and #old_db.orders.receipts == 1)
assert(old_db.orders.receipts[1].command_id == "cmd-old-0001" and old_db.orders.receipts[1].outcome == "unconfirmed"
    and old_db.orders.receipts[1].reason == "binding_changed")
local fresh = assert(W.queue(old_db, {op = "claim", order_id = oid}))
assert(W.pair(old_db, (pair(binding):gsub("\t", "~"))) and old_db.orders.queue[1].id == fresh.id)
-- An older copy of the inbox cannot move the account back. Every refusal
-- leaves the whole table as it was.
local function line(b) return (pair(b):gsub("\t", "~")) end
local function results_of(b, at, body)
    return "QMWO1~S~" .. install .. "~" .. b .. "~" .. at .. "~0\n" .. (body or "") .. "END\n"
end
local replay = {install_id = install}
assert(W.note_identity(replay, "Alder-Forever", "Tiger Team", 1000))
assert(W.pair(replay, line(binding), 100) and replay.orders.binding_epoch == 100)
assert(W.pair(replay, line(binding), 100) and replay.orders.binding_epoch == 100, "the same pairing repeats")
assert(W.pair(replay, line(other), 200) and replay.orders.binding_id == other and replay.orders.binding_epoch == 200)
assert(W.apply_import(replay, results_of(other, "10"), {inbox = true}))
local held = assert(W.queue(replay, {op = "claim", order_id = oid}))
local before = {snapshot = replay.orders.snapshot, receipts = #replay.orders.receipts, next_id = replay.orders.next_id}
for _, case in ipairs({{100, "an older epoch"}, {200, "an equal epoch"}, {199, "a close epoch"}, {false, "no epoch"},
    {"300", "an epoch that is text"}, {300.5, "an epoch that is not whole"}, {0, "a zero epoch"}, {-5, "a negative epoch"}}) do
    local ok, reason = W.pair(replay, line(binding), case[1] or nil)
    assert(not ok and reason == "stale_pairing", case[2])
    assert(replay.orders.binding_id == other and replay.orders.binding_epoch == 200, case[2])
    assert(#replay.orders.queue == 1 and replay.orders.queue[1].id == held.id, case[2])
    assert(replay.orders.snapshot == before.snapshot and #replay.orders.receipts == before.receipts and replay.orders.next_id == before.next_id, case[2])
end
assert(not W.apply_import(replay, line(binding), {inbox = true}), "the inbox cannot pair through the import")
assert(not W.apply_import(replay, results_of(binding, "20"), {inbox = true}), "the results of the old epoch")
assert(replay.orders.binding_id == other and #replay.orders.queue == 1 and replay.orders.snapshot == before.snapshot)
local newer = assert(W.pair(replay, line(binding), 201))
assert(replay.orders.binding_id == binding and replay.orders.binding_epoch == 201 and #replay.orders.queue == 0)
-- A pasted pairing is newer than any inbox that the game loaded before it.
assert(W.apply_import(replay, line(other), {now = 500}) and replay.orders.binding_estimate == 500 and not replay.orders.binding_epoch)
assert(not W.pair(replay, line(binding), 400) and replay.orders.binding_id == other)
assert(W.pair(replay, line(binding), 501) and replay.orders.binding_id == binding)
-- An account that learned its epoch late keeps the binding it has.
local late = {install_id = install, orders = {v = 1, opt_in = true, binding_id = binding, receipts = {}, queue = {}}}
assert(W.note_identity(late, "Alder-Forever", "Tiger Team", 1000))
assert(W.pair(late, line(binding), 150) and late.orders.binding_epoch == 150)
assert(W.pair(late, line(binding), 90) and late.orders.binding_epoch == 150, "a repeat never lowers the epoch")

-- A withdrawal drops the private orders of every binding up to its epoch, and
-- nothing else. It keeps the rest of the saved file and cannot drop a newer
-- binding, so an old copy of the inbox does no harm.
local function noted_order()
    return table.concat({"O", "mine", oid, "open", "alchemy", "3132", "466c61736b", "", "2", "have", "123456789012345678", "", "", "736563726574", "100"}, "\t") .. "\n"
end
local wd = {install_id = install, keep_me = {loot = 1}}
assert(W.note_identity(wd, "Alder-Forever", "Tiger Team", 1000))
assert(W.pair(wd, line(binding), 100))
assert(W.apply_import(wd, result("10", noted_order()), {inbox = true, epoch = 100}))
assert(wd.orders.snapshot.mine[1].note == "secret")
local secret = assert(W.queue(wd, {op = "create", recipe = "Flask", quantity = 1, materials = "have", note = "private words"}))
wd.orders.receipts[1] = {command_id = "cmd-x-0001", outcome = "applied", reason = "", order_id = oid}
local intact = {binding_id = wd.orders.binding_id, queue = wd.orders.queue, snapshot = wd.orders.snapshot, receipts = wd.orders.receipts}
for _, bad in ipairs({0, -1, 1.5, "100", false, true, {}, 9007199254740992}) do
    assert(not W.withdraw(wd, bad), tostring(bad))
    assert(wd.orders.binding_id == intact.binding_id and wd.orders.queue == intact.queue and wd.orders.snapshot == intact.snapshot and wd.orders.receipts == intact.receipts, tostring(bad))
end
assert(not W.withdraw(wd, nil) and not W.withdraw(false, 100) and not W.withdraw({}, nil))
assert(not W.withdraw(wd, 99), "a withdrawal below the epoch of the binding drops nothing")
assert(wd.orders.binding_id == binding and wd.orders.snapshot == intact.snapshot and wd.orders.withdrawn_epoch == 99)
assert(W.withdraw(wd, 100))
assert(wd.orders.binding_id == nil and wd.orders.opt_in == nil and wd.orders.snapshot == nil)
assert(#wd.orders.queue == 0 and #wd.orders.receipts == 0 and wd.orders.withdrawn_epoch == 100)
assert(wd.keep_me.loot == 1 and wd.install_id == install and wd.identity.name == "Alder", "the rest of the save stays")
local refused, why = W.queue(wd, {op = "create", recipe = "Flask", quantity = 1, materials = "have"})
assert(not refused and why == "not_paired", "a withdrawn account queues nothing")
assert(not W.apply_import(wd, result("11", noted_order()), {inbox = true, epoch = 100}), "results of a withdrawn binding")
assert(not W.withdraw(wd, 100) and not W.withdraw(wd, 50), "a marker applies once")
for _, stale in ipairs({100, 99, 1, false}) do
    local ok, reason = W.pair(wd, line(binding), stale or nil)
    assert(not ok and reason == "stale_pairing", "an old pairing after a withdrawal: " .. tostring(stale))
    assert(wd.orders.binding_id == nil and #wd.orders.queue == 0)
end
assert(W.pair(wd, line(other), 101), "the next binding of the installer is not blocked")
assert(wd.orders.binding_id == other and wd.orders.binding_epoch == 101)
local newer_queue = assert(W.queue(wd, {op = "claim", order_id = oid}))
assert(not W.withdraw(wd, 100), "an old marker does not drop the newer binding")
assert(wd.orders.binding_id == other and wd.orders.queue[1].id == newer_queue.id)
assert(W.withdraw(wd, 101) and wd.orders.binding_id == nil, "the marker of the binding itself drops it")

-- A binding with no known epoch cannot be ordered against a withdrawal, so a
-- withdrawal drops it. A paste is that kind of binding until the installer
-- shows its true epoch, and the true epoch then frees the account for a
-- successor that is older than the paste.
local manual = {install_id = install}
assert(W.note_identity(manual, "Alder-Forever", "Tiger Team", 1000))
assert(W.apply_import(manual, line(binding), {now = 500}))
assert(manual.orders.binding_estimate == 500 and manual.orders.binding_epoch == nil)
local waits, wait_reason = W.pair(manual, line(other), 495)
assert(not waits and wait_reason == "stale_pairing", "before the true epoch is known, an older pairing waits")
assert(manual.orders.binding_id == binding)
assert(W.apply_import(manual, result("10", noted_order()), {inbox = true, epoch = 490}))
assert(manual.orders.binding_epoch == 490 and manual.orders.binding_estimate == nil, "the true epoch replaces the estimate")
assert(W.apply_import(manual, result("11", noted_order()), {inbox = true, epoch = 400}) and manual.orders.binding_epoch == 490, "an epoch is learned once")
assert(W.pair(manual, line(other), 495) and manual.orders.binding_id == other, "a successor above the true epoch pairs")
local unknown = {install_id = install}
assert(W.apply_import(unknown, line(binding), {now = 500}))
assert(W.queue(unknown, {op = "claim", order_id = oid}))
assert(W.withdraw(unknown, 100) and unknown.orders.binding_id == nil and #unknown.orders.queue == 0)
-- A paste always works: it needs no epoch of the installer.
assert(W.apply_import(unknown, line(other), {now = 600}) and unknown.orders.binding_id == other)

-- A save that was restored from an older copy counts its commands from the old
-- number again. The id of a new command must still differ from the id of the
-- command that the lost timeline sent and settled, so its result is never taken
-- for the new command.
local function copy(value)
    if type(value) ~= "table" then return value end
    local out = {}
    for key, item in pairs(value) do out[key] = copy(item) end
    return out
end
local timeline = {install_id = install}
assert(W.apply_import(timeline, pair(binding)))
local older_save = copy(timeline)
local lost = assert(W.queue(timeline, {op = "claim", order_id = oid}))
local lost_create = assert(W.queue(timeline, {op = "create", recipe = "Flask", quantity = 1, materials = "have"}))
local restored = copy(older_save)
local again = assert(W.queue(restored, {op = "cancel", order_id = oid}))
local again_create = assert(W.queue(restored, {op = "create", recipe = "Flask", quantity = 2, materials = "none"}))
assert(restored.orders.next_id == 2 and older_save.orders.next_id == nil, "the counter went back with the save")
assert(again.id ~= lost.id and again_create.id ~= lost_create.id, "a restored counter reused an id")
assert(again_create.request_key ~= lost_create.request_key, "a restored counter reused a request key")
assert(#again.id <= 120 and #again_create.request_key <= 120 and again.id:match("^[A-Za-z0-9:_%-]+$"))
local sent_id = again.id
assert(W.apply_import(restored, result("5", "")), "the same save keeps its ids across a reload")
assert(restored.orders.queue[1].id == sent_id, "the id is kept with the command, so a retry sends the same id")
-- A result for the lost command settles nothing of the new one.
local settled = table.concat({"R", lost.id, "applied", "", oid}, "\t") .. "\n"
assert(W.apply_import(restored, result("6", settled)))
assert(#restored.orders.queue == 2 and restored.orders.queue[1].id == sent_id, "a result of another timeline removed a new command")
-- Two commands that come one after the other differ even with the same time and the same random numbers.
local fixed_random, fixed_time = math.random, os.time
math.random, os.time = function() return 7 end, function() return 1700000000 end
local first_nonce, second_nonce = W.nonce(), W.nonce()
math.random, os.time = fixed_random, fixed_time
assert(first_nonce ~= second_nonce, "the counter of the session did not separate two nonces")

-- The snapshot with the higher revision wins, whatever the clock says. The time
-- stays for the display. An old save with no revision upgrades once.
local function revised(at, revision, body)
    return "QMWO1\tS\t" .. install .. "\t" .. binding .. "\t" .. at .. "\t0\t" .. revision .. "\n" .. (body or "") .. "END\n"
end
local rev_db = {install_id = install}
assert(W.apply_import(rev_db, pair(binding)))
assert(W.apply_import(rev_db, result("500", order("available", "3132"))), "a document with six fields still imports")
assert(rev_db.orders.snapshot.revision == nil and rev_db.orders.snapshot.refreshed_at == 500)
assert(W.apply_import(rev_db, revised("400", "1", order("available", "3133"))), "any revision replaces a snapshot with none")
assert(rev_db.orders.snapshot.revision == 1 and rev_db.orders.snapshot.refreshed_at == 400 and rev_db.orders.snapshot.available[1].recipe_key == "13")
assert(W.apply_import(rev_db, result("900", order("available", "3134"))))
assert(rev_db.orders.snapshot.revision == 1 and rev_db.orders.snapshot.available[1].recipe_key == "13", "a snapshot with no revision never replaces one that has it")
assert(W.apply_import(rev_db, revised("300", "2", order("available", "3135"))))
assert(rev_db.orders.snapshot.revision == 2 and rev_db.orders.snapshot.refreshed_at == 300 and rev_db.orders.snapshot.available[1].recipe_key == "15", "a newer revision wins when the PC clock went back")
assert(W.apply_import(rev_db, revised("999", "2", order("available", "3136"))))
assert(rev_db.orders.snapshot.available[1].recipe_key == "15", "an equal revision changes nothing")
assert(W.apply_import(rev_db, revised("999", "1", order("available", "3136"))))
assert(rev_db.orders.snapshot.revision == 2, "an older revision changes nothing")
assert(W.apply_import(rev_db, revised("0", "9", "")))
assert(rev_db.orders.snapshot.revision == 2, "a document with no refresh time carries no snapshot")
assert(not W.apply_import(rev_db, revised("999", "x", "")) and not W.apply_import(rev_db, revised("999", "-1", "")))
assert(not W.apply_import(rev_db, "QMWO1\tS\t" .. install .. "\t" .. binding .. "\t10\t0\t1\t2\nEND\n"))
assert(rev_db.orders.snapshot.revision == 2)

-- The names of the people of an order, and the result of a command that keeps
-- the kind of the command and the recipe.
local function named(scope, requester, target, crafter)
    return table.concat({"O", scope, oid, "claimed", "alchemy", "3132", "466c61736b", "", "2", "have", "123456789012345678",
        "123456789012345679", "123456789012345680", "", "100", requester, target, crafter}, "\t") .. "\n"
end
local named_db = {install_id = install}
assert(W.apply_import(named_db, pair(binding)))
local drafted = assert(W.queue(named_db, {op = "create", recipe = "Flask", quantity = 1, materials = "have", note = "private"}))
local claimed_order = assert(W.queue(named_db, {op = "release", order_id = oid}))
assert(W.apply_import(named_db, revised("10", "1", named("mine", "416c646572", "", "4269726368"))))
local mine = named_db.orders.snapshot.mine[1]
assert(mine.requester_name == "Alder" and mine.target_name == "" and mine.crafter_name == "Birch" and mine.expires_at == 100 and mine.item_name == "" and mine.profession == "alchemy" and mine.quantity == 2 and mine.materials == "have")
assert(not W.apply_import(named_db, revised("11", "2", named("mine", "4", "", ""))), "a name that is not hexadecimal text")
assert(not W.apply_import(named_db, revised("11", "2", named("mine", "c080", "", ""))), "a name that is not UTF-8")
assert(not W.apply_import(named_db, revised("11", "2", named("mine", string.rep("41", 65), "", ""))), "a name above 64 bytes")
local with_results = table.concat({"R", drafted.id, "applied", "", oid, "create", W.subject(drafted)}, "\t") .. "\n" .. table.concat({"R", claimed_order.id, "refused", "not_the_crafter", oid, "release", oid}, "\t") .. "\n"
assert(W.apply_import(named_db, revised("12", "3", with_results)))
local by_id = {}
for _, receipt in ipairs(named_db.orders.receipts) do by_id[receipt.command_id] = receipt end
assert(by_id[drafted.id].op == "create" and by_id[drafted.id].recipe == "Flask" and by_id[drafted.id].order_id == oid and by_id[drafted.id].outcome == "applied")
assert(by_id[claimed_order.id].op == "release" and by_id[claimed_order.id].order_id == oid and by_id[claimed_order.id].reason == "not_the_crafter")
assert(not by_id[drafted.id].note, "the note never goes into a result")
assert(W.apply_import(named_db, revised("13", "4", with_results)))
for _, receipt in ipairs(named_db.orders.receipts) do by_id[receipt.command_id] = receipt end
assert(by_id[drafted.id].op == "create" and by_id[drafted.id].recipe == "Flask", "a result that comes again keeps what it named")

-- Release is a command like the others.
local release_db = {install_id = install}
assert(W.apply_import(release_db, pair(binding)))
local released = assert(W.queue(release_db, {op = "release", order_id = oid}))
assert(released.op == "release" and released.order_id == oid and not released.request_key)
assert(not W.queue(release_db, {op = "claim", order_id = oid}), "one command for an order at a time")
assert(not W.queue(release_db, {op = "release", order_id = "wo_12"}))

-- The shared contract. The same fixture file is read by the Go installer tests
-- and by the Worker tests, each through its own real parser. Here it goes
-- through the real addon code.
local function json_decode(text)
    local pos = 1
    local function skip() pos = text:find("[^ \t\r\n]", pos) or #text + 1 end
    local value
    local function string_value()
        local out = {}
        pos = pos + 1
        while true do
            local c = text:sub(pos, pos)
            assert(c ~= "", "unterminated string")
            if c == '"' then pos = pos + 1; return table.concat(out) end
            if c == "\\" then
                local e = text:sub(pos + 1, pos + 1)
                local map = {['"'] = '"', ["\\"] = "\\", ["/"] = "/", b = "\b", f = "\f", n = "\n", r = "\r", t = "\t"}
                if e == "u" then
                    local code = tonumber(text:sub(pos + 2, pos + 5), 16)
                    assert(code, "bad escape")
                    if code < 128 then out[#out + 1] = string.char(code)
                    elseif code < 2048 then out[#out + 1] = string.char(192 + math.floor(code / 64), 128 + code % 64)
                    else out[#out + 1] = string.char(224 + math.floor(code / 4096), 128 + math.floor(code / 64) % 64, 128 + code % 64) end
                    pos = pos + 6
                else
                    assert(map[e], "bad escape")
                    out[#out + 1] = map[e]
                    pos = pos + 2
                end
            else
                out[#out + 1] = c
                pos = pos + 1
            end
        end
    end
    function value()
        skip()
        local c = text:sub(pos, pos)
        if c == "{" then
            local out = {}
            pos = pos + 1
            skip()
            if text:sub(pos, pos) == "}" then pos = pos + 1; return out end
            while true do
                skip()
                local key = string_value()
                skip()
                assert(text:sub(pos, pos) == ":", "expected a colon")
                pos = pos + 1
                out[key] = value()
                skip()
                local d = text:sub(pos, pos)
                pos = pos + 1
                if d == "}" then return out end
                assert(d == ",", "expected a comma")
            end
        elseif c == "[" then
            local out = {}
            pos = pos + 1
            skip()
            if text:sub(pos, pos) == "]" then pos = pos + 1; return out end
            while true do
                out[#out + 1] = value()
                skip()
                local d = text:sub(pos, pos)
                pos = pos + 1
                if d == "]" then return out end
                assert(d == ",", "expected a comma")
            end
        elseif c == '"' then return string_value()
        elseif text:sub(pos, pos + 3) == "true" then pos = pos + 4; return true
        elseif text:sub(pos, pos + 4) == "false" then pos = pos + 5; return false
        else
            local number = text:match("^-?%d+%.?%d*[eE]?[+-]?%d*", pos)
            assert(number and number ~= "", "bad value at " .. pos)
            pos = pos + #number
            return tonumber(number)
        end
    end
    local out = value()
    skip()
    assert(pos == #text + 1, "text after the value")
    return out
end
local contract_file = assert(io.open("addon/test/fixtures/work-orders-contract.json", "rb"))
local contract = json_decode(contract_file:read("*a"))
contract_file:close()
local function paired()
    local fresh = {install_id = install}
    assert(W.apply_import(fresh, pair(binding)))
    return fresh
end

for _, op in ipairs(contract.ops) do
    assert(W.queue(paired(), {op = op, order_id = oid}), "the contract op " .. op)
end
for _, op in ipairs(contract.bad_ops) do
    assert(not W.queue(paired(), {op = op, order_id = oid}), "the contract bad op " .. op)
end
for _, case in ipairs(contract.create_specs) do
    local spec = {op = "create"}
    for key, value in pairs(case.spec) do spec[key] = value end
    if spec.recipe_fill then spec.recipe, spec.recipe_fill = string.rep("r", spec.recipe_fill), nil end
    if spec.note_fill then spec.note, spec.note_fill = string.rep("n", spec.note_fill), nil end
    local ok = W.queue(paired(), spec) ~= nil
    assert(ok == case.valid, "the contract case: " .. case.name)
end
for _, state in ipairs(contract.states) do
    local doc = paired()
    local text = result("10", table.concat({"O", "available", oid, state, "alchemy", "3132", "466c61736b", "", "2", "have", "123456789012345678", "", "", "", "100"}, "\t") .. "\n")
    assert(W.apply_import(doc, text), "the contract state " .. state)
    assert(doc.orders.snapshot.available[1].state == state)
end
for _, state in ipairs(contract.bad_states) do
    local doc = paired()
    local text = result("10", table.concat({"O", "available", oid, state, "alchemy", "3132", "466c61736b", "", "2", "have", "123456789012345678", "", "", "", "100"}, "\t") .. "\n")
    assert(not W.apply_import(doc, text), "the contract bad state " .. state)
end
for _, kind in ipairs(contract.materials) do
    local doc = paired()
    assert(W.apply_import(doc, result("10", table.concat({"O", "available", oid, "open", "alchemy", "3132", "466c61736b", "", "2", kind, "123456789012345678", "", "", "", "100"}, "\t") .. "\n")), "the contract materials " .. kind)
end
for _, kind in ipairs(contract.bad_materials) do
    local doc = paired()
    assert(not W.apply_import(doc, result("10", table.concat({"O", "available", oid, "open", "alchemy", "3132", "466c61736b", "", "2", kind, "123456789012345678", "", "", "", "100"}, "\t") .. "\n")), "the contract bad materials " .. kind)
end
-- The byte limit of a document: one byte over it is refused before any parsing.
local limit_db = paired()
assert(not W.apply_import(limit_db, result("10", string.rep("x", contract.limits.wire_bytes))), "a document above the limit")
assert(limit_db.orders.snapshot == nil)
for _, case in ipairs(contract.documents) do
    local doc = paired()
    local text = case.text:gsub("{install}", install):gsub("{binding}", binding):gsub("{name65}", string.rep("41", contract.limits.name_bytes + 1))
    assert((W.apply_import(doc, text) and true or false) == case.accepted, "the contract document: " .. case.name)
    if not case.accepted then assert(doc.orders.snapshot == nil, "a refused document changed the snapshot: " .. case.name) end
end
local seven = paired()
assert(W.apply_import(seven, (contract.documents[2].text:gsub("{install}", install):gsub("{binding}", binding))))
assert(seven.orders.snapshot.revision == 3 and seven.orders.snapshot.refreshed_at == 500)
local zero = paired()
assert(W.apply_import(zero, (contract.documents[3].text:gsub("{install}", install):gsub("{binding}", binding))))
assert(zero.orders.snapshot.revision == nil, "a revision of zero is no revision")

-- The document that the Go installer writes for a fixed state.
local golden = contract.golden
local golden_db = {install_id = golden.install_id}
assert(W.apply_import(golden_db, "QMWO1\tB\t" .. golden.install_id .. "\t" .. golden.binding_id .. "\n"))
assert(W.apply_import(golden_db, golden.text))
local snapshot = golden_db.orders.snapshot
assert(snapshot.revision == golden.expect.revision and snapshot.refreshed_at == golden.expect.refreshed_at and snapshot.partial == golden.expect.partial)
for index, want in ipairs(golden.expect.receipts) do
    local got = golden_db.orders.receipts[index]
    for _, key in ipairs({"command_id", "outcome", "reason", "order_id", "op"}) do assert(got[key] == want[key], "golden receipt " .. key) end
end
for _, scope in ipairs({"mine", "available"}) do
    for index, want in ipairs(golden.expect[scope]) do
        for key, value in pairs(want) do assert(snapshot[scope][index][key] == value, "golden " .. scope .. " " .. key) end
    end
end

-- A receipt settles only the command that it names. A cached receipt of another
-- command under the same id never removes a restored command as applied.
local function sealed(id, outcome, reason, result, op, subject)
    return table.concat({"R", id, outcome, reason, result, op, subject}, "\t") .. "\n"
end
local function queued_db()
    local fresh = paired()
    local create = assert(W.queue(fresh, {op = "create", recipe = "Flask", quantity = 1, materials = "have", note = "private"}))
    local cancel = assert(W.queue(fresh, {op = "cancel", order_id = oid}))
    return fresh, create, cancel
end
local other_oid = "wo_" .. string.rep("2", 32)
do
    -- The receipt names the cancel of another order, with the id of the queued cancel.
    local fresh, _, cancel = queued_db()
    assert(W.apply_import(fresh, result("10", sealed(cancel.id, "applied", "", other_oid, "cancel", other_oid))))
    assert(#fresh.orders.queue == 1 and fresh.orders.queue[1].op == "create", "the cancel leaves the queue with its settlement")
    local got = fresh.orders.receipts[1]
    assert(got.command_id == cancel.id and got.outcome == "unconfirmed" and got.reason == "command_changed" and got.op == "cancel" and got.order_id == "")
end
do
    -- Another op under the same id, and a request key that is not the one of the command.
    local fresh, create, cancel = queued_db()
    assert(W.apply_import(fresh, result("10", sealed(cancel.id, "applied", "", oid, "claim", oid) .. sealed(create.id, "applied", "", oid, "create", "rq-someone-else-0001"))))
    assert(#fresh.orders.queue == 0)
    for _, got in ipairs(fresh.orders.receipts) do assert(got.outcome == "unconfirmed" and got.reason == "command_changed") end
end
do
    -- The receipt of an older installer names nothing, so it cannot be proved: unconfirmed.
    local fresh, create = queued_db()
    assert(W.apply_import(fresh, result("10", table.concat({"R", create.id, "applied", "", oid}, "\t") .. "\n")))
    local got = fresh.orders.receipts[1]
    assert(got.command_id == create.id and got.outcome == "unconfirmed" and got.reason == "command_changed")
    assert(#fresh.orders.queue == 1)
end
do
    -- The receipt that names its command settles it, with the result of the server.
    local fresh, create, cancel = queued_db()
    assert(W.apply_import(fresh, result("10", sealed(create.id, "applied", "", other_oid, "create", W.subject(create)) .. sealed(cancel.id, "refused", "wrong_state", oid, "cancel", oid))))
    assert(#fresh.orders.queue == 0)
    local by = {}
    for _, got in ipairs(fresh.orders.receipts) do by[got.command_id] = got end
    assert(by[create.id].outcome == "applied" and by[create.id].order_id == other_oid and by[create.id].op == "create" and by[create.id].recipe == "Flask")
    assert(by[cancel.id].outcome == "refused" and by[cancel.id].reason == "wrong_state")
end
do
    -- A receipt of a command that is not queued is kept as the installer wrote it, with its op.
    local fresh = paired()
    assert(W.apply_import(fresh, result("10", sealed("cmd-gone-0001", "applied", "", oid, "claim", oid))))
    assert(fresh.orders.receipts[1].outcome == "applied" and fresh.orders.receipts[1].op == "claim")
    assert(not W.apply_import(fresh, result("11", sealed("cmd-gone-0002", "applied", "", oid, "trade", oid))), "an op that the contract does not know")
    assert(not W.apply_import(fresh, result("11", sealed("cmd-gone-0002", "applied", "", oid, "claim", "bad subject"))), "a subject that is not a token")
    assert(not W.apply_import(fresh, result("11", table.concat({"R", "cmd-gone-0002", "applied", "", oid, "claim"}, "\t") .. "\n")), "six columns")
end

-- The item id and the recipe id of an order are numbers, or nil when the order has none.
local function with_ids(item_id, recipe_id, columns)
    local row = {"O", "mine", oid, "open", "alchemy", "3132", "466c61736b", "", "2", "have", "123456789012345678", "", "", "", "100", "", "", ""}
    if columns ~= 18 then row[19], row[20] = item_id, recipe_id end
    return table.concat(row, "\t") .. "\n"
end
do
    local fresh = paired()
    assert(W.apply_import(fresh, result("10", with_ids("14046", "18405"))))
    local got = fresh.orders.snapshot.mine[1]
    assert(got.item_id == 14046 and got.recipe_id == 18405)
    assert(type(got.item_id) == "number" and type(got.recipe_id) == "number")
    assert(got.target_member_id == "" and got.requester_name == "" and got.crafter_name == "")
    assert(W.apply_import(fresh, result("11", with_ids("", "18405"))))
    got = fresh.orders.snapshot.mine[1]
    assert(got.item_id == nil and got.recipe_id == 18405)
    assert(W.apply_import(fresh, result("12", with_ids("", ""))))
    got = fresh.orders.snapshot.mine[1]
    assert(got.item_id == nil and got.recipe_id == nil)
    assert(W.apply_import(fresh, result("13", with_ids(nil, nil, 18))))
    got = fresh.orders.snapshot.mine[1]
    assert(got.item_id == nil and got.recipe_id == nil, "a document of the earlier installer has no ids")
    for _, bad in ipairs({"0", "-1", "01", "1.5", "x", "2147483648", "12345678901"}) do
        assert(not W.apply_import(fresh, result("14", with_ids(bad, ""))), "an item id of " .. bad)
        assert(not W.apply_import(fresh, result("14", with_ids("", bad))), "a recipe id of " .. bad)
    end
    assert(not W.apply_import(fresh, result("14", (with_ids("1", "2"):gsub("\n$", "\t5\n")))), "an order of 21 columns")
end

print("PASS work orders imports and outbox")

-- A create receipt names the request content, and a result decided here survives a second import.
do
    local db = {install_id = install}
    assert(W.apply_import(db, pair(binding)))
    local create = assert(W.queue(db, {op = "create", recipe = "Flask", quantity = 1, materials = "have"}))
    local subject = W.subject(create)
    assert(subject:match("^" .. create.request_key:gsub("%-", "%%-") .. ":%x%x%x%x%x%x%x%x$"), "the subject carries the content hash")
    create.quantity = 20
    assert(W.subject(create) ~= subject, "a changed quantity changes the subject")
    local cached = table.concat({"R", create.id, "applied", "", oid, "create", subject}, "\t") .. "\n"
    assert(W.apply_import(db, revised("20", "1", cached)))
    assert(#db.orders.queue == 0)
    local r = db.orders.receipts[#db.orders.receipts]
    assert(r.command_id == create.id and r.outcome == "unconfirmed" and r.reason == "command_changed", "a cached receipt for other content never confirms the changed request")
    assert(W.apply_import(db, revised("21", "2", cached)))
    r = db.orders.receipts[#db.orders.receipts]
    assert(r.outcome == "unconfirmed" and r.reason == "command_changed", "a second import keeps the local result")

    local cancel = assert(W.queue(db, {op = "cancel", order_id = oid}))
    local legacy = table.concat({"R", cancel.id, "applied", "", oid}, "\t") .. "\n"
    assert(W.apply_import(db, revised("22", "3", legacy)))
    assert(W.apply_import(db, revised("23", "4", legacy)))
    for _, x in ipairs(db.orders.receipts) do
        if x.command_id == cancel.id then assert(x.outcome == "unconfirmed" and x.reason == "command_changed", "a legacy receipt imported twice stays unconfirmed") end
    end

    db.orders.queue[#db.orders.queue + 1] = true
    local ok = pcall(W.queue, db, {op = "claim", order_id = oid})
    assert(ok, "a damaged queue entry does not break queueing")
end
print("PASS receipt content and second import")

do
    local pdb = {install_id = install}
    local spec = {op = "create", recipe = "tailoring:Bag", quantity = 2, materials = "partial", target_member_id = "", note = "mail it"}
    local function with(change)
        local copy = {}
        for k, v in pairs(spec) do copy[k] = v end
        for k, v in pairs(change) do copy[k] = v end
        return copy
    end
    local entry = assert(W.pend(pdb, spec, 1000))
    assert(entry.recipe == "tailoring:Bag" and entry.at == 1000 and W.pending_count(pdb, 1000) == 1)
    for _, bad in ipairs({
        {recipe = ""}, {recipe = 7}, {quantity = 0}, {quantity = 21}, {quantity = 1.5}, {quantity = "2"},
        {materials = "all"}, {target_member_id = "12"}, {note = string.rep("x", 201)}, {op = "claim"},
    }) do
        local refused, reason = W.pend(pdb, with(bad), 1000)
        assert(not refused and reason == "invalid_command", "a request that a create would refuse is not saved")
    end
    assert(W.pending_count(pdb, 1000) == 1)

    assert(W.pend(pdb, spec, 1001) and W.pend(pdb, spec, 1002))
    local full, why = W.pend(pdb, spec, 1003)
    assert(not full and why == "pending_full" and W.pending_count(pdb, 1003) == W.MAX_PENDING, "the list holds a few entries")

    local later = 1000 + W.PENDING_TTL
    assert(W.pending_count(pdb, later - 1) == 3, "an entry waits for seven days")
    assert(W.pending_count(pdb, later) == 2, "the oldest entry expires after seven days")
    assert(W.pending_count(pdb, later + 100) == 0, "every entry expires")
    assert(W.pend(pdb, spec, later + 200), "an expired list has room again")

    pdb.orders.pending = {entry, "damaged", {recipe = {}, quantity = 1, materials = "have", at = 1}, {recipe = "x", quantity = 1, materials = "have", at = "now"},
        {op = "cancel", order_id = "wo_" .. string.rep("b", 32), recipe = "x", quantity = 1, materials = "have", at = 1000},
        {recipe = "no op", quantity = 1, materials = "have", at = 1000}}
    assert(W.pending_count(pdb, 1001) == 1, "a damaged entry, or one that is not a create, is removed")
    pdb.orders.pending = {{op = "create", recipe = "tailoring:Bag", quantity = 1, materials = "have", at = 1000, extra = string.rep("x", 5000)}}
    assert(W.pending_count(pdb, 1001) == 1 and pdb.orders.pending[1].extra == nil, "only the known fields are kept")
    pdb.orders.pending = {entry}
    assert(W.pending_count(pdb, 0) == 0 and #pdb.orders.pending == 1, "without a clock nothing is pruned or changed")
    assert(W.pending_count(pdb, 1001) == 1)
    pdb.orders.pending = {{op = "create", recipe = "tailoring:Bag", quantity = 1, materials = "have", at = 5000}}
    assert(W.pending_count(pdb, 1000) == 1 and pdb.orders.pending[1].at == 1000, "a time in the future is set back to now")

    -- Nothing queues before a pairing.
    assert(W.flush_pending(pdb, 1000) == 0 and #pdb.orders.queue == 0 and W.pending_count(pdb, 1000) == 1)
    assert(W.apply_import(pdb, pair(binding)))
    local refused, reason = W.pend(pdb, spec, 1000)
    assert(not refused and reason == "paired", "a linked account queues at once")

    -- A pairing queues each request one time.
    assert(W.flush_pending(pdb, 1000) == 1 and #pdb.orders.queue == 1 and pdb.orders.pending == nil)
    local queued = pdb.orders.queue[1]
    assert(queued.op == "create" and queued.recipe == "tailoring:Bag" and queued.id:find(binding, 1, true) and queued.request_key)
    assert(W.flush_pending(pdb, 1000) == 0 and #pdb.orders.queue == 1, "a second flush queues nothing")

    -- A full queue keeps the rest, and a damaged entry is dropped.
    local qdb = {install_id = install}
    assert(W.apply_import(qdb, pair(binding)))
    for i = 1, 31 do assert(W.queue(qdb, {op = "create", recipe = "a" .. i, quantity = 1, materials = "have"})) end
    assert(W.pend(qdb, spec, 1) == nil, "the entry was not saved on a paired account")
    qdb.orders.pending = {{op = "create", recipe = "r1", quantity = 1, materials = "have", target_member_id = "", note = "", at = 1},
        {op = "create", recipe = "r2", quantity = 1, materials = "have", target_member_id = "", note = "", at = 1}}
    assert(W.flush_pending(qdb, 2) == 1 and #qdb.orders.queue == 32 and #qdb.orders.pending == 1 and qdb.orders.pending[1].recipe == "r2")
    assert(W.flush_pending(qdb, 2) == 0 and #qdb.orders.pending == 1, "a full queue waits")

    -- A withdrawal keeps what waits: a saved request belongs to no binding.
    -- A withdrawal and a newer pairing in the same read still send it.
    local wdb = {install_id = install}
    assert(W.pend(wdb, spec, 1000))
    assert(W.withdraw(wdb, 100) and W.pending_count(wdb, 1000) == 1)
    assert(W.apply_import(wdb, pair(string.rep("c", 32)), {inbox = true, pairing = true, epoch = 200}))
    assert(W.flush_pending(wdb, 1000) == 1 and #wdb.orders.queue == 1)

    -- A pairing that replaces another binding drops what waits.
    local rdb = {install_id = install}
    assert(W.apply_import(rdb, pair(binding), {inbox = true, pairing = true, epoch = 100}))
    rdb.orders.pending = {{op = "create", recipe = "r1", quantity = 1, materials = "have", target_member_id = "", note = "", at = 1000}}
    assert(W.apply_import(rdb, pair(string.rep("d", 32)), {inbox = true, pairing = true, epoch = 300}))
    assert(rdb.orders.pending == nil and W.flush_pending(rdb, 1000) == 0, "a request is not sent under a link that it was not made for")

    -- Without a clock nothing is queued.
    local cdb = {install_id = install}
    assert(W.pend(cdb, spec, 1000))
    assert(W.apply_import(cdb, pair(binding)))
    assert(W.flush_pending(cdb, 0) == 0 and #cdb.orders.queue == 0)
end
print("PASS pending requests")
