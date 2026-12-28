-- Deterministic 40-player raid simulator, invariant oracle, replay, and ddmin shrinker.
local qa_dir = (debug.getinfo(1, "S").source:match("^@(.+)[/\\][^/\\]+$") or "addon/test/qa")
local W = dofile(qa_dir .. "/world.lua")

local M = {}
local Legendary = dofile("addon/test/legendary-fixture.lua")

M.PROFILE_ORDER = {
    "raid40_full",
    "visibility_restricted",
    "combat_lockdown_packets",
    "missing_apis",
}

local PROFILE_CONFIG = {
    raid40_full = {
        seed_salt = 101,
        boot_opts = {register_unit_event = true},
        weights = {
            {"tick", 14}, {"combat_toggle", 8}, {"encounter_toggle", 8},
            {"roster_churn", 10}, {"visibility_flip", 10}, {"loot_cycle", 14},
            {"packet_storm", 12}, {"aura_cast_burst", 8}, {"ui_interact", 10}, {"reload", 6}, {"legendary_copies", 7},
        },
    },
    visibility_restricted = {
        seed_salt = 211,
        boot_opts = {register_unit_event = true, restricted_mode = "typed"},
        weights = {
            {"tick", 10}, {"visibility_flip", 24}, {"restricted_probe", 20},
            {"combat_toggle", 10}, {"encounter_toggle", 8}, {"roster_churn", 8},
            {"loot_cycle", 8}, {"aura_cast_burst", 6}, {"ui_interact", 6},
        },
    },
    combat_lockdown_packets = {
        seed_salt = 307,
        boot_opts = {register_unit_event = false},
        weights = {
            {"tick", 10}, {"combat_toggle", 16}, {"encounter_toggle", 10},
            {"loot_cycle", 20}, {"packet_storm", 18}, {"reload", 10},
            {"roster_churn", 8}, {"ui_interact", 8},
        },
    },
    missing_apis = {
        seed_salt = 409,
        boot_opts = {
            missing_apis = true,
            no_lines = true,
            no_edit_box = true,
            no_master_loot = true,
            no_minimap = true,
            options_frame = true,
            no_item_info = true,
            omit_get_time = true,
        },
        weights = {
            {"tick", 14}, {"combat_toggle", 10}, {"encounter_toggle", 8},
            {"roster_churn", 12}, {"visibility_flip", 10}, {"loot_cycle", 12},
            {"packet_storm", 12}, {"aura_cast_burst", 8}, {"ui_interact", 8}, {"reload", 6},
        },
    },
}

M.PROFILES = PROFILE_CONFIG

local CHOICES = {"main", "offspec", "pass"}
local PRIZED_ITEMS = {
    {item_id = 17063, name = "Band of Accuria", quality = 4},
    {item_id = 17069, name = "Striker's Mark", quality = 4},
    {item_id = 19137, name = "Onslaught Girdle", quality = 4},
    {item_id = 19379, name = "Neltharion's Tear", quality = 4},
}
local ORDINARY_ITEMS = {
    {item_id = 18821, name = "Quick Strike Ring", quality = 4},
    {item_id = 17103, name = "Azuresong Mageblade", quality = 4},
    {item_id = 18805, name = "Core Hound Tooth", quality = 4},
    {item_id = 19140, name = "Cauterizing Band", quality = 4},
    {item_id = 18832, name = "Brutality Blade", quality = 4},
}
local UI_PAGES = {"loot", "overview", "strategy", "checks", "groups", "recap", "crafts", "standings", "history", "calendar", "orders", "settings"}
local CRAFT_QUERIES = {"f", "fl", "flask", "elixir", ""}
local STRAT_FILTERS = {"mine", "tank", "healer", "all"}
local RESTRICTED_MODES = {false, "typed", "partial", "proxy"}

