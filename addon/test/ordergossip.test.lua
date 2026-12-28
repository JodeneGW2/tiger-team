-- Work Orders board gossip: pure state, no game API.
local root = arg[1] or "addon/TigerQuartermaster"
local W = assert(dofile(root .. "/WorkOrders.lua"))
local passed = 0
local function test(name, fn)
    local ok, err = pcall(fn)
    if not ok then error("FAIL " .. name .. ": " .. tostring(err), 0) end
    passed = passed + 1
    print("PASS " .. name)
end
local function equal(a, b, msg) assert(a == b, (msg or "") .. " expected " .. tostring(b) .. " got " .. tostring(a)) end

local install = "abcdefghijklmnopqrst"
local binding = string.rep("a", 32)
local function id(n) return "wo_" .. string.rep(string.format("%x", n), 32) end
local function row(n, extra)
    local r = {order_id = id(n), state = "open", profession = "alchemy", recipe_key = "k", recipe_name = "Flask " .. n, item_name = "Flask item",
        quantity = 2, materials = "have", requester_id = "123456789012345678", target_member_id = "", crafter_id = "", note = "SECRET NOTE",
        expires_at = 5000, requester_name = "Requester", target_name = "", crafter_name = "", item_id = 13510, recipe_id = 17636}
    for k, v in pairs(extra or {}) do r[k] = v end
    return r
end
local function account(revision, rows)
    return {install_id = install, orders = {v = 1, opt_in = true, binding_id = binding, queue = {}, receipts = {},
        snapshot = {refreshed_at = 10, revision = revision, partial = false, available = rows or {}, mine = {}, requested = {}}}}
