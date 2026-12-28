-- Representative 40-player performance measurements and budgets (no production GC changes).
local qa_dir = (debug.getinfo(1, "S").source:match("^@(.+)[/\\][^/\\]+$") or "addon/test/qa")
local W = dofile(qa_dir .. "/world.lua")

local M = {}

local function summarize(samples)
    local copy = {}
    for i = 1, #samples do copy[i] = samples[i] end
    table.sort(copy)
    return {
        min = copy[1] or 0,
        p50 = copy[math.ceil(#copy / 2)] or 0,
        max = copy[#copy] or 0,
    }
end

local shared_fixtures = nil
local function get_fixtures()
    if shared_fixtures then return shared_fixtures end
    local probe = W.boot_raid({crafts = false, ledger_data = false, strategies = false, calendar = false})
    shared_fixtures = W.shared_fixtures(probe.ns.Crafts)
    return shared_fixtures
end

local function boot_session(extra)
    local fx = get_fixtures()
    local opts = {
        base_roster = fx.roster,
        roster = fx.roster,
        data = W.deep_copy(fx.data),
        ledger_data = fx.ledger_data,
        strategies = fx.strategies,
        calendar = fx.calendar,
        crafts = fx.crafts_dl,
        register_unit_event = true,
    }
    for k, v in pairs(extra or {}) do opts[k] = v end
    local h = W.boot_raid(opts)
    h:boot_ready()
    local app = h.ns.app
    local rt = app.raid_tools
    local wed = app.strategy_source.find("wednesday", "ragnaros")
    assert(wed, "ragnaros strategy missing")
    app.strategy_pick = {night = "wednesday", boss_key = "ragnaros", id = wed.id}
    app.strategy_view:open(wed)
    rt:cooldown_groups(h:get_clock_f(), true)
    -- Advance 12s so one-time startup timers (craft roster +5s, version hello +10s) settle before steady-state measurement.
    -- The craft files are read over several frames first.
    for _ = 1, 200 do
        if not app.craft_read then break end
        h:step_frame(0.05)
    end
    for _ = 1, 24 do h:step_frame(0.5) end
    rt:render()
    assert(rt.cooldowns and rt.cooldowns.frame:IsShown(), "cooldowns HUD did not show")
    assert(rt.bar and rt.bar.frame:IsShown(), "lead bar did not show")
    assert(app.strategy_view.frame:IsShown(), "strategy window did not show")
    return h
end

local function open_crafts()
    local h = boot_session({})
    local ov = h.ns.Crafts.overview(h.ns.app.crafts, h.api.time())
    assert(ov.total_crafters >= 59 and ov.total_recipes >= 500, "60-crafter hydration failed")
    h:command("crafts")
    h.ns.app.handle_action("craft_query", "flask")
    h.ns.app.handle_action("craft_query", "")
    h.ns.app.handle_action("craft_landing_action", "all_recipes")
    h.ns.app.handle_action("craft_scroll", 1)
    h.ns.app.handle_action("craft_query", "")
    return {h = h}
end

-- Upvalue sink used ONLY when --control retained_leak is explicitly invoked.
local retained_leak_sink = {}

local function apply_perf_control(h, scenario_name, control)
    if not control or scenario_name ~= "raid40_idle_tick" then return end
    if control == "frame_leak" then
        for i = 1, 25 do
            h.api.CreateFrame("Frame", nil, h.api.UIParent)
        end
    elseif control == "alloc_spike" then
        local scratch
        for i = 1, 8000 do
            scratch = {i, i + 1, i + 2, "alloc_" .. tostring(i)}
        end
        return scratch
    elseif control == "retained_leak" then
        for i = 1, 2000 do
            retained_leak_sink[#retained_leak_sink + 1] = {i, string.rep("x", 96)}
        end
    elseif control == "ui_thrash" then
        local f = (h.ns.app and h.ns.app.strategy_view and h.ns.app.strategy_view.frame) or h:main_frame() or h.api.frames[1]
        local fs = f and f.fonts and f.fonts[1]
        if not fs then fs = f:CreateFontString(nil, "OVERLAY", "GameFontNormal") end
        for _ = 1, 5000 do
            fs:SetText("thrash")
        end
    end
end

-- At 60 frames per second, send ten raid aura events and two target events each second.
local function aura_events(h, frame)
    if frame % 6 == 0 then h:fire_all("UNIT_AURA", "raid" .. ((frame / 6) % 40 + 1)) end
    if frame % 30 == 0 then h:fire_all("UNIT_AURA", "target") end
end

-- Budgets are calibrated from 5-run empirical measurements; see report for baseline numbers and limiters.
M.SCENARIOS = {
    {
        name = "raid40_idle_tick",
        unit = "frame",
        budget = {
            max_alloc_b_op = 32,
            max_retained_kb = 4,
            max_frames_created = 0,
            max_ui_ops = 0,
            advisory_us_op = 25,
        },
        setup = function()
            local h = boot_session({})
            h.ns.app.strategy_view.frame.mouse_over = false
            for _ = 1, 10 do h:step_frame(1 / 60) end
            return {h = h}
        end,
        work = function(ctx)
            local h = ctx.h
            local dt = 1 / 60
            for _ = 1, 300 do
                h:step_frame(dt)
            end
            return 300
        end,
        verify = function(ctx)
            assert(ctx.h.ns.app.raid_tools.cooldowns.frame:IsShown(), "cooldowns HUD hidden during idle")
            assert(ctx.h.metrics.on_update_calls >= 600, "OnUpdate did not run for main + raid_tools")
        end,
    },
    {
        name = "raid40_boss_combat",
        unit = "frame",
        budget = {
            max_alloc_b_op = 1800,
            max_retained_kb = 96,
            max_frames_created = 0,
            max_ui_ops = 64,
            advisory_us_op = 80,
        },
        setup = function()
            local h = boot_session({})
            local rt = h.ns.app.raid_tools
            h.ns.app.strategy_view.frame.mouse_over = false
            h.api.mock.in_combat = true
            h:fire_all("PLAYER_REGEN_DISABLED")
            h:fire_all("ENCOUNTER_START", 672, "Ragnaros", 9, 40)
            for i = 1, 30 do h.units["raid" .. i].hp = 3200 end
            local t = h:get_clock_f()
            local n = 0
            for _, row in pairs(rt.cds) do
                if n < 15 then
                    row.reported, row.at, row.left, row.cd = true, t, 120 + n * 10, 180
                    n = n + 1
                end
            end
            rt._cd_dirty = true
            rt:render()
            for _ = 1, 10 do h:step_frame(1 / 60) end
            return {h = h, rt = rt}
        end,
        work = function(ctx)
            local h = ctx.h
            local dt = 1 / 60
            for i = 1, 180 do
                aura_events(h, i)
                if i == 60 then
                    h.units.raid2.debuffs = {{name = "Mortal Strike"}}
                    h:fire_all("UNIT_AURA", "raid2")
                end
                if i % 30 == 0 then
                    local u = h.units["raid" .. ((i / 30) % 30 + 1)]
                    u.hp = 2800 + (i % 7) * 200
                end
                h:step_frame(dt)
            end
            return 180
        end,
        verify = function(ctx)
            assert(ctx.rt.live.debuffs[ctx.h.roster[2].name][1] == "Mortal Strike", "combat missed a changed debuff")
            assert(ctx.rt.live_pull ~= nil, "live_pull missing during boss combat")
            assert(ctx.rt.live and ctx.rt.live.hist[ctx.h.roster[1].name], "raid health history not sampled")
        end,
    },
    {
        name = "storm_foreign_chat_and_auras",
        unit = "event",
        budget = {
            max_alloc_b_op = 24,
            max_retained_kb = 4,
            max_frames_created = 0,
            max_ui_ops = 0,
            advisory_us_op = 25,
        },
        setup = function()
            local h = boot_session({})
            local units = {"player"}
            for i = 1, 40 do units[i + 1] = "raid" .. i end
            local guids = {}
            for i = 1, 200 do guids[i] = "Cast-0-" .. i end
            -- Warm up once so lazy caches exist before measurement.
            h:fire_all("CHAT_MSG_ADDON", "DBM5", "V\t0\twarm", "RAID", "Blair Oak-Forever")
            h:fire_all("UNIT_AURA", "raid2")
            h:fire_all("UNIT_SPELLCAST_SUCCEEDED", "player", "Cast-0-0", 23881)
            return {h = h, units = units, guids = guids}
        end,
        work = function(ctx)
            local h, units, guids = ctx.h, ctx.units, ctx.guids
            for _ = 1, 1000 do
                h:fire_all("CHAT_MSG_ADDON", "DBM5", "V\t12345\tpayload", "RAID", "Blair Oak-Forever")
            end
            for i = 1, 400 do
                h:fire_all("UNIT_AURA", units[((i - 1) % #units) + 1])
            end
            for i = 1, 200 do
                h:fire_all("UNIT_SPELLCAST_SUCCEEDED", "player", guids[i], 23881)
            end
            return 1600
        end,
        verify = function(ctx)
            assert(ctx.h.ns.app.last_error == "none", "storm caused error")
        end,
    },
    {
        name = "storm_loot_40man_claims",
        unit = "claim",
        budget = {
            max_alloc_b_op = 68000,
            max_retained_kb = 96,
            max_frames_created = 0,
            max_ui_ops = 2600,
            advisory_us_op = 900,
        },
        setup = function()
            local loot = {
                {item_id = 17063, name = "Band of Accuria", quality = 4},
                {item_id = 19137, name = "Onslaught Girdle", quality = 4},
                {item_id = 18821, name = "Quick Strike Ring", quality = 4},
                {item_id = 17103, name = "Azuresong Mageblade", quality = 4},
            }
            local h = boot_session({loot = loot})
            h:command("")
            h:fire_all("LOOT_OPENED")
            local cw = assert(h.ns.app.state.claim_window, "claim window did not open")
            local SyncBus = h.ns.SyncBus
            local packets = {}
            local choices = {"main", "offspec", "pass"}
            for i = 2, 40 do
                local sender = h.roster[i].name .. "-Forever"
                for si, slot in ipairs(cw.slot_keys) do
                    local ch = choices[((i + si) % 3) + 1]
                    local chunks = SyncBus.encode_claim({
                        batch_id = cw.batch_id, slot_key = slot, choice = ch, reason = "",
                    }, "p:" .. i .. ":" .. si)
                    for _, body in ipairs(chunks) do
                        packets[#packets + 1] = {sender = sender, body = body}
                    end
                end
            end
            return {h = h, packets = packets, cw = cw}
        end,
        work = function(ctx)
            local h, packets = ctx.h, ctx.packets
            for i = 1, #packets do
                local p = packets[i]
                h:fire_all("CHAT_MSG_ADDON", "TigerQM", p.body, "WHISPER", p.sender)
                if i % 6 == 0 then h:step_frame(1 / 60) end
            end
            h:step_frame(1 / 60)
            return #packets
        end,
        verify = function(ctx)
            assert(not ctx.h.ns.app.claim_redraw, "claim_redraw left pending")
            local slot1 = ctx.cw.slot_keys[1]
            local count = 0
            for _ in pairs(ctx.cw.claims_by_slot[slot1] or {}) do count = count + 1 end
            assert(count == 39, "expected 39 claims on slot 1, got " .. count)
        end,
    },
    {
        name = "storm_checks_40man",
        unit = "reply",
        budget = {
            max_alloc_b_op = 40000,
            max_retained_kb = 460,
            max_frames_created = 0,
            max_ui_ops = 6200,
            advisory_us_op = 600,
        },
        setup = function()
            local h = boot_session({})
            local rt = h.ns.app.raid_tools
            local RT = h.ns.RaidTools
            h:command("")
            h.ns.app.handle_action("open_checks")
            local gear_slots = {}
            for i, gs in ipairs(RT.GEAR_SLOTS) do
                gear_slots[i] = {slot = gs.slot, item_id = 16800 + gs.slot, enchant_id = 1900, durability = 88}
            end
            rt:command("pullcheck")
            local pnonce, pid = rt.check.nonce, rt.check.rules.id
            rt:command("gearcheck")
            local gnonce = rt.gear.nonce
            rt:command("addoncheck")
            local anonce = rt.addons.nonce
            local packets = {}
            for i = 2, 40 do
                local sender = h.roster[i].name .. "-Forever"
                packets[#packets + 1] = {sender = sender, body = string.format("C1|a|%s|%d|92|1110|10|140", pnonce, pid)}
                local parts = RT.encode_gear(gnonce, h.roster[i].class, gear_slots, {main = {id = 1824, minutes = 45}})
                for _, part in ipairs(parts) do
                    packets[#packets + 1] = {sender = sender, body = part}
                end
                packets[#packets + 1] = {sender = sender, body = RT.encode_addon_answer(anonce, "0.14.12", 1, {})}
            end
            return {h = h, rt = rt, packets = packets}
        end,
        work = function(ctx)
            local h, packets = ctx.h, ctx.packets
            for i = 1, #packets do
                local p = packets[i]
                h:fire_all("CHAT_MSG_ADDON", "TigerQMT", p.body, "WHISPER", p.sender)
                if i % 6 == 0 then h:step_frame(1 / 60) end
            end
            h:step_frame(1 / 60)
            return #packets
        end,
        verify = function(ctx)
            assert(not ctx.rt.check_reply_pending, "check_reply_pending left dirty")
            assert(ctx.rt.gear.by_name[ctx.h.roster[40].name].answered == true, "gear check reply not applied")
        end,
    },
    {
        name = "raid40_groups_open",
        unit = "frame",
        budget = {
            max_alloc_b_op = 1800,
            max_retained_kb = 16,
            max_frames_created = 0,
            max_ui_ops = 400,
            advisory_us_op = 40,
        },
        setup = function()
            local h = boot_session({})
            h:command("")
            h.ns.app.handle_action("open_groups")
            for _ = 1, 150 do h:step_frame(1 / 60) end
            return {h = h, buffs = h.ns.app.raid_tools:buff_auras(h.roster)}
        end,
        work = function(ctx)
            local h = ctx.h
            h.units.raid2.buffs = {{name = "Power Infusion", spellId = 10060}}
            for i = 1, 360 do
                aura_events(h, i)
                h:step_frame(1 / 60)
                if i == 150 then ctx.refreshed = ctx.buffs[h.roster[2].name]["Power Infusion"] end
            end
            return 360
        end,
        verify = function(ctx)
            local app = ctx.h.ns.app
            assert(ctx.refreshed, "Groups missed a changed buff")
            assert(ctx.h:main_frame():IsShown() and app.raid_tools.groups.panel:IsShown(), "Groups closed during refresh")
            assert(ctx.h.metrics.on_update_calls >= 720, "frame updates stopped")
        end,
    },
    {
        name = "ui_crafts_broad_search",
        unit = "search",
        budget = {
            max_alloc_b_op = 7000000,
            max_retained_kb = 16,
            max_frames_created = 0,
            max_ui_ops = 400,
            advisory_us_op = 25000,
        },
        setup = open_crafts,
        work = function(ctx)
            ctx.h.ns.app.handle_action("craft_query", "f")
            return 1
        end,
        verify = function(ctx)
            local view = ctx.h.ns.app.view
            assert(view.craft_query == "f" and view.craft_scroll_max + #view.crafts_panel.list_rows == 4732, "broad search lost matches")
            assert(view.crafts_panel.list_rows[1].title.text == "Bags Formula 20011", "first recipe changed")
        end,
    },
    {
        name = "ui_crafts_60c_search_scroll",
        unit = "ui_op",
        budget = {
            max_alloc_b_op = 1200000,
            max_retained_kb = 16,
            max_frames_created = 0,
            max_ui_ops = 4000,
            advisory_us_op = 25000,
        },
        setup = open_crafts,
        work = function(ctx)
            local app = ctx.h.ns.app
            local queries = {"f", "fl", "fla", "flas", "flask", "", "elixir"}
            for i = 1, #queries do
                app.handle_action("craft_query", queries[i])
                if queries[i] == "flask" then
                    assert(app.view.craft_query == "flask" and app.view.crafts_panel.list_rows[1].title.text:find("Flasks", 1, true),
                        "craft search did not show a result")
                end
            end
            app.handle_action("craft_query", "")
            app.handle_action("craft_landing_action", "all_recipes")
            local first = app.view.crafts_panel.list_rows[1].key
            for _ = 1, 15 do
                app.handle_action("craft_scroll", 1)
            end
            assert(app.view.craft_scroll == 15 and app.view.crafts_panel.list_rows[1].key ~= first,
                "craft scroll did not move the list")
            return #queries + 2 + 15
        end,
        verify = function(ctx)
            assert((ctx.h.ns.app.view.craft_scroll_max or 0) > 20, "crafts list did not populate")
        end,
    },
    {
        name = "ui_strategy_and_overview",
        unit = "ui_op",
        budget = {
            max_alloc_b_op = 80000,
            max_retained_kb = 24,
            max_frames_created = 0,
            max_ui_ops = 7000,
            advisory_us_op = 1600,
        },
        setup = function()
            local h = boot_session({})
            h:command("")
            h.ns.app.handle_action("open_overview")
            local sv = h.ns.app.strategy_view
            -- Warm up both Strategy and Overview renders so pool frames exist.
            sv.frame.scripts.OnMouseWheel(sv.frame, -1)
            sv:set_filter("all")
            h.ns.app.raid_tools:render_overview()
            return {h = h, sv = sv, rt = h.ns.app.raid_tools}
        end,
        work = function(ctx)
            local sv, rt = ctx.sv, ctx.rt
            for s = 1, 20 do
                sv.frame.scripts.OnMouseWheel(sv.frame, s <= 10 and -1 or 1)
            end
            for _, fk in ipairs({"mine", "tank", "healer", "all"}) do
                sv:set_filter(fk)
            end
            for _ = 1, 10 do
                rt:render_overview()
            end
            return 34
        end,
        verify = function(ctx)
            assert(ctx.sv.frame:IsShown(), "strategy frame hidden")
        end,
    },
}

function M.run_all(opts)
    local runs = opts.runs
    local control = opts.control
    local strict_cpu = opts.strict_cpu == true
    local only = opts.scenario
    retained_leak_sink = {}

    local results = {}
    local all_ok = true
    local advisory_warnings = 0

    for _, sc in ipairs(M.SCENARIOS) do
        if not only or only == sc.name then
            local cpu_samples, alloc_samples, retained_samples = {}, {}, {}
            local frames_created, ui_ops, total_errs = 0, 0, 0
            local ops_done
            local err_msg = nil

            for r = 1, runs do
                -- Pass A: untainted default-GC CPU timing + deterministic frame/UI work counts.
                local ctx_a = sc.setup()
                ctx_a.h:reset_metrics()
                collectgarbage("collect"); collectgarbage("collect")
                local t0 = os.clock()
                ops_done = sc.work(ctx_a)
                apply_perf_control(ctx_a.h, sc.name, control)
                local dt_us = (os.clock() - t0) * 1e6
                local ok_v, v_err = pcall(sc.verify, ctx_a)
                local errs = ctx_a.h:collect_errors()
                if not ok_v then errs[#errs + 1] = "verify:" .. tostring(v_err) end
                if #errs > 0 then
                    total_errs = total_errs + #errs
                    err_msg = err_msg or table.concat(errs, "; ")
                end
                cpu_samples[r] = dt_us / ops_done
                local m = ctx_a.h.metrics
                local cur_ui = m.set_text_calls + m.set_point_calls + m.show_hide_calls
                if m.frames_created > frames_created then frames_created = m.frames_created end
                if cur_ui > ui_ops then ui_ops = cur_ui end

                -- Pass B: exact allocation (GC paused in test harness only) and post-GC retained memory.
                local ctx_b = sc.setup()
                collectgarbage("collect"); collectgarbage("collect")
                local base_kb = collectgarbage("count")
                collectgarbage("stop")
                local b_ops = sc.work(ctx_b)
                apply_perf_control(ctx_b.h, sc.name, control)
                local peak_kb = collectgarbage("count")
                collectgarbage("restart")
                collectgarbage("collect"); collectgarbage("collect")
                local end_kb = collectgarbage("count")
                alloc_samples[r] = math.max(0, (peak_kb - base_kb) * 1024 / b_ops)
                retained_samples[r] = math.max(0, end_kb - base_kb)
            end

            local cpu_st = summarize(cpu_samples)
            local alloc_st = summarize(alloc_samples)
            local ret_st = summarize(retained_samples)
            local b = sc.budget
            local failures, advisories = {}, {}

            if total_errs > 0 then
                failures[#failures + 1] = string.format("errors=%d (%s)", total_errs, tostring(err_msg))
            end
            if alloc_st.p50 > b.max_alloc_b_op then
                failures[#failures + 1] = string.format("alloc=%.1f B/%s > budget %.1f", alloc_st.p50, sc.unit, b.max_alloc_b_op)
            end
            if ret_st.p50 > b.max_retained_kb then
                failures[#failures + 1] = string.format("retained=%.1f KiB > budget %.1f", ret_st.p50, b.max_retained_kb)
            end
            if frames_created > b.max_frames_created then
                failures[#failures + 1] = string.format("frames=%d > budget %d", frames_created, b.max_frames_created)
            end
            if ui_ops > b.max_ui_ops then
                failures[#failures + 1] = string.format("ui_ops=%d > budget %d", ui_ops, b.max_ui_ops)
            end
            if cpu_st.p50 > b.advisory_us_op then
                local note = string.format("cpu_p50=%.1f us/%s > advisory %.1f", cpu_st.p50, sc.unit, b.advisory_us_op)
                advisories[#advisories + 1] = note
                advisory_warnings = advisory_warnings + 1
                if strict_cpu then failures[#failures + 1] = note end
            end

            local ok = #failures == 0
            if not ok then all_ok = false end
            results[#results + 1] = {
                name = sc.name,
                ok = ok,
                runs = runs,
                ops = ops_done,
                unit = sc.unit,
                cpu = cpu_st,
                alloc = alloc_st,
                retained = ret_st,
                frames_created = frames_created,
                ui_ops = ui_ops,
                budget = b,
                failures = failures,
                advisories = advisories,
            }
        end
    end

    retained_leak_sink = {}
    return {ok = all_ok, advisory_warnings = advisory_warnings, results = results}
end

return M