local function pick_weighted(rng, weights)
    local total = 0
    for i = 1, #weights do total = total + weights[i][2] end
    local r = rng:int(1, total)
    local acc = 0
    for i = 1, #weights do
        acc = acc + weights[i][2]
        if r <= acc then return weights[i][1] end
    end
    return weights[#weights][1]
end

local function generate_action(rng, idx, op, profile_name)
    local a = {idx = idx, op = op}
    if op == "tick" then
        a.frames = rng:int(2, 6)
        a.dt = rng:chance(1, 2) and 0.1 or (1 / 60)
    elseif op == "combat_toggle" then
        a.enter = rng:chance(1, 2)
        a.chat_lockdown = a.enter and rng:chance(2, 3)
        a.check_reload_guard = rng:chance(1, 2)
    elseif op == "encounter_toggle" then
        a.start = rng:chance(1, 2)
        a.damaged = rng:int(10, 30)
        a.frames = rng:int(2, 5)
    elseif op == "roster_churn" then
        a.kind = rng:pick({"offline", "dead", "subgroup", "leave_return"})
        a.member_idx = rng:int(2, 40)
        a.target_subgroup = rng:int(1, 8)
    elseif op == "visibility_flip" then
        if profile_name == "visibility_restricted" then
            a.restricted = rng:pick(RESTRICTED_MODES)
            a.restrict_loot = a.restricted ~= false and rng:chance(1, 2)
        else
            a.restricted = false
        end
        a.toggle_hub = rng:chance(1, 2)
        a.toggle_strategy = rng:chance(1, 2)
        a.hover_strategy = rng:chance(1, 2)
    elseif op == "restricted_probe" then
        a.mode = rng:pick({"typed", "partial", "proxy"})
        a.probe_kind = rng:pick({"hidden_ml", "secret_loot_open", "secret_events", "secret_spells"})
    elseif op == "loot_cycle" then
        a.corpse_id = idx
        local prized = rng:chance(1, 2)
        local item_src = prized and rng:pick(PRIZED_ITEMS) or rng:pick(ORDINARY_ITEMS)
        a.item_id = item_src.item_id
        a.item_name = item_src.name
        a.prized = prized
        a.lm_choice = rng:pick(CHOICES)
        local claim_count = rng:int(4, 10)
        local picked, claims = {[1] = true}, {}
        for _ = 1, claim_count do
            local who = rng:int(2, 36)
            if not picked[who] then
                picked[who] = true
                claims[#claims + 1] = {
                    who = who,
                    choice = rng:pick(CHOICES),
                    delay = rng:chance(1, 3) and 0.1 or 0,
                    dups = rng:chance(1, 3) and 2 or 1,
                }
            end
        end
        a.claims = claims
        a.spoof_who = rng:int(37, 38)
        a.late_joiner = rng:int(39, 40)
        a.leaver_pos = (#claims >= 2 and rng:chance(1, 3)) and rng:int(1, #claims) or nil
        a.reload_mid_claim = rng:chance(1, 3)
        a.reload_after_give = rng:chance(1, 3)
    elseif op == "legendary_copies" then
        a.copies = rng:int(2, 3)
        a.variant = rng:int(1, 3)
    elseif op == "packet_storm" then
        a.kind = rng:pick({"cooldowns", "strategy_edit_monotonic", "version_noise", "checks_burst", "foreign_flood"})
        a.count = rng:int(8, 20)
        a.edit_seq = idx
    elseif op == "aura_cast_burst" then
        a.auras = rng:int(10, 30)
        a.casts = rng:int(4, 12)
        a.tracked_cast = rng:chance(1, 2)
    elseif op == "ui_interact" then
        a.page = rng:pick(UI_PAGES)
        a.craft_query = rng:pick(CRAFT_QUERIES)
        a.strat_filter = rng:pick(STRAT_FILTERS)
        a.do_demo_roundtrip = rng:chance(1, 5)
    elseif op == "reload" then
        a.reopen_hub = rng:chance(1, 2)
    end
    return a
end

function M.generate_plan(seed, steps, profile_name)
    local cfg = assert(PROFILE_CONFIG[profile_name], "unknown profile: " .. tostring(profile_name))
    local rng = W.new_rng((tonumber(seed) or 713941) * 131 + cfg.seed_salt)
    local actions = {}
    for i = 1, steps do
        local op
        -- Guarantee every profile exercises its core invariants even at small step counts.
        if i == 1 then
            op = "ui_interact"
        elseif i == 2 and profile_name == "visibility_restricted" then
            op = "restricted_probe"
        elseif i == 2 then
            op = "loot_cycle"
        elseif i == 3 and profile_name == "combat_lockdown_packets" then
            op = "combat_toggle"
        elseif i == 3 then
            op = "packet_storm"
        elseif i == 4 then
            op = "reload"
        else
            op = pick_weighted(rng, cfg.weights)
        end
        actions[i] = generate_action(rng, i, op, profile_name)
    end
    return {
        seed = seed,
        steps = steps,
        profile = profile_name,
        boot_opts = W.deep_copy(cfg.boot_opts),
        actions = actions,
    }
end

function M.format_action(a)
    if not a then return "none" end
    local parts = {string.format("#%d:%s", a.idx or 0, tostring(a.op))}
    if a.op == "loot_cycle" then
        parts[#parts + 1] = string.format("item=%s claims=%d mid_reload=%s", tostring(a.item_name), #(a.claims or {}), tostring(a.reload_mid_claim))
    elseif a.op == "restricted_probe" then
        parts[#parts + 1] = string.format("mode=%s probe=%s", tostring(a.mode), tostring(a.probe_kind))
    elseif a.op == "visibility_flip" then
        parts[#parts + 1] = string.format("restricted=%s hub=%s strat=%s", tostring(a.restricted), tostring(a.toggle_hub), tostring(a.toggle_strategy))
    elseif a.op == "legendary_copies" then
        parts[#parts + 1] = string.format("copies=%d variant=%d", tonumber(a.copies) or 0, tonumber(a.variant) or 0)
    elseif a.op == "packet_storm" then
        parts[#parts + 1] = string.format("kind=%s n=%d", tostring(a.kind), tonumber(a.count) or 0)
    elseif a.op == "ui_interact" then
        parts[#parts + 1] = string.format("page=%s demo=%s", tostring(a.page), tostring(a.do_demo_roundtrip))
    elseif a.op == "combat_toggle" then
        parts[#parts + 1] = string.format("enter=%s chat_lock=%s", tostring(a.enter), tostring(a.chat_lockdown))
    elseif a.op == "encounter_toggle" then
        parts[#parts + 1] = string.format("start=%s damaged=%d", tostring(a.start), tonumber(a.damaged) or 0)
    elseif a.op == "roster_churn" then
        parts[#parts + 1] = string.format("kind=%s member=%d", tostring(a.kind), tonumber(a.member_idx) or 0)
    end
    return table.concat(parts, " ")
end

local function error_signature(err)
    local s = tostring(err or "")
    return s:gsub("step=%d+", "step=N"):gsub("#%d+", "#N")
end

local function credit_snapshot(h, ledger_name)
    local Ledger = h.ns.Ledger
    local Rule = h.ns.Rule
    local tbl = h.ns.app.state.confirmed_ledgers[ledger_name]
    local snap = {}
    for _, m in ipairs(h.roster) do
        local key = m.name:lower()
        local row = tbl and tbl.by_key and tbl.by_key[key]
        if row then
            snap[key] = {
                credit = Ledger.to_number(Rule.credit_fraction(row.credit)),
                turn = row.turn,
            }
        end
    end
    return snap
end

local function count_given_outbox(h, slot_key)
    local db = h.api.TigerQuartermasterDB
    local n = 0
    for _, ev in ipairs((db and db.outbox) or {}) do
        if ev.kind == "given" and ev.slot_key == slot_key then n = n + 1 end
    end
    return n
end

local function setup_raid_views(h)
    local app = h.ns.app
    local rt = app.raid_tools
    if app.strategy_source and app.strategy_view then
        local wed = app.strategy_source.find("wednesday", "ragnaros")
        if wed then
            app.strategy_pick = {night = "wednesday", boss_key = "ragnaros", id = wed.id}
            app.strategy_view:open(wed)
        end
    end
    if rt then
        rt:cooldown_groups(h:get_clock_f(), true)
        rt:render()
    end
end

local function assert_clean(h, ctx_label)
    local errs = h:collect_errors()
    if #errs > 0 then
        error(ctx_label .. ": " .. table.concat(errs, "; "), 0)
    end
end

-- A raider who left and returns revives an earlier no-winner item into a pending delivery (README: Leavers).
-- That item holds later decisions that share a claimant on its ledger (Rule 6). The loot master hands it over first,
-- in saved order, so each cycle's oracle starts with no pending delivery.
local function deliver_pending_awards(h, ctx, control)
    if control == "stale_pending" then return end
    local app = h.ns.app
    for _, rec in ipairs(app.state.night_awards or {}) do
        if rec.status == "give_to" and rec.winner then
            local link = "|cffa335ee|Hitem:" .. tostring(rec.item_id) .. "::::::::60:::::::|h[" .. rec.name .. "]|h|r"
            h:fire_all("CHAT_MSG_LOOT", rec.winner .. " receives loot: " .. link .. ".")
            assert(rec.status == "given", "loot_cycle: pending delivery was not confirmed, got " .. tostring(rec.status))
            assert(count_given_outbox(h, rec.slot_key) == 1, "duplicate_given_outbox: expected 1 given event for " .. rec.slot_key)
            ctx.checks = ctx.checks + 1
        end
    end
end

local function run_loot_cycle(h, a, ctx, control)
    local api = h.api
    local app = h.ns.app
    local saved_restricted = h:get_restricted()
    local saved_restrict_loot = api.mock.restrict_loot
    local saved_combat = api.mock.in_combat
    local saved_chat_lock = api.mock.chat_lockdown
    local orig_roster = W.deep_copy(api.mock.roster)

    -- Leave restricted/combat states cleanly so loot oracle verifies exact rule invariants.
    h:set_restricted(false)
    api.mock.restrict_loot = false
    api.mock.chat_lockdown = false
    if saved_combat then
        api.mock.in_combat = false
        h:fire_all("PLAYER_REGEN_ENABLED")
    end

    -- Ensure all 40 roster entries are online and present, except the designated late joiner.
    local late_name = h.roster[a.late_joiner].name
    local open_roster = W.deep_copy(h.roster)
    for i = #open_roster, 1, -1 do
        if open_roster[i].name == late_name then
            table.remove(open_roster, i)
        else
            open_roster[i].online = true
        end
    end
    api.mock.roster = open_roster
    h:fire_all("GROUP_ROSTER_UPDATE")
    deliver_pending_awards(h, ctx, control)

    local pre_ledgers = {
        ordinary = credit_snapshot(h, "ordinary"),
        prized = credit_snapshot(h, "prized"),
        offspec = credit_snapshot(h, "offspec"),
    }

    local guid = "Creature-0-sim-" .. tostring(a.corpse_id)
    api.mock.target = "Ragnaros"
    api.mock.target_guid = guid
    api.mock.loot = {{item_id = a.item_id, name = a.item_name, quality = 4, guid = guid}}
    api.mock.loot_count = 1
    api.mock.candidates = {}
    for i = 1, #h.roster do api.mock.candidates[i] = h.roster[i].name end

    h:fire_all("LOOT_OPENED")
    local cw = app.state.claim_window
    assert(cw and cw.status == "open", "loot_cycle: claim window failed to open")
    local slot_key = cw.slot_keys[1]
    local batch_id = cw.batch_id

    -- Late joiner enters raid AFTER corpse open and must be rejected on claim.
    api.mock.roster[#api.mock.roster + 1] = W.deep_copy(h.roster[a.late_joiner])
    h:fire_all("GROUP_ROSTER_UPDATE")
    local late_chunks = h.ns.SyncBus.encode_claim({
        batch_id = batch_id, slot_key = slot_key, choice = "main", reason = "",
    }, "late:" .. a.corpse_id)
    for _, ch in ipairs(late_chunks) do
        h:fire_all("CHAT_MSG_ADDON", "TigerQM", ch, "WHISPER", late_name .. "-Forever")
    end
    assert(cw.claims_by_slot[slot_key][late_name:lower()] == nil, "loot_cycle: late joiner claim must be rejected")
    ctx.checks = ctx.checks + 1

    -- Spoofed RAID-channel claim must be rejected (claims are whisper-only in TQM2).
    local spoof_name = h.roster[a.spoof_who].name
    local spoof_chunks = h.ns.SyncBus.encode_claim({
        batch_id = batch_id, slot_key = slot_key, choice = "main", reason = "",
    }, "spoof:" .. a.corpse_id)
    for _, ch in ipairs(spoof_chunks) do
        h:fire_all("CHAT_MSG_ADDON", "TigerQM", ch, "RAID", spoof_name .. "-Forever")
    end
    if control == "channel_spoof" then
        cw.claims_by_slot[slot_key][spoof_name:lower()] = {name = spoof_name, claim = "main"}
    end
    assert(cw.claims_by_slot[slot_key][spoof_name:lower()] == nil, "loot_cycle: RAID-channel claim must be rejected")
    ctx.checks = ctx.checks + 1

    -- Send presence and claims (with delays and duplicate packets).
    local final_claims = {}
    final_claims[1] = a.lm_choice
    app.handle_action("lm_claim", slot_key, a.lm_choice)

    for ci, c in ipairs(a.claims) do
        local who_name = h.roster[c.who].name
        final_claims[c.who] = c.choice
        local p_chunks = h.ns.SyncBus.encode_presence({
            addon_version = h.ns.ClientAdapter.ADDON_VERSION, has_data = true,
        }, "p:" .. a.corpse_id .. ":" .. ci)
        for _, ch in ipairs(p_chunks) do
            h:queue_packet(0, "TigerQM", ch, "RAID", who_name .. "-Forever", 1)
        end
        local l_chunks = h.ns.SyncBus.encode_claim({
            batch_id = batch_id, slot_key = slot_key, choice = c.choice, reason = "",
        }, "c:" .. a.corpse_id .. ":" .. ci)
        for _, ch in ipairs(l_chunks) do
            h:queue_packet(c.delay, "TigerQM", ch, "WHISPER", who_name .. "-Forever", c.dups)
        end
    end
    h:step_frame(0.15)
    h:drain_net(true)

    -- Optional mid-claim /reload: claims and window must survive reopen.
    if a.reload_mid_claim then
        h = h:reload()
        api = h.api
        app = h.ns.app
        setup_raid_views(h)
        api.mock.target = "Ragnaros"
        api.mock.target_guid = guid
        api.mock.loot = {{item_id = a.item_id, name = a.item_name, quality = 4, guid = guid}}
        api.mock.loot_count = 1
        h:fire_all("LOOT_OPENED")
        cw = app.state.claim_window
        assert(cw and cw.status == "open", "loot_cycle: claim window lost across mid-claim reload")
        for who_idx, ch_val in pairs(final_claims) do
            local key = h.roster[who_idx].name:lower()
            local saved_c = cw.claims_by_slot[slot_key] and cw.claims_by_slot[slot_key][key]
            assert(saved_c and saved_c.claim == ch_val, "loot_cycle: claim lost across mid-claim reload for " .. key)
        end
        ctx.checks = ctx.checks + 1
    end

    -- Optional raider leaves raid before decision.
    local leaver_idx = a.leaver_pos and a.claims[a.leaver_pos].who or nil
    if leaver_idx then
        local leave_name = h.roster[leaver_idx].name
        for i = #api.mock.roster, 1, -1 do
            if api.mock.roster[i].name == leave_name then
                table.remove(api.mock.roster, i)
                break
            end
        end
        h:fire_all("GROUP_ROSTER_UPDATE")
    end

    -- Decide winners.
    if app.state.claim_window and app.state.claim_window.status == "open" then
        h:step_frame(30)
    end

    -- Oracle: compute expected winner, ledger, group_size from pre-corpse ledgers & qualification.
    local char_by_name = {}
    for _, ch in ipairs(app.state.data.characters) do
        char_by_name[ch.name:lower()] = ch
    end
    local best_idx, best_prio, best_ledger, group_size = nil, math.huge, nil, 0
    local eligible = {}
    local function rank_key(who_idx, ledger_name)
        local row = pre_ledgers[ledger_name][h.roster[who_idx].name:lower()]
        return row.credit, row.turn
    end
    for who_idx, choice in pairs(final_claims) do
        if who_idx ~= leaver_idx and choice ~= "pass" then
            local key = h.roster[who_idx].name:lower()
            local qual = char_by_name[key] and char_by_name[key].qualified == true
            local prio = (choice == "main" and 0 or 2) + (a.prized and not qual and 1 or 0)
            local ledger_name = choice == "offspec" and "offspec" or (a.prized and "prized" or "ordinary")
            if prio < best_prio then
                eligible = {[key] = true}
                best_idx, best_prio, best_ledger, group_size = who_idx, prio, ledger_name, 1
            elseif prio == best_prio then
                eligible[key] = true
                group_size = group_size + 1
                local c1, t1 = rank_key(who_idx, ledger_name)
                local c0, t0 = rank_key(best_idx, best_ledger)
                if (c1 > c0 + 1e-12) or (math.abs(c1 - c0) <= 1e-12 and t1 < t0) then
                    best_idx = who_idx
                end
            end
        end
    end

    local rec = assert(app.state.night_by_slot[slot_key], "loot_cycle: missing night_by_slot record")
    local expected_winner = best_idx and h.roster[best_idx].name or nil
    assert(rec.winner == expected_winner, string.format("loot_cycle: winner mismatch got=%s expected=%s", tostring(rec.winner), tostring(expected_winner)))
    if expected_winner then
        assert(rec.ledger == best_ledger, string.format("loot_cycle: ledger mismatch got=%s expected=%s", tostring(rec.ledger), tostring(best_ledger)))
        assert(rec.status == "give_to", "loot_cycle: expected give_to status, got " .. tostring(rec.status))
    else
        assert(rec.status == "no_claims", "loot_cycle: expected no_claims status, got " .. tostring(rec.status))
    end
    ctx.checks = ctx.checks + 1

    -- Delivery and credit invariants when GiveMasterLoot API is available.
    if expected_winner and type(api.GiveMasterLoot) == "function" then
        local ml_before = #api.master_loot_calls
        app.handle_action("give_item", slot_key)
        assert(#api.master_loot_calls == ml_before + 1, "loot_cycle: GiveMasterLoot not called")
        assert(api.master_loot_calls[#api.master_loot_calls].candidate == expected_winner, "loot_cycle: GiveMasterLoot wrong candidate")

        -- Clear slot, then deliver duplicate LOOT_SLOT_CLEARED + CHAT_MSG_LOOT echo + duplicate G packet.
        api.mock.loot[1] = nil
        h:fire_all("LOOT_SLOT_CLEARED", 1)
        h:fire_all("LOOT_SLOT_CLEARED", 1)
        local link = "|cffa335ee|Hitem:" .. tostring(a.item_id) .. "::::::::60:::::::|h[" .. a.item_name .. "]|h|r"
        h:fire_all("CHAT_MSG_LOOT", expected_winner .. " receives loot: " .. link .. ".")
        local g_chunks = h.ns.SyncBus.encode_given({
            slot_key = slot_key, item_id = a.item_id, name = a.item_name, to = expected_winner, how = "master_loot",
        }, "dup_g:" .. a.corpse_id)
        for _, ch in ipairs(g_chunks) do
            h:fire_all("CHAT_MSG_ADDON", "TigerQM", ch, "RAID", h.roster[2].name .. "-Forever")
        end

        if control == "double_given" then
            api.TigerQuartermasterDB.outbox[#api.TigerQuartermasterDB.outbox + 1] = {
                kind = "given", slot_key = slot_key, to = expected_winner,
            }
        end

        assert(rec.status == "given", "loot_cycle: expected given status, got " .. tostring(rec.status))
        local given_count = count_given_outbox(h, slot_key)
        assert(given_count == 1, "duplicate_given_outbox: expected 1 given event for " .. slot_key .. ", got " .. given_count)
        ctx.checks = ctx.checks + 1

    elseif expected_winner and type(api.GiveMasterLoot) ~= "function" then
        -- Missing master-loot API must degrade gracefully with a hint and still confirm manual CHAT_MSG_LOOT delivery once.
        app.handle_action("give_item", slot_key)
        assert(app.action_hint ~= "", "loot_cycle: missing ML should set guidance hint")
        api.mock.loot[1] = nil
        local link = "|cffa335ee|Hitem:" .. tostring(a.item_id) .. "::::::::60:::::::|h[" .. a.item_name .. "]|h|r"
        h:fire_all("CHAT_MSG_LOOT", expected_winner .. " receives loot: " .. link .. ".")
        h:fire_all("CHAT_MSG_LOOT", expected_winner .. " receives loot: " .. link .. ".")
        assert(rec.status == "given", "loot_cycle: manual delivery did not mark given, got " .. tostring(rec.status))
        local given_count = count_given_outbox(h, slot_key)
        assert(given_count == 1, "duplicate_given_outbox: expected 1 given event for " .. slot_key .. ", got " .. given_count)
        ctx.checks = ctx.checks + 1
    end

    if expected_winner then
        local post = credit_snapshot(h, best_ledger)
        local winner = expected_winner:lower()
        if control == "credit_drift" then post[winner].credit = post[winner].credit + 1 end
        if control == "wrong_recipient" then
            local loser, outsider
            for key in pairs(post) do
                if not eligible[key] then outsider = key
                elseif key ~= winner then loser = key end
            end
            if loser and outsider then
                post[loser].credit = post[loser].credit - 1 / group_size
                post[outsider].credit = post[outsider].credit + 1 / group_size
            end
        end
        for key, before in pairs(pre_ledgers[best_ledger]) do
            local delta = assert(post[key]).credit - before.credit
            local expected = (eligible[key] and 1 / group_size or 0) - (key == winner and 1 or 0)
            assert(math.abs(delta - expected) < 1e-9,
                string.format("credit_conservation_violated: %s delta=%.6f expected=%.6f", key, delta, expected))
        end
        ctx.checks = ctx.checks + 1
        if a.reload_after_give then
            h = h:reload()
            api = h.api
            app = h.ns.app
            setup_raid_views(h)
            local restored = assert(app.state.night_by_slot[slot_key], "loot_cycle: award lost after post-give reload")
            assert(restored.winner == expected_winner, "loot_cycle: winner changed after reload")
            assert(restored.status == "given", "loot_cycle: given status lost after reload")
            assert(count_given_outbox(h, slot_key) == 1, "loot_cycle: outbox given count changed after reload")
            local reloaded_post = credit_snapshot(h, best_ledger)
            for key, after_row in pairs(post) do
                assert(math.abs(reloaded_post[key].credit - after_row.credit) < 1e-9, "loot_cycle: credit drifted across reload for " .. key)
                assert(reloaded_post[key].turn == after_row.turn, "loot_cycle: turn drifted across reload for " .. key)
            end
            ctx.checks = ctx.checks + 1
        end
    end

    api.mock.loot = {}
    api.mock.loot_count = 0
    h:fire_all("LOOT_CLOSED")
    api.mock.roster = orig_roster
    h:fire_all("GROUP_ROSTER_UPDATE")
    h:set_restricted(saved_restricted)
    api.mock.restrict_loot = saved_restrict_loot
    api.mock.chat_lockdown = saved_chat_lock
    if saved_combat then
        api.mock.in_combat = true
        h:fire_all("PLAYER_REGEN_DISABLED")
    end
    return h
end

local function run_restricted_probe(h, a, ctx, control)
    local api = h.api
    local Client = h.ns.ClientAdapter
    local prev_mode = h:get_restricted()
    local prev_restrict_loot = api.mock.restrict_loot
    local prev_master_id = api.mock.master_raid_id
    local orig_roster = W.deep_copy(api.mock.roster)

    h:set_restricted(a.mode)
    if a.probe_kind == "hidden_ml" then
        -- Hide master looter entry: ClientAdapter.read_roster must NOT transfer authority to raid leader.
        local test_roster = W.deep_copy(h.roster)
        test_roster[1].is_ml = false
        test_roster[2].is_ml = true
        test_roster[2].hidden = true
        api.mock.master_raid_id = nil
        api.mock.roster = test_roster
        h:set_restricted("partial")
        local _, visible, info = Client.read_roster(api)
        assert(not info.active_lm, "hidden_ml_transfer: hidden ML must not transfer authority to raid leader")
        assert(#visible == #test_roster - 1, "hidden_ml_transfer: hidden roster row must be filtered")
        h:fire_all("GROUP_ROSTER_UPDATE")
        ctx.checks = ctx.checks + 1
    elseif a.probe_kind == "secret_loot_open" then
        api.mock.restrict_loot = true
        api.mock.loot = {{item_id = 17063, name = "Band of Accuria", quality = 4}}
        api.mock.loot_count = 1
        h:fire_all("LOOT_OPENED")
        h:fire_all("LOOT_SLOT_CLEARED", a.mode == "proxy" and W.SECRET_PROXY or W.SECRET_NUM)
        h:fire_all("LOOT_CLOSED")
        api.mock.loot = {}
        api.mock.loot_count = 0
        ctx.checks = ctx.checks + 1
    elseif a.probe_kind == "secret_events" then
        local sv = a.mode == "proxy" and W.SECRET_PROXY or W.SECRET_STR
        local sn = a.mode == "proxy" and W.SECRET_PROXY or W.SECRET_NUM
        h:fire_all("CHAT_MSG_LOOT", sv)
        h:fire_all("UI_INFO_MESSAGE", sn, sv)
        h:fire_all("UNIT_AURA", sv)
        h:fire_all("UNIT_AURA", "raid2")
        h:step_frame(0.15)
        ctx.checks = ctx.checks + 1
    elseif a.probe_kind == "secret_spells" then
        assert(Client.spell_name(api, 99999) == nil or a.mode ~= "typed", "secret_spells: secret spell name leaked")
        assert(Client.spell_cooldown_left(api, 871) == nil or a.mode == "partial", "secret_spells: secret cooldown leaked")
        assert(Client.spell_icon(api, 99999) == nil or a.mode ~= "typed", "secret_spells: secret icon leaked")
        ctx.checks = ctx.checks + 1
    end

    if control == "secret_leak" then
        local f = h:main_frame() or h.api.frames[1]
        if f and f.fonts and f.fonts[1] then f.fonts[1]:SetText("Leaked " .. W.SECRET_STR) end
    elseif control == "bad_text" then
        local f = h:main_frame() or h.api.frames[1]
        if f and f.fonts and f.fonts[1] then f.fonts[1]:SetText({}) end
    end

    local errors = h:collect_errors()
    assert(#errors == 0, table.concat(errors, ", "))
    api.mock.roster = orig_roster
    api.mock.master_raid_id = prev_master_id
    api.mock.restrict_loot = prev_restrict_loot
    h:set_restricted(prev_mode)
    return h
end

local function run_packet_storm(h, a, ctx)
    local rt = h.ns.app.raid_tools
    local RT = h.ns.RaidTools
    local Strategy = h.ns.Strategy
    if a.kind == "cooldowns" and RT then
        for i = 2, math.min(40, 1 + a.count) do
            local sender = h.roster[i].name .. "-Forever"
            local st = RT.encode_state({{key = "rebirth", left = i * 5}, {key = "shieldwall", left = 120}})
            local cast = RT.encode_cast("shieldwall", 1800, h.roster[1].name)
            h:queue_packet(0.02, "TigerQMT", st, "RAID", sender, 2)
            h:queue_packet(0.05, "TigerQMT", cast, "RAID", sender, 2)
        end
        h:step_frame(0.1)
        h:drain_net(true)
        ctx.checks = ctx.checks + 1
    elseif a.kind == "strategy_edit_monotonic" and Strategy and rt then
        local base = Strategy.find("wednesday", "ragnaros")
        if base then
            -- Use raid assistant #3 (visible even when #2 is hidden by restricted_mode; self #1 is ignored by RaidTools).
            local writer = h.roster[3].name .. "-Forever"
            local old_id = a.edit_seq * 10 + 1
            local new_id = a.edit_seq * 10 + 2
            local old_body = "SUMMARY: Old plan " .. a.edit_seq .. ".\n## Pull\n- Stack."
            local new_body = "SUMMARY: New plan " .. a.edit_seq .. ".\n## Pull\n- Spread."
            local old_chunks = assert(Strategy.encode_edit("wednesday", "ragnaros", base.id, old_id, old_body))
            local new_chunks = assert(Strategy.encode_edit("wednesday", "ragnaros", base.id, new_id, new_body))
            -- Deliver old, then newer out-of-order, then replay old; replayed old edit must not replace newer.
            for _, seq in ipairs({old_chunks, new_chunks, old_chunks}) do
                local start_i = seq == new_chunks and #seq or 1
                local stop_i = seq == new_chunks and 1 or #seq
                local step_i = seq == new_chunks and -1 or 1
                for i = start_i, stop_i, step_i do
                    h:fire_all("CHAT_MSG_ADDON", "TigerQMT", seq[i], "RAID", writer)
                end
            end
            local cur = Strategy.find("wednesday", "ragnaros")
            assert(cur and cur.summary == ("New plan " .. a.edit_seq .. "."),
                "strategy_edit_monotonic: old edit overwrote newer edit, got=" .. tostring(cur and cur.summary))
            ctx.checks = ctx.checks + 1
        end
    elseif a.kind == "version_noise" then
        h:fire_all("CHAT_MSG_ADDON", "TigerQMV", "V1|0.14.12", "GUILD", h.roster[2].name .. "-Forever")
        h:fire_all("CHAT_MSG_ADDON", "TigerQMV", "V1|bad;text|drop", "GUILD", h.roster[3].name .. "-Forever")
        h:fire_all("CHAT_MSG_ADDON", "TigerQM", "TQM1|bad|1/1|P|0.1.0|1", "RAID", h.roster[4].name .. "-Forever")
        ctx.checks = ctx.checks + 1
    elseif a.kind == "checks_burst" and rt and RT then
        rt:command("pullcheck")
        local pnonce = rt.check and rt.check.nonce
        local pid = rt.check and rt.check.rules and rt.check.rules.id
        if pnonce and pid then
            for i = 2, math.min(40, 1 + a.count) do
                local body = string.format("C1|a|%s|%d|92|1110|10|140", pnonce, pid)
                h:queue_packet(0.01, "TigerQMT", body, "WHISPER", h.roster[i].name .. "-Forever", 2)
            end
            h:step_frame(0.1)
            h:drain_net(true)
        end
        ctx.checks = ctx.checks + 1
    else
        for i = 1, a.count do
            h:fire_all("CHAT_MSG_ADDON", "DBM5", "V\t" .. i .. "\tpayload", "RAID", h.roster[(i % 39) + 2].name .. "-Forever")
        end
        ctx.checks = ctx.checks + 1
    end
    return h
end

local function run_ui_interact(h, a, ctx)
    local app = h.ns.app
    if not (app.view and app.view:is_shown()) then
        h:command("")
    end
    if a.page == "crafts" then
        h:command("crafts")
        app.handle_action("craft_query", a.craft_query)
    elseif a.page == "standings" or a.page == "history" then
        h:command(a.page)
    elseif a.page == "loot" then
        h:command("loot")
    elseif a.page == "settings" then
        h:command("settings")
    else
        app.handle_action("open_" .. a.page)
    end
    if app.strategy_view and app.strategy_view.set_filter then
        app.strategy_view:set_filter(a.strat_filter)
    end
    if a.do_demo_roundtrip and not (app.state and app.state.claim_window and app.state.claim_window.status == "open")
        and not h.api.mock.in_combat
    then
        local live_db = h.api.TigerQuartermasterDB
        local outbox_before = #(live_db.outbox or {})
        local sent_before = #h.api.sent_addon
        h:command("demo")
        app.handle_action("open_strategy")
        app.handle_action("demo_exit")
        assert(h.api.TigerQuartermasterDB == live_db, "demo_isolation: live DB replaced")
        assert(#(live_db.outbox or {}) == outbox_before, "demo_isolation: demo mutated live outbox")
        assert(#h.api.sent_addon == sent_before, "demo_isolation: demo sent live addon packets")
        ctx.checks = ctx.checks + 1
    end
    return h
end

local function execute_step(h, a, ctx, control)
    local api = h.api
    local app = h.ns.app
    local Client = h.ns.ClientAdapter

    if a.op == "tick" then
        for _ = 1, a.frames do h:step_frame(a.dt) end
    elseif a.op == "combat_toggle" then
        api.mock.in_combat = a.enter == true
        api.mock.chat_lockdown = a.chat_lockdown == true
        h:fire_all(a.enter and "PLAYER_REGEN_DISABLED" or "PLAYER_REGEN_ENABLED")
        if a.check_reload_guard then
            local blocked = Client.reload_blocked(api)
            if a.enter then
                assert(blocked == true, "combat_reload_guard: reload must be blocked in combat")
            end
            local reason = Client.orders_reload_reason(api)
            assert(reason == "raid" or reason == "instance" or reason == "combat",
                "combat_reload_guard: expected raid/instance/combat reason, got " .. tostring(reason))
            ctx.checks = ctx.checks + 1
        end
    elseif a.op == "encounter_toggle" then
        if a.start then
            api.mock.in_combat = true
            h:fire_all("PLAYER_REGEN_DISABLED")
            h:fire_all("ENCOUNTER_START", 672, "Ragnaros", 9, 40)
            for i = 1, a.damaged do h.units["raid" .. i].hp = 3100 end
            for _ = 1, a.frames do h:step_frame(0.1) end
        else
            h:fire_all("ENCOUNTER_END", 672, "Ragnaros", 9, 40, 1)
            for i = 1, 40 do h.units["raid" .. i].hp = 5000 end
            api.mock.in_combat = false
            h:fire_all("PLAYER_REGEN_ENABLED")
            h:step_frame(0.1)
        end
    elseif a.op == "roster_churn" then
        local m = api.mock.roster[a.member_idx]
        if m then
            if a.kind == "offline" then
                m.online = not m.online
                h:fire_all("UNIT_CONNECTION", "raid" .. a.member_idx, m.online)
            elseif a.kind == "dead" then
                m.dead = not m.dead
                if h.units["raid" .. a.member_idx] then h.units["raid" .. a.member_idx].dead = m.dead end
            elseif a.kind == "subgroup" then
                m.subgroup = a.target_subgroup
            elseif a.kind == "leave_return" then
                local removed = table.remove(api.mock.roster, a.member_idx)
                h:fire_all("GROUP_ROSTER_UPDATE")
                table.insert(api.mock.roster, a.member_idx, removed)
            end
            h:fire_all("GROUP_ROSTER_UPDATE")
        end
    elseif a.op == "visibility_flip" then
        h:set_restricted(a.restricted)
        api.mock.restrict_loot = a.restrict_loot == true
        if a.toggle_hub then h:command("") end
        if app.strategy_view and app.strategy_view.frame then
            if a.toggle_strategy then
                if app.strategy_view.frame:IsShown() then
                    app.strategy_view.frame:Hide()
                else
                    app.strategy_view.frame:Show()
                end
            end
            app.strategy_view.frame.mouse_over = a.hover_strategy == true
        end
        h:step_frame(0.1)
    elseif a.op == "restricted_probe" then
        h = run_restricted_probe(h, a, ctx, control)
    elseif a.op == "loot_cycle" then
        h = run_loot_cycle(h, a, ctx, control)
    elseif a.op == "legendary_copies" then
        local Store, Bus = h.ns.Store, h.ns.SyncBus
        local now = Legendary.NOW + a.idx
        if a.variant == 1 then
            Legendary.two_copies(Store, Bus, a.idx, now, a.copies, true)
        else
            local old = Legendary.state(Store, Legendary.ML, Legendary.package())
            Store.on_loot_opened(old, "Synthetic boss", {Legendary.drop(1, "Creature-nightly")}, now)
            Store.tick(old, now)
            local old_offer = Store.chain_active_offer(old)
            if a.variant == 2 then
                local next = Legendary.takeover(Store, Bus, old, now + 65, true)
                Store.on_loot_opened(next, "Synthetic boss", {Legendary.drop(3, "Creature-nightly")}, now + 65)
                Store.tick(next, now + 65)
                local offer = Store.chain_active_offer(next)
                assert(offer and offer.code == old_offer.code and offer.deadline == now + 125, "stale handoff renews the same code")
                assert(Legendary.accept(Store, next, now + 66, "pass"))
                Store.tick(next, now + 66)
                assert(Store.chain_active_offer(next).main == Legendary.B, "renewed pass advances the list")
            else
                local next = Legendary.state(Store, Legendary.NEXT, old.data, nil, true)
                Store.on_remote_presence(next, {addon_version = old.addon_version, has_data = true, install_id = old.db.install_id,
                    chain_rseq = old.chain_walk.rseq}, Legendary.ML, now)
                assert(Store.on_chain_offer(next, Legendary.packet(Bus, "CO", old.chain_send_offer, Legendary.ML, 60), Legendary.ML, now))
                local handoff = assert(Store.take_over(next, Legendary.NEXT, now + 65))
                assert(handoff.held_copy == old_offer.copy_key and not handoff.chain_status, "missing status names the prior offer")
                Store.on_loot_opened(next, "Synthetic boss", {Legendary.drop(3, "Creature-nightly")}, now + 65)
                Store.tick(next, now + 65)
                local offer = assert(Store.chain_active_offer(next), "handoff without status opens a fresh offer")
                assert(offer.main == old_offer.main and offer.code ~= old_offer.code and offer.deadline == now + 125,
                    "handoff without status gives a fresh 60-second code")
                assert(not Store.chain_reply(next, {copy_key = offer.copy_key, offer_no = offer.offer_no,
                    code = old_offer.code, answer = "pass"}, old_offer.main, "whisper", now + 66),
                    "old offer code must be refused after missing-status renewal")
            end
        end
        ctx.checks = ctx.checks + 1
    elseif a.op == "packet_storm" then
        h = run_packet_storm(h, a, ctx)
    elseif a.op == "aura_cast_burst" then
        for i = 1, a.auras do
            local unit = (i % 7 == 1) and "player" or ("raid" .. (((i - 1) % 40) + 1))
            h:fire_all("UNIT_AURA", unit)
        end
        for i = 1, a.casts do
            local spell_id = (a.tracked_cast and i == 1) and 871 or 23881
            local guid = "Cast-0-" .. a.idx .. "-" .. i
            h:fire_all("UNIT_SPELLCAST_SENT", "player", "Ragnaros", guid, spell_id)
            h:fire_all("UNIT_SPELLCAST_SUCCEEDED", "player", guid, spell_id)
        end
    elseif a.op == "ui_interact" then
        h = run_ui_interact(h, a, ctx)
    elseif a.op == "reload" then
        local outbox_before = #(api.TigerQuartermasterDB and api.TigerQuartermasterDB.outbox or {})
        h = h:reload()
        setup_raid_views(h)
        if a.reopen_hub then h:command("") end
        local outbox_after = #(h.api.TigerQuartermasterDB and h.api.TigerQuartermasterDB.outbox or {})
        assert(outbox_after >= outbox_before, "reload: outbox shrank across reload")
        ctx.checks = ctx.checks + 1
    end

    assert_clean(h, "step=" .. tostring(a.idx) .. " " .. tostring(a.op))
    return h
end

function M.execute(plan, opts)
    opts = opts or {}
    local actions = opts.actions or plan.actions
    local limit = math.min(#actions, opts.stop_at or #actions)
    local control = opts.control
    local ctx = {checks = 0}

    local boot_opts = W.deep_copy(plan.boot_opts or {})
    local h = W.boot_raid(boot_opts)
    h:boot_ready()
    setup_raid_views(h)
    local init_errs = h:collect_errors()
    if #init_errs > 0 then
        return {
            ok = false,
            steps_run = 0,
            total_steps = limit,
            failing_step = 0,
            err = "boot: " .. table.concat(init_errs, "; "),
            checks = 0,
        }
    end

    for i = 1, limit do
        local a = actions[i]
        local ok, res = pcall(execute_step, h, a, ctx, control)
        if not ok then
            return {
                ok = false,
                steps_run = i,
                total_steps = limit,
                failing_step = a.idx or i,
                failing_pos = i,
                failing_action = a,
                err = tostring(res),
                checks = ctx.checks,
            }
        end
        h = res
    end

    return {
        ok = true,
        steps_run = limit,
        total_steps = limit,
        checks = ctx.checks,
        frames_total = #h.api.frames,
    }
end

-- Deterministic delta debugging (ddmin) shrinker over a failing generated action list.
function M.shrink(plan, fail_result, opts)
    opts = opts or {}
    local max_trials = 40
    local target_sig = error_signature(fail_result.err)
    local prefix_len = fail_result.failing_pos or #plan.actions
    local current = {}
    for i = 1, prefix_len do current[i] = plan.actions[i] end

    local trials = 0
    local function reproduces(candidate)
        if #candidate == 0 or trials >= max_trials then return false end
        trials = trials + 1
        local res = M.execute(plan, {actions = candidate, control = opts.control})
        if not res.ok and error_signature(res.err) == target_sig then
            return true
        end
        return false
    end

    -- Fast path: test the single failing action by itself first.
    if #current > 1 then
        local solo = {current[#current]}
        if reproduces(solo) then
            current = solo
        end
    end

    local n = 2
    while #current > 1 and trials < max_trials do
        local reduced = false
        local chunk_size = math.ceil(#current / n)
        for c = 0, n - 1 do
            if trials >= max_trials then break end
            local start_i = c * chunk_size + 1
            local end_i = math.min(#current, (c + 1) * chunk_size)
            if start_i <= #current then
                local complement = {}
                for i = 1, #current do
                    if i < start_i or i > end_i then
                        complement[#complement + 1] = current[i]
                    end
                end
                if #complement > 0 and #complement < #current and reproduces(complement) then
                    current = complement
                    n = math.max(2, n - 1)
                    reduced = true
                    break
                end
            end
        end
        if not reduced then
            if n >= #current then break end
            n = math.min(#current, n * 2)
        end
    end

    local indices = {}
    for i = 1, #current do indices[i] = current[i].idx end
    return {
        original_len = prefix_len,
        shrunk_len = #current,
        trials = trials,
        actions = current,
        indices = indices,
    }
end

return M
