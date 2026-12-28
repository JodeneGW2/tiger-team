-- Stand-in addon message wire protocol (prefix TigerQM). Every message goes to the RAID channel
-- except the claim (L): it is a whisper to the authorized loot writer only, so the claims stay blind.
-- Pure Lua 5.1, zero game API calls, no code evaluation.
local _, ns = ...

local SyncBus = {}

SyncBus.PREFIX = "TigerQM"
SyncBus.CHANNEL = "RAID"
SyncBus.WHISPER = "WHISPER"
-- The wire version changes when the claim protocol changes. TQM1 raiders sent the claim on the raid channel; TQM2 sends it by whisper to the loot writer only.
-- An addon ignores every message of another version, so a TQM1 addon neither accepts the open of a TQM2 writer nor sends a claim that it would drop.
SyncBus.VERSION = "TQM2"
SyncBus.RECEIPT_VERSION = "0.15.0"
-- The previous version. Its presence and its open are noted (see receive), so the raid can tell who must update. Nothing else of it is read.
SyncBus.LEGACY_VERSION = "TQM1"
-- The version message has its own prefix and its own body. It carries no wire version (TQM2 and so on), so an old addon can still learn that an update exists after the wire changes.
-- The body is `V1|<addon version>`. THIS FORMAT MUST NEVER CHANGE, because addons that are already installed read it. Unknown or bad bodies are ignored.
-- A version is three numbers of 1 to 4 digits, like 0.10.2. Anything else is not a version (see SyncBus.clean_version).
SyncBus.VERSION_PREFIX = "TigerQMV"
SyncBus.VERSION_GUILD = "GUILD"
SyncBus.VERSION_TAG = "V1"
SyncBus.MAX_CHUNK_BYTES = 220
SyncBus.MAX_PENDING = 64
local MAX_CHUNKS, MAX_CS_CHUNKS = 64, 512

local ESCAPE_MAP = {
    ["\\"] = "\\\\",
    ["|"] = "\\p",
    [";"] = "\\s",
    [","] = "\\c",
    ["\r"] = "",
    ["\n"] = "\\n",
}

local UNESCAPE_MAP = {
    ["\\"] = "\\",
    p = "|",
    s = ";",
    c = ",",
    n = "\n",
}

local function escape_field(value)
    return (tostring(value == nil and "" or value):gsub("[\\|;,\r\n]", ESCAPE_MAP))
end

-- An unknown escape keeps its character: \x is x.
local function unescape_field(text)
    if type(text) ~= "string" then return "" end
    return (text:gsub("\\(.)", function(c) return UNESCAPE_MAP[c] or c end))
end

