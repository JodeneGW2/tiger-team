local Rule = assert(dofile("addon/TigerQuartermaster/Rule.lua"))
local Store = assert(dofile("addon/TigerQuartermaster/Store.lua"))

local function encode(value)
    local kind = type(value)
    if kind == "nil" then return "null" end
    if kind == "number" or kind == "boolean" then return tostring(value) end
    if kind == "string" then
        return '"' .. value:gsub('[%z\1-\31"\\]', function(c)
            if c == '"' or c == '\\' then return '\\' .. c end
            return string.format("\\u%04x", c:byte())
        end) .. '"'
    end

    local parts = {}
    if #value > 0 or next(value) == nil then
        for i, entry in ipairs(value) do parts[i] = encode(entry) end
        return "[" .. table.concat(parts, ",") .. "]"
    end
    for key, entry in pairs(value) do parts[#parts + 1] = encode(key) .. ":" .. encode(entry) end
    return "{" .. table.concat(parts, ",") .. "}"
end

local function run(input)
    local state = assert(Store.init(nil, input.data, { seed_time = input.start, max_outbox = input.cap }))
    Store.sync_role(state, { self_name = input.writer, master_looter = input.writer, master_looter_online = true,
        in_raid = true, self_rank = 2, member_ranks = input.ranks }, input.start)
    local orders, refusals, optional = {}, {}, {}
    for _, command in ipairs(input.commands) do
        local kind, at = command.kind, command.at
        if kind == "roster" then
            Store.on_roster_update(state, command.members, at, true)
        elseif kind == "open" then
            local opened = Store.on_loot_opened(state, command.boss, command.items, at)
            if opened.optional_run then
                for _, item in ipairs(command.items) do optional[#optional + 1] = item.slot_key end
            end
            if opened.new_count > 0 and state.claim_window then
                orders[#orders + 1] = { boss = command.boss, slots = state.claim_window.slot_keys }
            end
        elseif kind == "close" then
            Store.close_claim_window(state, command.reason, at)
        elseif kind == "click" then
            local id = state.claim_window and state.claim_window.batch_id or ""
            local ok, reason = Store.on_remote_claim(state, {
                batch_id = id, slot_key = command.slot, choice = command.choice, reason = command.reason,
            }, command.name, at)
            if not ok then
                refusals[#refusals + 1] = { slot = command.slot, name = command.name, reason = reason, at = at }
            end
        elseif kind == "handoff" then
            if command.method == "officer" then
                Store.take_over(state, command.to, at)
            else
                Store.sync_role(state, { self_name = command.to, master_looter = command.to,
                    master_looter_online = command.online, in_raid = true, self_rank = command.rank }, at)
            end
        elseif kind == "end" then
            Store.end_raid_reassign_offline(state, at)
        elseif command.by == state.authorized_writer then
            if kind == "proxy" then
                Store.set_proxy_claim(state, command.slot, command.name, command.choice, at)
            elseif kind == "correction" then
                Store.toggle_pass(state, command.slot, command.name, at, command.reason)
            elseif kind == "given" then
                Store.on_item_given(state, { slot_key = command.slot, item_id = command.item_id, name = command.name,
                    to = command.to, how = "trade" }, at)
            end
        end
    end
    local slots, book, claims = {}, {}, {}
    local revisions = {}
    for _, event in ipairs(state.db.outbox) do
        if event.kind == "claims" then
            local slot = event.slot_key
            revisions[slot] = (revisions[slot] or 0) + 1
            if revisions[slot] > 1 then
                for _, entry in ipairs(event.entries) do
                    if entry.claim == "pass" and entry.reason ~= "" then
                        claims[#claims + 1] = { slot = slot, name = entry.name, reason = entry.reason }
                    end
                end
            end
        end
    end
    local contradictions = {}
    for _, entry in ipairs(state.contradictions or {}) do
        contradictions[#contradictions + 1] = { slot = entry.slot_key, expected = entry.expected, actual = entry.actual }
    end
    for _, record in ipairs(state.night_awards) do
        slots[#slots + 1] = { slot = record.slot_key, name = record.name, status = record.status, winner = record.winner, ledger = record.ledger,
            group = record.selected_group, claimants = record.claimants, actual = record.actual_recipient,
            assigned = record.assigned == true or nil, assigned_in_raid = record.assigned_in_raid, closed_season = record.closed_season == true or nil }
    end
    for _, ledger in ipairs(Rule.LEDGERS) do
        for _, row in ipairs(state.confirmed_ledgers[ledger].entries) do
            book[#book + 1] = { ledger = ledger, name = row.name, credit = Rule.credit_fraction(row.credit), turn = row.turn }
        end
    end
    local attendance = {}
    for _, row in ipairs(Store.attendance_rows(state)) do
        attendance[#attendance + 1] = { name = row.name, minutes = row.minutes }
    end
    return { slots = slots, book = book, orders = orders, refusals = refusals, claims = claims, contradictions = contradictions, optional = optional,
        writer = state.authorized_writer, attendance = attendance, records = state.data and state.data.records, outbox = state.db.outbox }
end

for _, input in ipairs(assert(loadfile(arg[1]))()) do
    if input.retention then
        local state = assert(Store.init(nil, input.data, { seed_time = input.start, max_outbox = input.cap }))
        for _, event in ipairs(input.retention.events) do Store.push_event(state, event.kind, {}, event.at) end
        input.data.acked[state.db.install_id] = input.retention.acked
        local synced = assert(Store.init(state.db, input.data, { now = input.retention.ackAt, max_outbox = input.cap }))
        Store.prune_outbox(synced.db, input.retention.now)
        local kept = {}
        for _, event in ipairs(synced.db.outbox) do kept[#kept + 1] = event.seq end
        print(encode(kept))
    else
        print(encode(run(input)))
    end
end