end
local alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
local function decode(text)
    local out, bits, count = {}, 0, 0
    for ch in text:gmatch(".") do
        bits, count = bits * 64 + (alphabet:find(ch, 1, true) - 1), count + 6
        if count >= 8 then
            count = count - 8
            local byte = math.floor(bits / 2 ^ count)
            out[#out + 1] = string.char(byte)
            bits = bits - byte * 2 ^ count
        end
    end
    return table.concat(out)
end
-- The text that a list of messages carries: plain bodies as they are, transfer chunks decoded.
local function wire_text(messages)
    local parts, chunks = {}, {}
    for _, m in ipairs(messages) do
        parts[#parts + 1] = m.body
        local chunk = m.body:match("^W1|B|%x+|%d+|%d+|(.+)$")
        if chunk then chunks[#chunks + 1] = chunk end
    end
    if #chunks > 0 then parts[#parts + 1] = decode(table.concat(chunks)) end
    return table.concat(parts, "\n")
end
local function peer_gossip() return W.gossip_new({random = function() return 3 end}) end

-- Two members that talk through a list of delivered messages.
local sent = {}
local function sender(body, peer)
    sent[#sent + 1] = {body = body, peer = peer, channel = peer and "WHISPER" or "GUILD"}
    return true
end
local function flush(db, g, clock)
    local out, start = {}, clock
    for _ = 1, 400 do
        sent = {}
        W.gossip_tick(db, g, clock, true, false, sender)
        clock = clock + 1
        if #sent == 0 and #g.outbox == 0 and clock > start + 15 then break end
        for _, m in ipairs(sent) do out[#out + 1] = m end
    end
    return out, clock
end
local function kind(messages, k)
    local out = {}
    for _, m in ipairs(messages) do if m.body:match("^W1|" .. k .. "|") then out[#out + 1] = m end end
    return out
end
local function deliver(messages, db, g, clock, from_peer, from_name, to_key)
    local changed = false
    for _, m in ipairs(messages) do
        if (m.peer == nil or m.peer == to_key) and W.gossip_receive(db, g, clock, 100, m.body, m.channel, from_peer, from_name) then changed = true end
    end
    return changed
end

test("the prefix, the wire and the length limits", function()
    equal(W.PREFIX, "TigerQMWO")
    assert(#W.PREFIX <= 16)
    local db, g = account(5, {row(1)}), peer_gossip()
    W.gossip_announce_soon(g, 0, 0)
    local out = flush(db, g, 0)
    equal(#out, 1)
    equal(out[1].body, "W1|A|5")
    equal(out[1].channel, "GUILD")
    for i = 1, 20 do db.orders.snapshot.available[i] = row(i, {recipe_name = string.rep("x", 200), item_name = string.rep("y", 200), requester_name = string.rep("z", 64)}) end
    equal(W.gossip_receive(db, g, 100, 100, "W1|Q|1", "WHISPER", "peer", "Peer"), false)
    local out2 = flush(db, g, 100)
    assert(#out2 > 1 and #out2 <= W.GOSSIP_LIMITS.max_chunks, "chunked: " .. #out2)
    for _, m in ipairs(out2) do assert(#W.PREFIX + 1 + #m.body <= 255, "message over 255 bytes") end
end)

test("the guild board reports only omitted public orders as partial", function()
    for _, count in ipairs({20, 25}) do
        local rows = {}
        for i = 1, count do rows[i] = row(i, {order_id = string.format("wo_%032x", i)}) end
        rows[#rows + 1] = row(1, {target_member_id = string.rep("9", 18)})
        rows[#rows + 1] = row(2, {expires_at = 90})
        local holder, hg = account(7, rows), peer_gossip()
        local mine, mg = account(3, {}), peer_gossip()
        mg.request = {peer = "holder", deadline = 60}
        W.gossip_receive(holder, hg, 10, 100, "W1|Q|3", "WHISPER", "mine", "Mine")
        assert(deliver(kind(flush(holder, hg, 10), "B"), mine, mg, 40, "holder", "Holder", "mine"))
        equal(#mg.board.orders, 20)
        equal(mg.board.partial, count > 20)
    end
end)

test("a lower revision requests, the holder serves open guild orders, and the receiver shows them from guild", function()
    local holder, hg = account(7, {row(1), row(2, {state = "claimed"}), row(3, {target_member_id = string.rep("9", 18)})}), peer_gossip()
    local mine, mg = account(3, {}), peer_gossip()
    W.gossip_announce_soon(hg, 0, 0)
    local announce = flush(holder, hg, 0)
    assert(deliver(announce, mine, mg, 10, "holder", "Holder") == false)
    local requests = kind(flush(mine, mg, 10), "Q")
    equal(#requests, 1)
    equal(requests[1].body, "W1|Q|3")
    equal(requests[1].peer, "holder")
    deliver(requests, holder, hg, 20, "mine", "Mine", "holder")
    local transfer = kind(flush(holder, hg, 20), "B")
    assert(#transfer >= 1)
    for _, m in ipairs(transfer) do equal(m.peer, "mine") end
    assert(deliver(transfer, mine, mg, 40, "holder", "Holder", "mine"))
    equal(mg.board.revision, 7)
    equal(#mg.board.orders, 1, "only the open guild order")
    equal(mg.board.orders[1].order_id, id(1))
    equal(mg.board.orders[1].note, "")
    equal(mg.board.orders[1].recipe_name, "Flask 1")
    local view = W.gossip_view(mine, mg, 40)
    assert(view.from_guild and view.revision == 7 and #view.available == 1)
    assert(mine.orders.snapshot.revision == 3 and #mine.orders.snapshot.available == 0, "the saved snapshot stays")
    equal(#mine.orders.queue, 0, "gossip never queues a command")
end)

test("the own inbox wins a tie and a lower revision, the guild wins only a higher one, and a snapshot without revision is never replaced", function()
    local db, g = account(5, {row(1)}), peer_gossip()
    local function board(revision) return {revision = revision, partial = false, orders = {row(9)}} end
    g.board = board(5)
    equal(W.gossip_view(db, g, 0), db.orders.snapshot, "tie: own")
    g.board = board(4)
    equal(W.gossip_view(db, g, 0), db.orders.snapshot, "lower: own")
    local snapshot = db.orders.snapshot
    g.board = board(6)
    local view = W.gossip_view(db, g, 0)
    assert(view.from_guild and view.available[1].order_id == id(9), "higher: guild")
    equal(db.orders.snapshot, snapshot)
    equal(snapshot.revision, 5)
    equal(#db.orders.queue, 0)
    equal(#db.orders.receipts, 0)
    db.orders.snapshot.revision = 6
    equal(W.gossip_view(db, g, 0), db.orders.snapshot, "the next inbox of an equal revision wins")
    db.orders.snapshot.revision = nil
    g.board = board(99)
    equal(W.gossip_view(db, g, 0), db.orders.snapshot, "no revision cannot be compared")
    db.orders.snapshot = nil
    assert(W.gossip_view(db, g, 0).from_guild, "no snapshot shows the guild board")
    db.orders.binding_id = nil
    equal(W.gossip_view(db, g, 0), nil, "an account that is not linked shows nothing")
end)

test("available count follows the current guild board and returns to the saved board on expiry", function()
    local db, g = account(5, {row(1), row(2), row(3), row(4)}), peer_gossip()
    g.board = {revision = 6, orders = {row(8), row(9)}, received_at = 10}
    equal(W.gossip_available_count(db, g, 11), 2, "newer guild board")
    equal(W.gossip_available_count(db, g, 1810), 4, "expired guild board")
    db.orders.binding_id = nil
    equal(W.gossip_available_count(db, g, 1811), 0, "unlinked account")
end)

test("an accepted transfer needs a higher revision than the held board, and a second equal one changes nothing", function()
    local holder, hg = account(7, {row(1)}), peer_gossip()
    local mine, mg = account(3, {}), peer_gossip()
    local function sync(clock)
        mg.request = {peer = "holder", deadline = clock + 60}
        W.gossip_receive(holder, hg, clock, 100, "W1|Q|3", "WHISPER", "mine", "Mine")
        local transfer = kind(flush(holder, hg, clock), "B")
        return deliver(transfer, mine, mg, clock + 5, "holder", "Holder", "mine")
    end
    assert(sync(100))
    hg.served = {}
    equal(sync(200), false, "an equal revision is not newer")
end)

test("announces and transfers are rate limited", function()
    local db, g = account(5, {row(1)}), peer_gossip()
    W.gossip_announce_soon(g, 0, 0)
    local first, clock = flush(db, g, 0)
    equal(#first, 1)
    W.gossip_announce_soon(g, clock, 0)
    equal(#flush(db, g, clock + 1), 0, "a second announce inside 60 s waits")
    local later = flush(db, g, 61)
    equal(#later, 1, "and goes at 60 s")
    -- A peer that announces twice inside 60 s is heard once.
    local mine, mg = account(1, {}), peer_gossip()
    assert(not W.gossip_receive(mine, mg, 100, 100, "W1|A|9", "GUILD", "holder", "Holder"))
    equal(#mg.outbox, 1)
    mg.outbox, mg.request = {}, nil
    W.gossip_receive(mine, mg, 130, 100, "W1|A|10", "GUILD", "holder", "Holder")
    equal(#mg.outbox, 0, "the second announce of the same sender inside 60 s is ignored")
    W.gossip_receive(mine, mg, 161, 100, "W1|A|10", "GUILD", "holder", "Holder")
    equal(#mg.outbox, 1)
    -- One transfer per requester in 30 s.
    local holder, hg = account(7, {row(1)}), peer_gossip()
    W.gossip_receive(holder, hg, 100, 100, "W1|Q|1", "WHISPER", "mine", "Mine")
    local count = #hg.outbox
    assert(count > 0)
    W.gossip_receive(holder, hg, 110, 100, "W1|Q|1", "WHISPER", "mine", "Mine")
    equal(#hg.outbox, count, "a duplicate request inside 30 s is ignored")
    W.gossip_receive(holder, hg, 131, 100, "W1|Q|1", "WHISPER", "mine", "Mine")
    equal(#hg.outbox, count * 2, "and served again later")
    W.gossip_receive(holder, hg, 200, 100, "W1|Q|7", "WHISPER", "other", "Other")
    equal(#hg.outbox, count * 2, "a requester that holds the same revision gets nothing")
    -- Sends keep a gap, and a throttle waits.
    local out_db, og = account(5, {row(1)}), peer_gossip()
    og.outbox = {{body = "W1|A|5"}, {body = "W1|A|5"}}
    local n = 0
    W.gossip_tick(out_db, og, 1000, true, false, function() n = n + 1 return true end)
    W.gossip_tick(out_db, og, 1000.1, true, false, function() n = n + 1 return true end)
    equal(n, 1)
    W.gossip_tick(out_db, og, 1001, true, false, function() n = n + 1 return false, "throttled" end)
    equal(#og.outbox, 1, "a throttled message stays")
    equal(og.next_send, 1011)
    W.gossip_tick(out_db, og, 1012, true, true, function() n = n + 1 return true end)
    equal(n, 2, "a blocked tick sends nothing")
end)

test("the login announce waits for the roster, and a holder answers a hello once", function()
    local db, g = account(5, {row(1)}), peer_gossip()
    W.gossip_tick(db, g, 0, false, false, sender)
    equal(#g.outbox, 0)
    local out = flush(db, g, 0)
    equal(#out, 1, "one login announce")
    equal(out[1].body, "W1|A|5")
    -- A hello (revision 0) schedules one answer after a delay; an equal announce cancels it.
    W.gossip_receive(db, g, 1000, 100, "W1|A|0", "GUILD", "newcomer", "Newcomer")
    assert(g.reannounce_due and g.reannounce_due > 1000)
    W.gossip_receive(db, g, 1001, 100, "W1|A|5", "GUILD", "other", "Other")
    equal(g.reannounce_due, nil)
    W.gossip_receive(db, g, 1002, 100, "W1|A|0", "GUILD", "newcomer2", "Newcomer")
    local answer = flush(db, g, 1010)
    equal(#answer, 1)
    equal(answer[1].body, "W1|A|5")
    -- A member with no board says hello with revision 0.
    local empty, eg = account(0, {}), peer_gossip()
    empty.orders.snapshot = nil
    equal(flush(empty, eg, 0)[1].body, "W1|A|0")
end)

test("a transfer is read only when asked for, from the member asked, and bad parts end it", function()
    local holder, hg = account(7, {row(1)}), peer_gossip()
    W.gossip_receive(holder, hg, 100, 100, "W1|Q|1", "WHISPER", "mine", "Mine")
    local transfer = kind(flush(holder, hg, 100), "B")
    local mine, mg = account(3, {}), peer_gossip()
    equal(deliver(transfer, mine, mg, 110, "holder", "Holder", "mine"), false, "unsolicited")
    mg.request = {peer = "someone", deadline = 500}
    equal(deliver(transfer, mine, mg, 110, "holder", "Holder", "mine"), false, "from another member")
    mg.request = {peer = "holder", deadline = 105}
    equal(deliver(transfer, mine, mg, 110, "holder", "Holder", "mine"), false, "too late")
    mg.request = {peer = "holder", deadline = 500}
    -- One damaged chunk drops the whole board.
    local broken = {}
    for i, m in ipairs(transfer) do broken[i] = {body = m.body, peer = m.peer, channel = m.channel} end
    local last = broken[#broken]
    last.body = last.body:sub(1, -2) .. (last.body:sub(-1) == "A" and "B" or "A")
    local ok = deliver(broken, mine, mg, 110, "holder", "Holder", "mine")
    equal(ok, false)
    equal(mg.board, nil)
    equal(mg.request, nil, "the request ends")
end)

test("a malformed message is dropped, for every rule", function()
    local db, g = account(5, {row(1)}), peer_gossip()
    local function dropped(body, channel, name, why)
        g.outbox, g.request, g.peers = {}, nil, {}
        local before = next(g.notices)
        local changed = W.gossip_receive(db, g, 100, 100, body, channel or "GUILD", "p", name or "Peer")
        assert(not changed and #g.outbox == 0 and g.request == nil and next(g.notices) == before, "not dropped: " .. why)
    end
    dropped("W2|A|9", nil, nil, "bad version")
    dropped("W1|Z|9", nil, nil, "unknown kind")
    dropped("W1|A|9.5", nil, nil, "non-integer revision")
    dropped("W1|A|-1", nil, nil, "negative revision")
    dropped("W1|A|09", nil, nil, "leading zero")
    dropped("W1|A|4294967296", nil, nil, "revision too large")
    dropped("W1|A|", nil, nil, "empty revision")
    dropped("W1|A|9|x", nil, nil, "extra field")
    dropped("W1|A|9", "WHISPER", nil, "announce on a whisper")
    dropped("W1|Q|1", "GUILD", nil, "request on the guild channel")
    dropped("W1|N|" .. id(1) .. "|claim|Peer|1-ab", "WHISPER", nil, "notice on a whisper")
    dropped("W1|A|9" .. string.rep("1", 300), nil, nil, "too long")
    dropped("W1|A|9\1", nil, nil, "control byte")
    dropped(nil, nil, nil, "not text")
    dropped("W1|N|" .. id(1) .. "|steal|Peer|1-ab", nil, nil, "unknown action")
    dropped("W1|N|wo_12|claim|Peer|1-ab", nil, nil, "short order id")
    dropped("W1|N|wo_" .. string.rep("G", 32) .. "|claim|Peer|1-ab", nil, nil, "order id charset")
    dropped("W1|N|" .. id(1) .. "|claim|Peer|1-ab", nil, "Other", "actor is not the sender")
    dropped("W1|N|" .. id(1) .. "|claim|Pe er|1-ab", nil, "Pe er", "actor with a space")
    dropped("W1|N|" .. id(1) .. "|claim|Pe~er|1-ab", nil, "Pe~er", "actor with a tilde")
    dropped("W1|N|" .. id(1) .. "|claim|Peer-Realm|1-ab", nil, "Peer-Realm", "actor with a realm")
    dropped("W1|N|" .. id(1) .. "|claim|" .. string.rep("a", 49) .. "|1-ab", nil, string.rep("a", 49), "actor too long")
    dropped("W1|N|" .. id(1) .. "|claim|Peer|ab", nil, nil, "bad key")
    dropped("W1|N|" .. id(1) .. "|claim|Peer|1-" .. string.rep("a", 40), nil, nil, "key too long")
    dropped("W1|N|" .. id(1) .. "|claim|Peer|1-ab|x", nil, nil, "extra field")
    dropped("W1|N|" .. id(9) .. "|claim|Peer|1-ab", nil, nil, "unknown order id")
    dropped("W1|B|zz|1|1|AAAA", "WHISPER", nil, "bad transfer id")
    dropped("W1|B|0123abcd|0|1|AAAA", "WHISPER", nil, "chunk index 0")
    dropped("W1|B|0123abcd|2|1|AAAA", "WHISPER", nil, "index above count")
    dropped("W1|B|0123abcd|1|129|AAAA", "WHISPER", nil, "too many chunks")
    dropped("W1|B|0123abcd|1|1|" .. string.rep("A", 181), "WHISPER", nil, "chunk too long")
    dropped("W1|B|0123abcd|1|2|AAAA", "WHISPER", nil, "short chunk that is not the last")
    dropped("W1|B|0123abcd|1|1|AA+A", "WHISPER", nil, "chunk charset")
    -- A personal order never takes a notice.
    local personal = account(5, {row(4, {target_member_id = string.rep("9", 18)})})
    assert(not W.gossip_receive(personal, g, 100, 100, "W1|N|" .. id(4) .. "|claim|Peer|1-ab", "GUILD", "p", "Peer"))
end)

test("a transfer with a bad order is refused whole", function()
    local function transfer_of(rows)
        local holder, hg = account(7, rows), peer_gossip()
        W.gossip_receive(holder, hg, 100, 100, "W1|Q|1", "WHISPER", "mine", "Mine")
        return kind(flush(holder, hg, 100), "B")
    end
    local function accepted(rows)
        local mine, mg = account(3, {}), peer_gossip()
        mg.request = {peer = "holder", deadline = 500}
        return deliver(transfer_of(rows), mine, mg, 110, "holder", "Holder", "mine")
    end
    assert(accepted({row(1)}), "a good order")
    equal(accepted({row(1, {materials = "lots"})}), false, "materials")
    equal(accepted({row(1, {profession = "Alchemy!"})}), false, "profession")
    equal(accepted({row(1, {recipe_name = ""})}), false, "recipe name")
    equal(accepted({row(1, {recipe_name = "a\1b"})}), false, "control byte")
    equal(accepted({row(1, {quantity = 21})}), false, "quantity")
    equal(accepted({row(1, {item_id = 0})}), false, "item id")
    equal(accepted({row(1), row(1)}), false, "twice the same order")
end)

test("notices show until a newer board or 30 minutes, never change a state, and are ignored for unknown orders", function()
    local db, g = account(5, {row(1), row(2)}), peer_gossip()
    local clock = 1000
    assert(W.gossip_receive(db, g, clock, 100, "W1|N|" .. id(1) .. "|claim|Alder|1-ab", "GUILD", "alder", "Alder"))
    local view = W.gossip_view(db, g, clock + 1)
    equal(view.available[1].notice.action, "claim")
    equal(view.available[1].notice.actor, "Alder")
    equal(view.available[1].state, "open", "the state does not change")
    equal(view.available[2].notice, nil)
    equal(db.orders.snapshot.available[1].notice, nil, "the saved snapshot is not touched")
    equal(W.gossip_receive(db, g, clock + 2, 100, "W1|N|" .. id(1) .. "|claim|Alder|1-ab", "GUILD", "alder", "Alder"), false, "the same command id twice")
    assert(W.gossip_receive(db, g, clock + 3, 100, "W1|N|" .. id(1) .. "|release|Alder|2-ab", "GUILD", "alder", "Alder"))
    equal(W.gossip_view(db, g, clock + 4).available[1].notice.action, "release", "the last notice of an order shows")
    equal(W.gossip_view(db, g, clock + 1799).available[1].notice.action, "release")
    equal(W.gossip_view(db, g, clock + 1803).available[1].notice, nil, "30 minutes end it")
    assert(W.gossip_receive(db, g, 5000, 100, "W1|N|" .. id(2) .. "|ready|Alder|3-ab", "GUILD", "alder", "Alder"))
    db.orders.snapshot.revision = 6
    equal(W.gossip_view(db, g, 5001), db.orders.snapshot, "a newer inbox ends it")
    assert(W.gossip_receive(db, g, 6000, 100, "W1|N|" .. id(2) .. "|cancel|Alder|4-ab", "GUILD", "alder", "Alder"))
    g.board = {revision = 9, partial = false, orders = {row(2)}}
    local guild_view = W.gossip_view(db, g, 6001)
    assert(guild_view.from_guild and guild_view.available[1].notice == nil, "a newer gossip board ends it")
    local seen = 0
    for _ in pairs(g.notices) do seen = seen + 1 end
    equal(seen, 0, "ended notices are removed")
end)

test("the notice a member sends names no private data and skips personal orders", function()
    local db, g = account(5, {row(1), row(2, {target_member_id = string.rep("9", 18)})}), peer_gossip()
    local command_id = "cmd-" .. binding .. "-12-5f3a9c0d1e2b"
    local body = W.notice_body(db, g, {order_id = id(1), action = "claim", actor = "Alder", command_id = command_id})
    equal(body, "W1|N|" .. id(1) .. "|claim|Alder|12-5f3a9c0d1e2b")
    assert(not body:find(binding, 1, true) and not body:find(install, 1, true))
    equal(W.notice_body(db, g, {order_id = id(2), action = "claim", actor = "Alder", command_id = command_id}), nil, "a personal order sends no notice")
    equal(W.notice_body(db, g, {order_id = id(7), action = "claim", actor = "Alder", command_id = command_id}), nil, "an unknown order")
    equal(W.notice_body(db, g, {order_id = id(1), action = "create", actor = "Alder", command_id = command_id}), nil, "create is not an action of the board")
    equal(W.notice_body(db, g, {order_id = id(1), action = "claim", actor = "Al der", command_id = command_id}), nil)
    equal(W.notice_body(db, g, {order_id = id(1), action = "claim", actor = "Alder", command_id = "cmd-x"}), nil)
    for _, action in ipairs({"claim", "release", "ready", "complete", "cancel"}) do
        assert(W.notice_body(db, g, {order_id = id(1), action = action, actor = "Alder", command_id = command_id}), action)
    end
    db.orders.binding_id = nil
    equal(W.notice_body(db, g, {order_id = id(1), action = "claim", actor = "Alder", command_id = command_id}), nil, "not linked")
end)

test("privacy: nothing that goes out carries a personal order, a note, an install id, a binding id or a receipt", function()
    local db, g = account(7, {row(1), row(2, {target_member_id = string.rep("9", 18), recipe_name = "PERSONAL RECIPE"})}), peer_gossip()
    db.orders.receipts = {{command_id = "cmd-" .. binding .. "-1-aa", outcome = "applied", reason = "RECEIPT-REASON", order_id = id(1)}}
    db.orders.queue = {{id = "cmd-" .. binding .. "-2-bb", op = "claim", order_id = id(1)}}
    W.gossip_announce_soon(g, 0, 0)
    local all = flush(db, g, 0)
    W.gossip_receive(db, g, 100, 100, "W1|Q|1", "WHISPER", "peer", "Peer")
    for _, m in ipairs(flush(db, g, 100)) do all[#all + 1] = m end
    local notice = W.notice_body(db, g, {order_id = id(1), action = "claim", actor = "Alder", command_id = "cmd-" .. binding .. "-3-cc"})
    all[#all + 1] = {body = notice, channel = "GUILD"}
    assert(#all >= 3)
    local text = wire_text(all)
    assert(text:find("Flask 1", 1, true), "the open order is in the transfer")
    local mine, mg = account(1, {}), peer_gossip()
    mg.request = {peer = "holder", deadline = 500}
    deliver(all, mine, mg, 110, "holder", "Holder", "peer")
    assert(mg.board, "the transfer arrived")
    for _, order in ipairs(mg.board.orders) do
        equal(order.note, "")
        equal(order.target_member_id, "")
        assert(order.recipe_name ~= "PERSONAL RECIPE")
    end
    for _, secret in ipairs({binding, install, "SECRET NOTE", "PERSONAL RECIPE", "RECEIPT-REASON", "cmd-", string.rep("9", 18), "123456789012345678"}) do
        assert(not text:find(secret, 1, true), "private text on the wire: " .. secret)
    end
end)

test("guild boards have a bounded revision and expire after thirty minutes", function()
    local mine, g = account(5, {}), peer_gossip()
    W.gossip_receive(mine, g, 10, 100, "W1|A|1000006", "GUILD", "p", "Peer")
    equal(#g.outbox, 0, "an excessive revision is ignored")
    local holder, hg = account(1000006, {row(1)}), peer_gossip()
    W.gossip_receive(holder, hg, 20, 100, "W1|Q|5", "WHISPER", "mine", "Mine")
    local transfer = kind(flush(holder, hg, 20), "B")
    g.request = {peer = "p", deadline = 100}
    assert(not deliver(transfer, mine, g, 30, "p", "Peer", "mine"))
    equal(g.board, nil)
    holder.orders.snapshot.revision = 6
    hg.served = {}
    W.gossip_receive(holder, hg, 100, 100, "W1|Q|5", "WHISPER", "mine", "Mine")
    transfer = kind(flush(holder, hg, 100), "B")
    g.request = {peer = "p", deadline = 200}
    assert(deliver(transfer, mine, g, 110, "p", "Peer", "mine"))
    assert(W.gossip_view(mine, g, 1909).from_guild)
    equal(W.gossip_view(mine, g, 1910), mine.orders.snapshot)
end)

test("a member serves only its own inbox, never a board it got from the guild", function()
    local mine, g = account(5, {row(1)}), peer_gossip()
    g.board = {revision = 9, partial = false, orders = {row(9)}, received_at = 0}
    equal(W.gossip_view(mine, g, 0).revision, 9, "the guild board shows")
    W.gossip_announce_soon(g, 0, 0)
    equal(kind(flush(mine, g, 0), "A")[1].body, "W1|A|5", "it announces its own revision")
    W.gossip_receive(mine, g, 100, 100, "W1|Q|6", "WHISPER", "p", "Peer")
    equal(#g.outbox, 0, "a request above the own revision gets nothing")
    W.gossip_receive(mine, g, 100, 100, "W1|Q|1", "WHISPER", "p", "Peer")
    local text = wire_text(kind(flush(mine, g, 100), "B"))
    assert(text:find("Flask 1", 1, true) and not text:find("Flask 9", 1, true), "only the own orders go out")
    local empty, eg = account(nil, {}), peer_gossip()
    empty.orders.snapshot = nil
    eg.board = {revision = 9, partial = false, orders = {row(9)}, received_at = 0}
    W.gossip_receive(empty, eg, 100, 100, "W1|Q|1", "WHISPER", "p", "Peer")
    equal(#eg.outbox, 0, "with no inbox it serves nothing")
end)

test("a full send queue refuses a transfer and the requester can ask again", function()
    local holder, hg = account(5, {}), peer_gossip()
    for i = 1, 20 do holder.orders.snapshot.available[i] = row(i, {recipe_name = string.rep("x", 200), item_name = string.rep("y", 200)}) end
    W.gossip_receive(holder, hg, 0, 100, "W1|Q|1", "WHISPER", "a", "A")
    local first = #hg.outbox
    assert(first > 1 and first <= W.GOSSIP_LIMITS.transfer_queue)
    W.gossip_receive(holder, hg, 0, 100, "W1|Q|1", "WHISPER", "b", "B")
    equal(#hg.outbox, first, "no part of a transfer that cannot be sent in time")
    equal(hg.served.b, nil, "the refused requester is not marked served")
    flush(holder, hg, 0)
    W.gossip_receive(holder, hg, 200, 100, "W1|Q|1", "WHISPER", "b", "B")
    equal(#hg.outbox, first, "the retry is served")
end)

test("a notice key longer than receivers accept is not sent", function()
    local db, g = account(5, {row(1)}), peer_gossip()
    local long = "cmd-" .. binding .. "-12345678-" .. string.rep("a", 24)
    equal(W.notice_body(db, g, {order_id = id(1), action = "claim", actor = "Alder", command_id = long}), nil)
end)

print(passed .. " order gossip tests passed")