local function split_raw(text, sep)
    local parts = {}
    if text == "" then return parts end
    local start_idx = 1
    while true do
        local pos = text:find(sep, start_idx, true)
        if not pos then
            parts[#parts + 1] = text:sub(start_idx)
            break
        end
        parts[#parts + 1] = text:sub(start_idx, pos - 1)
        start_idx = pos + 1
    end
    return parts
end

local function chunk_payload(msg_id, payload)
    local safe_id = tostring(msg_id or "0"):gsub("[^%w:%-_]", "")
    -- Reserve room for "TQM2|<id>|512/512|"
    local header_budget = #SyncBus.VERSION + 1 + #safe_id + 1 + 8 + 1
    local slice_len = SyncBus.MAX_CHUNK_BYTES - header_budget
    if slice_len < 40 then slice_len = 40 end

    local total = math.max(1, math.ceil(#payload / slice_len))
    local chunks = {}
    for idx = 1, total do
        local from = (idx - 1) * slice_len + 1
        local to = math.min(#payload, idx * slice_len)
        local slice = payload:sub(from, to)
        chunks[idx] = SyncBus.VERSION .. "|" .. safe_id .. "|" .. idx .. "/" .. total .. "|" .. slice
    end
    return chunks
end

function SyncBus.encode_award(ev, msg_id, closed_season)
    local passes_parts = {}
    for i = 1, #(ev.passes or {}) do
        passes_parts[i] = escape_field(ev.passes[i])
    end
    local claimant_parts = {}
    for i = 1, #(ev.claimants or {}) do
        local c = ev.claimants[i]
        claimant_parts[i] = table.concat({
            escape_field(c.name),
            escape_field(c.claim),
            escape_field(c.group),
            c.included and "1" or "0",
            escape_field(c.reason),
            escape_field(c.credit_before or ""),
            c.turn_before and tostring(c.turn_before) or "",
            escape_field(c.credit_after or ""),
            c.turn_after and tostring(c.turn_after) or "",
        }, ",")
    end
    local payload = table.concat({
        "A",
        escape_field(ev.slot_key),
        ev.item_id and tostring(ev.item_id) or "",
        escape_field(ev.name),
        escape_field(ev.boss),
        ev.order and tostring(ev.order) or "0",
        ev.ledger_revision and tostring(ev.ledger_revision) or "0",
        escape_field(ev.winner or ""),
        escape_field(ev.ledger or ""),
        table.concat(passes_parts, ","),
        table.concat(claimant_parts, ";"),
        ev.season_id and tostring(ev.season_id) or "",
        escape_field(ev.selected_group or ""),
        ev.contested and "1" or "0",
        escape_field(ev.batch_id or ""),
        ev.multi_slot and "1" or "0",
        "",
        ev.revision and tostring(ev.revision) or "",
        -- The writer's mark of a closed-season item (rule 12), so a follower with an older Data.lua shows it the same way. An older reader ignores this field.
        closed_season and "1" or "",
    }, "|")
    return chunk_payload(msg_id, payload)
end

function SyncBus.encode_given(ev, msg_id)
    local payload = table.concat({
        "G",
        escape_field(ev.slot_key or ""),
        ev.item_id and tostring(ev.item_id) or "",
        escape_field(ev.name),
        escape_field(ev.to),
        escape_field(ev.how or "loot_message"),
    }, "|")
    return chunk_payload(msg_id, payload)
end

function SyncBus.encode_handoff(ev, msg_id)
    local payload = table.concat({
        "H",
        escape_field(ev.to or ""),
        escape_field(ev.from or ""),
        ev.at and tostring(ev.at) or "0",
    }, "|")
    return chunk_payload(msg_id, payload)
end

function SyncBus.encode_presence(ev, msg_id)
    local payload = table.concat({
        "P",
        escape_field(ev.addon_version or ""),
        ev.has_data and "1" or "0",
    }, "|")
    if ev.possession or ev.install_id then payload = payload .. "|" .. table.concat(ev.possession or {}, ",") end
    if ev.install_id then payload = payload .. "|" .. escape_field(ev.install_id) end
    if ev.install_id and ev.chain_rseq then payload = payload .. "|" .. tostring(ev.chain_rseq) end
    return chunk_payload(msg_id, payload)
end

function SyncBus.encode_open(ev, msg_id, practice)
    local item_parts = {}
    for i = 1, #(ev.items or {}) do
        local it = ev.items[i]
        item_parts[i] = table.concat({
            escape_field(it.slot_key or ""),
            it.item_id and tostring(it.item_id) or "",
            escape_field(it.name or ""),
            it.quality and tostring(it.quality) or "4",
            it.prized and "1" or "0",
        }, ",")
    end
    local payload = table.concat({
        "O",
        escape_field(ev.batch_id or ""),
        escape_field(ev.boss or ""),
        ev.window_sec and tostring(ev.window_sec) or "30",
        ev.opened_at and tostring(ev.opened_at) or "0",
        table.concat(item_parts, ";"),
    }, "|")
    if practice then payload = payload .. "|practice" end
    return chunk_payload(msg_id, payload)
end

-- L has no player name field; receiver binds the claim strictly to the message sender.
function SyncBus.encode_digest(entries, id)
    return chunk_payload(id, "N|" .. table.concat(entries, ","))
end

function SyncBus.encode_repair(keys, id)
    return chunk_payload(id, "R|" .. table.concat(keys, ","))
end

function SyncBus.encode_receipt(ev, msg_id)
    return chunk_payload(msg_id, "K|" .. escape_field(ev.batch_id) .. "|" .. ev.choices)
end

function SyncBus.encode_claim(ev, msg_id)
    local choice = ev.choice
    if choice ~= "main" and choice ~= "offspec" and choice ~= "pass" then
        error("invalid_claim_choice", 0)
    end
    local payload = table.concat({
        "L",
        escape_field(ev.batch_id or ""),
        escape_field(ev.slot_key or ""),
        escape_field(choice),
        escape_field(ev.reason or ""),
    }, "|")
    return chunk_payload(msg_id, payload)
end

function SyncBus.encode_close(ev, msg_id)
    local payload = table.concat({
        "C",
        escape_field(ev.batch_id or ""),
        ev.closed_at and tostring(ev.closed_at) or "0",
    }, "|")
    return chunk_payload(msg_id, payload)
end

local offer_fields = {"raid_id:n", "snapshot_id", "copy_key", "attempt:n", "offer_no:n",
    "code", "member_id", "main", "window_sec:n", "deadline:n", "renewed:b"}
local reply_fields = {"raid_id:n", "snapshot_id", "copy_key", "offer_no:n", "code", "answer"}
local status_fields = {"raid_id:n", "snapshot_id", "install_id", "last_rseq:n", "active_copy"}
local copy_base_fields = {"copy_key", "slot_key", "chain_id:n", "attempt:n", "state",
    "winner_member_id", "roster_ref", "loot_seen_ref", "awarded_at:n", "route", "custody:b", "has_loot_list:b"}
local status_lists = {
    {"copies", {"copy_key", "slot_key", "chain_id:n", "attempt:n", "state",
        "winner_member_id", "roster_ref", "loot_seen_ref", "awarded_at:n", "route", "custody:b", "has_loot_list:b",
        "fallback_closed_attempt:n", "fallback_order:n"}},
    {"loot_open", {"copy_key", "member_id", "main", "group_state", "lootable:b", "possession:b"}},
    {"offers", {"copy_key", "attempt:n", "offer_no:n", "code", "member_id", "main", "deadline:n", "answer"}},
    {"passes", {"copy_key", "member_id"}},
    {"failures", {"copy_key", "member_id", "evidence_kind", "roster_ref", "at:n"}},
    {"holders", {"chain_id:n", "member_id"}},
}
local status_fallback_lists = {
    {"fallback_claims", {"copy_key", "opened_at:n", "closed_at:n", "closed_by", "multi_slot:b", "revision:n"}},
    {"fallback_entries", {"copy_key", "name", "claim", "source", "at:n", "reason"}},
}
local chain_tags = {
    CO = {kind = "chain_offer", fields = offer_fields},
    CR = {kind = "chain_reply", fields = reply_fields},
    CS = {kind = "chain_status", fields = status_fields},
}

local function field_parts(field)
    local key, kind = field:match("^(%w[%w_]*):(%w)$")
    return key or field, kind
end

local function encode_fields(row, fields)
    local parts = {}
    for i, field in ipairs(fields) do
        local key, kind = field_parts(field)
        local value = row[key]
        if kind == "b" and value ~= nil then value = value and 1 or 0 end
        parts[i] = escape_field(value)
    end
    return parts
end

local function decode_fields(parts, fields, offset)
    local row = {}
    for i, field in ipairs(fields) do
        local key, kind = field_parts(field)
        local raw = parts[i + offset]
        if raw and raw ~= "" then
            if kind == "n" then
                if not raw:match("^%d+$") or #raw > 10 then return nil end
                row[key] = tonumber(raw)
            elseif kind == "b" then
                if raw ~= "0" and raw ~= "1" then return nil end
                row[key] = raw == "1"
            else
                row[key] = unescape_field(raw)
            end
        end
    end
    return row
end

local function encode_status_list(entries, fields, name)
    local rows = {}
    for i, entry in ipairs(entries) do
        local row_fields = (name == "copies" and entry.fallback_closed_attempt == nil and entry.fallback_order == nil)
            and copy_base_fields or fields
        rows[i] = table.concat(encode_fields(entry, row_fields), ",")
    end
    return table.concat(rows, ";")
end

local function decode_status_list(raw, fields, is_copies)
    local rows = {}
    for n, line in ipairs(split_raw(raw, ";")) do
        local cols = split_raw(line, ",")
        local valid_count = #cols == #fields or (is_copies and (#cols == 11 or #cols == 12))
        local entry = valid_count and decode_fields(cols, fields, 0)
        if not entry then return nil end
        rows[n] = entry
    end
    return rows
end

function SyncBus.encode_chain(tag, row, msg_id)
    local parts = encode_fields(row, chain_tags[tag].fields)
    local has_fallback = tag == "CS" and type(row.fallback_claims) == "table" and #row.fallback_claims > 0
    if tag == "CO" then
        parts[#parts + 1] = table.concat(row.unreported_raids or {}, ",")
    elseif tag == "CS" then
        for _, list in ipairs(status_lists) do
            parts[#parts + 1] = encode_status_list(row[list[1]], list[2], list[1])
        end
        parts[#parts + 1] = table.concat(row.codes, ";")
    end
    if tag ~= "CR" and (row.server_deadline or row.ls or has_fallback) then
        parts[#parts + 1] = tostring(row.server_deadline or "")
        if row.ls or has_fallback then parts[#parts + 1] = tostring(row.ls or "") end
    end
    if has_fallback then
        for _, list in ipairs(status_fallback_lists) do
            parts[#parts + 1] = encode_status_list(row[list[1]] or {}, list[2], list[1])
        end
    end
    return chunk_payload(msg_id, tag .. "|" .. table.concat(parts, "|"))
end

local function decode_chain(tag, fields)
    local schema = chain_tags[tag]
    local row = decode_fields(fields, schema.fields, 1)
    if not row or not row.raid_id or not row.snapshot_id then return nil end
    row.kind = schema.kind
    if tag ~= "CR" and fields[14] then
        local max_fields = tag == "CS" and 17 or 15
        local clock = decode_fields(fields, {"server_deadline:n", "ls:n"}, 13)
        if not clock or (clock.ls and clock.ls > 60) or #fields > max_fields then return nil end
        row.server_deadline, row.ls = clock.server_deadline, clock.ls
    end
    if tag ~= "CS" then
        if not row.copy_key or not row.offer_no or not row.code then return nil end
        if tag == "CR" and row.answer ~= "pass" and row.answer ~= "keep" then return nil end
        if tag == "CO" and (not row.attempt or not row.main or not row.member_id or not row.deadline or row.window_sec ~= 60) then
            return nil
        end
        if tag == "CO" and fields[13] then
            row.unreported_raids = {}
            for i, id in ipairs(split_raw(fields[13], ",")) do
                if not id:match("^%d+$") or #id > 10 then return nil end
                row.unreported_raids[i] = tonumber(id)
            end
        end
        return row
    end
    if not row.install_id or not row.last_rseq or #fields < 13 or #fields == 16 then return nil end
    for i, list in ipairs(status_lists) do
        local rows = decode_status_list(fields[6 + i], list[2], list[1] == "copies")
        if not rows then return nil end
        row[list[1]] = rows
    end
    row.codes = split_raw(fields[13], ";")
    if #fields == 17 then
        for i, list in ipairs(status_fallback_lists) do
            local rows = decode_status_list(fields[15 + i], list[2], false)
            if not rows then return nil end
            row[list[1]] = rows
        end
    end
    return row
end

local function decode_payload(payload)
    local fields = split_raw(payload, "|")
    local tag = fields[1]
    if chain_tags[tag] then
        return decode_chain(tag, fields)
    elseif tag == "N" or tag == "R" then
        if #fields ~= 2 or (tag == "R" and fields[2] == "") then return nil end
        local list = split_raw(fields[2], ",")
        for i, raw in ipairs(list) do
            local key, rev, given = raw:match("^([0-9a-f]+)%.([1-9]%d*)%.([01])$")
            if tag == "R" then key = raw:match("^[0-9a-f]+$") end
            if not key or #key ~= 6 or (rev and #rev > 9) then return nil end
            if rev then list[i] = {key = key, revision = tonumber(rev), given = given == "1"} end
        end
        if tag == "R" then return {kind = "repair", keys = list} end
        return {kind = "digest", entries = list}
    elseif tag == "K" then
        if #fields ~= 3 or fields[2] == "" or not fields[3]:match("^[mop%-]+$") then return nil end
        return {kind = "receipt", batch_id = unescape_field(fields[2]), choices = fields[3]}
    elseif tag == "A" then
        if #fields < 10 then return nil end
        local slot_key = unescape_field(fields[2])
        if slot_key == "" then return nil end
        local winner = unescape_field(fields[8])
        local ledger = unescape_field(fields[9])
        local passes = {}
        local raw_passes = fields[10] or ""
        if raw_passes ~= "" then
            local p_parts = split_raw(raw_passes, ",")
            for i = 1, #p_parts do
                passes[i] = unescape_field(p_parts[i])
            end
        end
        local claimants = {}
        local raw_claimants = fields[11] or ""
        if raw_claimants ~= "" then
            local c_rows = split_raw(raw_claimants, ";")
            for i = 1, #c_rows do
                local cols = split_raw(c_rows[i], ",")
                if #cols >= 5 then
                    local cb = cols[6] and unescape_field(cols[6]) or ""
                    local ca = cols[8] and unescape_field(cols[8]) or ""
                    claimants[#claimants + 1] = {
                        name = unescape_field(cols[1]),
                        claim = unescape_field(cols[2]),
                        group = unescape_field(cols[3]),
                        included = cols[4] == "1",
                        reason = unescape_field(cols[5]),
                        credit_before = cb ~= "" and cb or nil,
                        turn_before = tonumber(cols[7]),
                        credit_after = ca ~= "" and ca or nil,
                        turn_after = tonumber(cols[9]),
                    }
                end
            end
        end
        local selected_group = fields[13] and unescape_field(fields[13]) or ""
        local batch_id = fields[15] and unescape_field(fields[15]) or ""
        return {
            kind = "award",
            slot_key = slot_key,
            item_id = tonumber(fields[3]),
            name = unescape_field(fields[4]),
            boss = unescape_field(fields[5]),
            order = tonumber(fields[6]) or 0,
            ledger_revision = tonumber(fields[7]) or 0,
            winner = winner ~= "" and winner or nil,
            ledger = ledger ~= "" and ledger or nil,
            passes = passes,
            claimants = claimants,
            season_id = tonumber(fields[12]),
            selected_group = selected_group ~= "" and selected_group or nil,
            contested = fields[14] == "1",
            batch_id = batch_id ~= "" and batch_id or nil,
            multi_slot = fields[16] == "1",
            -- The revision of a corrected award; nil for a decision. A new writer after a handoff counts on from it.
            revision = tonumber(fields[18]),
            closed_season = fields[19] == "1",
        }
    elseif tag == "G" then
        if #fields < 6 then return nil end
        local to_name = unescape_field(fields[5])
        if to_name == "" then return nil end
        local slot_key = unescape_field(fields[2])
        return {
            kind = "given",
            slot_key = slot_key ~= "" and slot_key or nil,
            item_id = tonumber(fields[3]),
            name = unescape_field(fields[4]),
            to = to_name,
            how = unescape_field(fields[6]),
        }
    elseif tag == "H" then
        if #fields < 4 then return nil end
        local to_name = unescape_field(fields[2])
        if to_name == "" then return nil end
        local from_name = unescape_field(fields[3])
        return {
            kind = "handoff",
            to = to_name,
            from = from_name ~= "" and from_name or nil,
            at = tonumber(fields[4]) or 0,
        }
    elseif tag == "P" then
        if #fields < 3 then return nil end
        local ver = unescape_field(fields[2])
        if ver == "" then return nil end
        local chain_rseq = fields[6] and fields[6]:match("^%d+$") and tonumber(fields[6]) or nil
        return {
            kind = "presence",
            -- A version with text after it is not a version: the presence still counts, but it carries no version.
            addon_version = SyncBus.clean_version(ver),
            has_data = fields[3] == "1",
            possession = fields[4] and split_raw(fields[4], ",") or nil,
            install_id = fields[5] and unescape_field(fields[5]) or nil,
            chain_rseq = chain_rseq and chain_rseq <= 2000000000 and chain_rseq or nil,
        }
    elseif tag == "O" then
        if #fields < 6 then return nil end
        local batch_id = unescape_field(fields[2])
        if batch_id == "" then return nil end
        local items = {}
        local raw_items = fields[6] or ""
        if raw_items ~= "" then
            local rows = split_raw(raw_items, ";")
            for i = 1, #rows do
                local cols = split_raw(rows[i], ",")
                if #cols >= 5 then
                    local sk = unescape_field(cols[1])
                    if sk ~= "" then
                        items[#items + 1] = {
                            slot_key = sk,
                            item_id = tonumber(cols[2]),
                            name = unescape_field(cols[3]),
                            quality = tonumber(cols[4]) or 4,
                            prized = cols[5] == "1",
                        }
                    end
                end
            end
        end
        if #items == 0 then return nil end
        return {
            kind = "open",
            batch_id = batch_id,
            boss = unescape_field(fields[3]),
            window_sec = tonumber(fields[4]) or 30,
            opened_at = tonumber(fields[5]) or 0,
            practice = fields[7] == "practice",
            items = items,
        }
    elseif tag == "L" then
        if #fields < 4 then return nil end
        local batch_id = unescape_field(fields[2])
        local slot_key = unescape_field(fields[3])
        local choice = unescape_field(fields[4])
        if batch_id == "" or slot_key == "" then return nil end
        if choice ~= "main" and choice ~= "offspec" and choice ~= "pass" then
            return nil
        end
        local reason = fields[5] and unescape_field(fields[5]) or ""
        return {
            kind = "claim",
            batch_id = batch_id,
            slot_key = slot_key,
            choice = choice,
            reason = reason,
        }
    elseif tag == "C" then
        if #fields < 3 then return nil end
        local batch_id = unescape_field(fields[2])
        if batch_id == "" then return nil end
        return {
            kind = "close",
            batch_id = batch_id,
            closed_at = tonumber(fields[3]) or 0,
        }
    end
    return nil
end

-- The only channel that a message of this kind may arrive on. A claim on the raid channel is refused.
function SyncBus.channel_of(kind)
    if kind == "claim" or kind == "receipt" or kind == "repair" then return SyncBus.WHISPER end
    -- An old addon sends on the raid channel only: a note of it comes from that channel.
    return SyncBus.CHANNEL
end

function SyncBus.new_receiver()
    return { pending = {}, order = {} }
end

function SyncBus.receive(receiver, sender, chunk_text, now)
    if type(receiver) ~= "table" or type(chunk_text) ~= "string" then return nil end
    if now then
        for i = #receiver.order, 1, -1 do
            local key = receiver.order[i]
            local entry = receiver.pending[key]
            if entry.started_at and now - entry.started_at >= 30 then
                receiver.pending[key] = nil
                table.remove(receiver.order, i)
            end
        end
    end
    local ver, msg_id, idx_str, total_str, slice = chunk_text:match("^([^|]+)|([^|]+)|(%d+)/(%d+)|(.*)$")
    if ver == SyncBus.LEGACY_VERSION then
        -- Only the first chunk of an old presence (P) or an old open (O) is noted, with no claim and no decision.
        if tonumber(idx_str) ~= 1 then return nil end
        local tag = slice:match("^(%a)|")
        if tag == "P" and tonumber(total_str) == 1 then
            local presence = decode_payload(slice)
            if presence then return { kind = "legacy", tag = "P", addon_version = presence.addon_version } end
        elseif tag == "O" then
            return { kind = "legacy", tag = "O" }
        end
        return nil
    end
    if ver ~= SyncBus.VERSION then return nil end
    local idx = tonumber(idx_str)
    local total = tonumber(total_str)
    if not idx or not total or idx < 1 or total < 1 or idx > total or total > MAX_CS_CHUNKS then
        return nil
    end

    if total == 1 then
        local decoded = decode_payload(slice)
        if decoded and decoded.kind == "handoff" then decoded.msg_id = msg_id end
        return decoded
    end

    local key = tostring(sender or "") .. ":" .. msg_id
    local entry = receiver.pending[key]
    if total > MAX_CHUNKS and (#chunk_text > SyncBus.MAX_CHUNK_BYTES or (idx == 1 and slice:sub(1, 3) ~= "CS|")) then
        return nil
    end
    if not entry then
        if #receiver.order >= SyncBus.MAX_PENDING then
            local oldest = table.remove(receiver.order, 1)
            if oldest then receiver.pending[oldest] = nil end
        end
        entry = { total = total, count = 0, parts = {}, started_at = now }
        receiver.pending[key] = entry
        receiver.order[#receiver.order + 1] = key
    end

    if entry.total ~= total then return nil end
    if not entry.parts[idx] then
        entry.parts[idx] = slice
        entry.count = entry.count + 1
    end

    if entry.count == entry.total then
        local full = table.concat(entry.parts)
        receiver.pending[key] = nil
        for i, queued in ipairs(receiver.order) do
            if queued == key then
                table.remove(receiver.order, i)
                break
            end
        end
        local decoded = decode_payload(full)
        if decoded and decoded.kind == "handoff" then decoded.msg_id = msg_id end
        return decoded
    end
    return nil
end

-- The one form of a version that the addon accepts from the wire: `<n>.<n>.<n>`, each n of 1 to 4 digits. Returns nil for anything else.
-- (Rule.is_update_version keeps the same rule for the Store: both check, so free text cannot reach a chat line.)
function SyncBus.clean_version(version)
    if type(version) ~= "string" then return nil end
    local a, b, c = version:match("^(%d+)%.(%d+)%.(%d+)$")
    if not a or #a > 4 or #b > 4 or #c > 4 then return nil end
    return version
end

function SyncBus.encode_version(version)
    return SyncBus.VERSION_TAG .. "|" .. tostring(version)
end

-- Returns the version text of a `V1|<version>` body, or nil for anything else.
function SyncBus.decode_version(body)
    if type(body) ~= "string" then return nil end
    local version = body:match("^" .. SyncBus.VERSION_TAG .. "|(.*)$")
    return SyncBus.clean_version(version)
end

if type(ns) == "table" then ns.SyncBus = SyncBus end
return SyncBus
