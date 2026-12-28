-- Tests for SyncBus.lua chunked wire protocol.
local SyncBus = assert(dofile("addon/TigerQuartermaster/SyncBus.lua"))

local count = 0
local function equal(a, b, msg)
    assert(a == b, (msg and (msg .. ": ") or "") .. tostring(a) .. " ~= " .. tostring(b))
end

local function test(name, fn)
    local ok, err = pcall(fn)
    if not ok then error(name .. ": " .. tostring(err), 0) end
    count = count + 1
    print("PASS " .. name)
end

local function receive_all(chunks, sender, reverse)
    local rx, decoded = SyncBus.new_receiver()
    for i = 1, #chunks do
        local chunk = chunks[reverse and #chunks - i + 1 or i]
        assert(#chunk <= SyncBus.MAX_CHUNK_BYTES)
        decoded = SyncBus.receive(rx, sender, chunk)
    end
    assert(decoded)
    return decoded, rx
end

local function optional_packets()
    return {
        SyncBus.encode_receipt({batch_id = "b", choices = "mp-"}, "k")[1],
        SyncBus.encode_digest({"aa1234.2.1"}, "n")[1],
        SyncBus.encode_repair({"aa1234"}, "r")[1],
    }
end

test("the current reader ignores K, N and R with the old wire version", function()
    local reader = SyncBus.new_receiver()
    for _, packet in ipairs(optional_packets()) do
        local old = packet:gsub("^TQM2|", "TQM1|")
        equal(SyncBus.receive(reader, "Alder Stone", old, 10), nil)
    end
end)

if arg[1] == "--old-reader" then
    test("the previous TQM2 reader ignores K, N and R and accepts close", function()
        -- Frozen before receipts at 61bf70123384a400115a7e084975842388912b63.
        local previous = assert(dofile("addon/test/fixtures/SyncBus-61bf7012.lua"))
        local old = previous.new_receiver()
        for _, packet in ipairs(optional_packets()) do
            equal(previous.receive(old, "Alder Stone", packet, 10), nil)
        end
        local close = SyncBus.encode_close({batch_id = "b", closed_at = 11}, "c")[1]
        equal(previous.receive(old, "Alder Stone", close, 11).kind, "close")
    end)
end

test("night digest and repair round trip", function()
    local function read(s) return SyncBus.receive(SyncBus.new_receiver(), "Alder Stone", s, 10) end
    local n = read(SyncBus.encode_digest({"aa1234.2.1"}, "n")[1])
    equal(n.entries[1].revision, 2)
    assert(n.entries[1].given)
    equal(#read(SyncBus.encode_digest({}, "e")[1]).entries, 0)
    equal(read(SyncBus.encode_repair({"aa1234"}, "r")[1]).keys[1], "aa1234")
    equal(SyncBus.channel_of("repair"), "WHISPER")
    equal(SyncBus.channel_of("digest"), "RAID")
    for _, body in ipairs({"R|", "R|bad", "N|aa1234.0.1", "N|aa1234.1.2", "R|aa1234,", "N|aa1234.x.1"}) do
        equal(read("TQM2|x|1/1|" .. body), nil)
    end
end)

test("private receipt round trip", function()
    local r = SyncBus.new_receiver()
    local wire = SyncBus.encode_receipt({batch_id = "b", choices = "mp-"}, "r")[1]
    equal(SyncBus.receive(r, "Alder Stone", wire, 10).choices, "mp-")
    equal(SyncBus.channel_of("receipt"), "WHISPER")
    equal(SyncBus.receive(r, "Alder Stone", "TQM2|bad|1/1|K|b|x", 11), nil)
end)

test("multi-chunk award round-trips with escaping and <= 220 byte chunks", function()
    local claimants = {}
    for i = 1, 10 do
        claimants[i] = {
            name = "Player, " .. i .. "|Name;Test",
            claim = i % 2 == 0 and "offspec" or "main",
            group = "qualified main",
            included = i <= 5,
            reason = i == 1 and "Wins: equal credit, earlier turn." or "Lower credit.",
        }
    end
    local award = {
        slot_key = "Creature-0-1:4",
        item_id = 17063,
        name = "Band of Accuria",
        boss = "Ragnaros, Firelord",
        order = 3,
        season_id = 3,
        ledger_revision = 57,
        winner = claimants[1].name,
        ledger = "prized",
        passes = { "Passer, One" },
        claimants = claimants,
    }
    local chunks = SyncBus.encode_award(award, "abc:42")
    assert(#chunks > 1, "expected multiple chunks for large award")
    for _, ch in ipairs(chunks) do
        assert(#ch <= SyncBus.MAX_CHUNK_BYTES, "chunk exceeded limit: " .. #ch)
    end

    local decoded = receive_all(chunks, "Leader", true)
    equal(decoded.kind, "award")
    equal(decoded.slot_key, award.slot_key)
    equal(decoded.item_id, 17063)
    equal(decoded.boss, "Ragnaros, Firelord")
    equal(decoded.order, 3)
    equal(decoded.season_id, 3)
    equal(decoded.winner, claimants[1].name)
    equal(decoded.ledger, "prized")
    equal(decoded.passes[1], "Passer, One")
    equal(#decoded.claimants, 10)
    equal(decoded.claimants[1].name, claimants[1].name)
    equal(decoded.claimants[1].included, true)
    equal(decoded.claimants[6].included, false)
end)

test("given round-trips and malformed chunks are safely ignored", function()
    local chunks = SyncBus.encode_given({
        slot_key = "boss:1",
        item_id = 19137,
        name = "Onslaught Girdle",
        to = "Alder Stone",
        how = "master_loot",
    }, "abc:43")
    equal(#chunks, 1)
    local rx = SyncBus.new_receiver()
    equal(SyncBus.receive(rx, "Leader", "BAD|PACKET"), nil)
    equal(SyncBus.receive(rx, "Leader", "TQM2|id|0/1|G"), nil)
    local decoded = SyncBus.receive(rx, "Leader", chunks[1])
    assert(decoded)
    equal(decoded.kind, "given")
    equal(decoded.slot_key, "boss:1")
    equal(decoded.to, "Alder Stone")
    equal(decoded.how, "master_loot")
end)

test("defect 4: handoff message round-trips with who, from whom, and when", function()
    assert(type(SyncBus.encode_handoff) == "function", "encode_handoff must exist")
    local chunks = SyncBus.encode_handoff({
        to = "Blair Oak",
        from = "Alex, Leader",
        at = 1795651900,
    }, "abc:44")
    equal(#chunks, 1)
    local rx = SyncBus.new_receiver()
    local decoded = SyncBus.receive(rx, "Blair Oak", chunks[1])
    assert(decoded, "expected decoded handoff")
    equal(decoded.kind, "handoff")
    equal(decoded.to, "Blair Oak")
    equal(decoded.from, "Alex, Leader")
    equal(decoded.at, 1795651900)
end)

test("defect 8: award round-trips before and after credit and turn per claimant", function()
    local award = {
        slot_key = "boss:1",
        item_id = 17063,
        name = "Band of Accuria",
        boss = "Ragnaros",
        order = 1,
        season_id = 3,
        ledger_revision = 57,
        winner = "Alex",
        ledger = "prized",
        selected_group = "qualified main",
        contested = true,
        passes = {},
        claimants = {
            {
                name = "Alex",
                claim = "main",
                group = "qualified main",
                included = true,
                reason = "Wins: equal credit, earlier turn.",
                credit_before = "0/1",
                turn_before = 1,
                credit_after = "-1/2",
                turn_after = 4,
            },
            {
                name = "Blair",
                claim = "main",
                group = "qualified main",
                included = true,
                reason = "Equal credit, later turn.",
                credit_before = "0/1",
                turn_before = 2,
                credit_after = "1/2",
                turn_after = 2,
            },
        },
    }
    local chunks = SyncBus.encode_award(award, "abc:45")
    local decoded = receive_all(chunks, "Alex")
    equal(decoded.selected_group, "qualified main")
    equal(decoded.contested, true)
    equal(decoded.claimants[1].credit_before, "0/1")
    equal(decoded.claimants[1].turn_before, 1)
    equal(decoded.claimants[1].credit_after, "-1/2")
    equal(decoded.claimants[1].turn_after, 4)
    equal(decoded.claimants[2].credit_after, "1/2")
    equal(decoded.claimants[2].turn_after, 2)
end)

test("presence tag P round-trips addon version and has_data flag", function()
    local chunks_officer = SyncBus.encode_presence({ addon_version = "0.5.0", has_data = true }, "p:1")
    equal(#chunks_officer, 1)
    local chunks_raider = SyncBus.encode_presence({ addon_version = "0.5.1", has_data = false }, "p:2")
    equal(#chunks_raider, 1)

    local rx = SyncBus.new_receiver()
    local p1 = assert(SyncBus.receive(rx, "Leader", chunks_officer[1]))
    equal(p1.kind, "presence")
    equal(p1.addon_version, "0.5.0")
    equal(p1.has_data, true)

    local p2 = assert(SyncBus.receive(rx, "Raider", chunks_raider[1]))
    equal(p2.kind, "presence")
    equal(p2.addon_version, "0.5.1")
    equal(p2.has_data, false)

    equal(SyncBus.receive(rx, "Raider", "TQM2|p:3|1/1|P||0"), nil)
end)

test("open tag O round-trips multi-item batch with chunking and escaping", function()
    local items = {}
    for i = 1, 6 do
        items[i] = {
            slot_key = "Creature-0-1:slot:" .. i,
            item_id = 17060 + i,
            name = "Item, " .. i .. "; Pipe|Test",
            quality = 4,
            prized = (i == 1),
        }
    end
    local chunks = SyncBus.encode_open({
        batch_id = "Creature-0-1",
        boss = "Ragnaros, Firelord",
        window_sec = 30,
        opened_at = 1795652000,
        items = items,
    }, "o:1")
    assert(#chunks > 1, "expected multi-chunk open message")
    for _, ch in ipairs(chunks) do
        assert(#ch <= SyncBus.MAX_CHUNK_BYTES, "chunk exceeded limit: " .. #ch)
    end

    local decoded, rx = receive_all(chunks, "Leader", true)
    equal(decoded.kind, "open")
    equal(decoded.batch_id, "Creature-0-1")
    equal(decoded.boss, "Ragnaros, Firelord")
    equal(decoded.window_sec, 30)
    equal(decoded.opened_at, 1795652000)
    equal(decoded.practice, false)
    local practice
    for _, chunk in ipairs(SyncBus.encode_open(decoded, "practice", true)) do
        practice = SyncBus.receive(rx, "Leader", chunk)
    end
    equal(practice.practice, true)
    equal(#practice.items, 6)
    equal(#decoded.items, 6)
    equal(decoded.items[1].slot_key, "Creature-0-1:slot:1")
    equal(decoded.items[1].item_id, 17061)
    equal(decoded.items[1].name, "Item, 1; Pipe|Test")
    equal(decoded.items[1].quality, 4)
    equal(decoded.items[1].prized, true)
    equal(decoded.items[2].prized, false)
end)

test("claim tag L has no name field, round-trips choice and reason, and rejects invalid choices", function()
    local chunks = SyncBus.encode_claim({
        batch_id = "boss:1",
        slot_key = "boss:1:1",
        choice = "main",
        reason = "",
    }, "l:1")
    equal(#chunks, 1)
    assert(not chunks[1]:find("Alex"), "L must not carry player name")

    local chunks_unusable = SyncBus.encode_claim({
        batch_id = "boss:1",
        slot_key = "boss:1:2",
        choice = "pass",
        reason = "unusable",
    }, "l:2")

    local rx = SyncBus.new_receiver()
    local d1 = assert(SyncBus.receive(rx, "Alex", chunks[1]))
    equal(d1.kind, "claim")
    equal(d1.batch_id, "boss:1")
    equal(d1.slot_key, "boss:1:1")
    equal(d1.choice, "main")
    equal(d1.reason, "")
    equal(d1.name, nil)

    local d2 = assert(SyncBus.receive(rx, "Alex", chunks_unusable[1]))
    equal(d2.choice, "pass")
    equal(d2.reason, "unusable")

    equal(SyncBus.receive(rx, "Alex", "TQM2|l:3|1/1|L|boss:1|boss:1:1|greed|"), nil)
    local ok = pcall(SyncBus.encode_claim, { batch_id = "b", slot_key = "s", choice = "invalid" }, "l:4")
    equal(ok, false)
end)

test("close tag C round-trips batch_id and closed_at", function()
    local chunks = SyncBus.encode_close({ batch_id = "boss:1", closed_at = 1795652030 }, "c:1")
    equal(#chunks, 1)
    local rx = SyncBus.new_receiver()
    local decoded = assert(SyncBus.receive(rx, "Leader", chunks[1]))
    equal(decoded.kind, "close")
    equal(decoded.batch_id, "boss:1")
    equal(decoded.closed_at, 1795652030)
    equal(SyncBus.receive(rx, "Leader", "TQM2|c:2|1/1|C||100"), nil)
end)

test("retired field 17 stays empty in the award wire format", function()
    local chunks = SyncBus.encode_award({
        slot_key = "rag:1",
        item_id = 19019,
        name = "Thunderfury",
        boss = "Ragnaros",
        order = nil,
        ledger_revision = 57,
        winner = "Alder Stone",
        ledger = nil,
        passes = {},
        claimants = {},
        season_id = 1,
        selected_group = nil,
        contested = false,
        batch_id = "rag",
        multi_slot = false,
        assigned = true,
    }, "asg1")
    local decoded = receive_all(chunks, "Alder")
    equal(decoded.assigned, nil)
    assert(table.concat(chunks):find("|rag|0||", 1, true))
    equal(decoded.winner, "Alder Stone")
    equal(decoded.ledger, nil)
    equal(decoded.order, 0)
end)

test("a corrected award carries its revision, and a decision has none", function()
    local function roundtrip(revision)
        local chunks = SyncBus.encode_award({ slot_key = "rag:2", item_id = 17069, name = "Striker's Mark", boss = "Ragnaros", order = 2, winner = "Casey", ledger = "ordinary", claimants = {}, passes = {}, revision = revision }, "abc:50")
        return receive_all(chunks, "Alex")
    end
    equal(roundtrip(nil).revision, nil)
    equal(roundtrip(3).revision, 3)
end)

test("an award carries the writer's closed-season mark on the wire, and an award without it reads as not marked", function()
    local function roundtrip(closed)
        local chunks = SyncBus.encode_award({ slot_key = "rag:3", item_id = 17063, name = "Band of Accuria", boss = "Ragnaros", order = 3, claimants = {}, passes = {} }, "abc:51", closed)
        return receive_all(chunks, "Alex")
    end
    equal(roundtrip(true).closed_season, true)
    equal(roundtrip(false).closed_season, false)
    equal(roundtrip(nil).closed_season, false)
end)

test("claim privacy: only the claim is a whisper, every other message is for the raid channel", function()
    equal(SyncBus.WHISPER, "WHISPER")
    equal(SyncBus.channel_of("claim"), "WHISPER")

    for _, kind in ipairs({ "open", "close", "award", "given", "handoff", "presence" }) do
        equal(SyncBus.channel_of(kind), "RAID", kind)
    end
end)

test("N2: the claim protocol has its own wire version, and an old TQM1 message is never read as a current one", function()
    equal(SyncBus.VERSION, "TQM2")
    equal(SyncBus.LEGACY_VERSION, "TQM1")
    local close = SyncBus.encode_close({ batch_id = "b", closed_at = 5 }, "c:1")
    assert(close[1]:find("^TQM2|"), "every current chunk starts with the current version")

    -- An older addon sends its claim on the raid channel, its award, its given and its close in the old format: none of them is read.
    local rx = SyncBus.new_receiver()
    equal(SyncBus.receive(rx, "Old", "TQM1|l:1|1/1|L|b|b:1|main|"), nil)
    equal(SyncBus.receive(rx, "Old", "TQM1|c:1|1/1|C|b|5"), nil)
    equal(SyncBus.receive(rx, "Old", "TQM1|g:1|1/1|G|b:1|1|Item|Casey|trade"), nil)

    -- Only the presence and the loot window of an older addon are noted, so the raid can tell who must update. They carry no claim or decision.
    local presence = SyncBus.receive(rx, "Old", "TQM1|p:1|1/1|P|0.4.2|1")
    assert(presence)
    equal(presence.kind, "legacy")
    equal(presence.tag, "P")
    equal(presence.addon_version, "0.4.2")
    local open = SyncBus.receive(rx, "Old", "TQM1|o:1|1/2|O|b|Boss|30|1|rag:1,1,Item,4,0")
    assert(open)
    equal(open.kind, "legacy")
    equal(open.tag, "O")
    equal(SyncBus.receive(rx, "Old", "TQM1|o:1|2/2|rest"), nil, "the later chunk of an old open is nothing")
    equal(SyncBus.receive(rx, "Old", "TQM3|p:1|1/1|P|9.9.9|1"), nil, "an unknown version is nothing")
    equal(SyncBus.channel_of("legacy"), "RAID")
end)

test("version message V1 is on its own prefix, keeps its format, and ignores bad bodies", function()
    equal(SyncBus.VERSION_PREFIX, "TigerQMV")
    equal(SyncBus.encode_version("0.6.0"), "V1|0.6.0")
    equal(SyncBus.decode_version("V1|0.6.0"), "0.6.0")
    equal(SyncBus.decode_version("V1|0.10.2"), "0.10.2")
    equal(SyncBus.decode_version("V1|1234.5678.9012"), "1234.5678.9012")
    equal(SyncBus.decode_version("V1|0.10.2-beta"), nil, "only three numeric parts are a version")
    equal(SyncBus.decode_version("V1|0.7.0 free text"), nil, "text after the version is nothing")
    equal(SyncBus.decode_version("V1|0.7.0+x"), nil)
    equal(SyncBus.decode_version("V1|12345.0.0"), nil, "a part of 5 digits is nothing")
    equal(SyncBus.decode_version("V1|0.7"), nil)
    equal(SyncBus.decode_version("V1|v0.7.0"), nil)
    equal(SyncBus.decode_version("V1|"), nil, "an empty version is nothing")
    equal(SyncBus.decode_version("V2|0.6.0"), nil, "an unknown format is nothing")
    equal(SyncBus.decode_version("0.6.0"), nil, "a body without the tag is nothing")
    equal(SyncBus.decode_version("V1|0.6.0|extra"), nil, "extra fields are nothing")
    equal(SyncBus.decode_version("V1|" .. string.rep("9", 64)), nil, "a long body is nothing")
    equal(SyncBus.decode_version(nil), nil)
    equal(SyncBus.decode_version(42), nil)
    equal(SyncBus.decode_version("TQM2|p:3|1/1|P|0.6.0|1"), nil, "a wire message is not a version message")
end)

test("a presence with free text after the version keeps its has_data and carries no version", function()
    local rx = SyncBus.new_receiver()
    local bad = SyncBus.encode_presence({ addon_version = "0.7.0 buy gold at x.example", has_data = true }, "p:9")
    local msg = assert(SyncBus.receive(rx, "Leader", bad[1]), "the presence is still a presence")
    equal(msg.kind, "presence")
    equal(msg.addon_version, nil, "the text is not carried")
    equal(msg.has_data, true)
    local dash = assert(SyncBus.receive(rx, "Leader", SyncBus.encode_presence({ addon_version = "0.7.0-beta", has_data = false }, "p:10")[1]))
    equal(dash.addon_version, nil)
    local long = assert(SyncBus.receive(rx, "Leader", SyncBus.encode_presence({ addon_version = "12345.0.0", has_data = false }, "p:11")[1]))
    equal(long.addon_version, nil)
    local legacy = assert(SyncBus.receive(rx, "Old", "TQM1|p:1|1/1|P|0.4.2 hi|1"))
    equal(legacy.kind, "legacy")
    equal(legacy.addon_version, nil, "an old presence carries no free text either")
end)

test("completed and expired chunk sets release their slots", function()
    local receiver = SyncBus.new_receiver()
    local chunks = SyncBus.encode_open({batch_id = "chunk-order", boss = string.rep("B", 300),
        window_sec = 30, opened_at = 1, items = {{slot_key = "test:1", item_id = 1234, name = "Synthetic ring", quality = 4}}}, "expire")
    assert(#chunks > 1)
    assert(not SyncBus.receive(receiver, "Writer", chunks[1], 10))
    local result
    for i = 2, #chunks do result = SyncBus.receive(receiver, "Writer", chunks[i], 41) end
    assert(not result, "an expired set accepted its missing chunks")
    assert(#receiver.order == 1)
    assert(SyncBus.receive(receiver, "Writer", chunks[1], 42))
    assert(#receiver.order == 0 and next(receiver.pending) == nil, "a completed set kept its order slot")
end)

print(string.format("%d syncbus tests passed", count))
