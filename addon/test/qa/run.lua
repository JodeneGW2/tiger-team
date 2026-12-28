-- Entry point for Lua 5.1 deterministic 40-player raid QA simulator and performance budgets.
-- Usage: lua addon/test/qa/run.lua [seed] [steps] [--profile <name>] [--stop-at <k>] [--no-shrink]
--        [--sim-only] [--perf-only] [--perf-runs <n>] [--scenario <name>] [--strict-cpu] [--control <name>]
local qa_dir = (debug.getinfo(1, "S").source:match("^@(.+)[/\\][^/\\]+$") or "addon/test/qa")
local S = dofile(qa_dir .. "/sim.lua")
local P = dofile(qa_dir .. "/perf.lua")

local DEFAULT_SEED = 713941
local DEFAULT_STEPS = 120
local DEFAULT_PERF_RUNS = 3

local SIM_CONTROLS = {
    secret_leak = "visibility_restricted",
    bad_text = "visibility_restricted",
    double_given = "raid40_full",
    credit_drift = "raid40_full",
    wrong_recipient = "raid40_full",
    channel_spoof = "raid40_full",
}
local PERF_CONTROLS = {
    frame_leak = "raid40_idle_tick",
    alloc_spike = "raid40_idle_tick",
    retained_leak = "raid40_idle_tick",
    ui_thrash = "raid40_idle_tick",
}

local function require_arg(ok, message)
    if not ok then error("Invalid QA arguments. " .. message, 0) end
end

local function positive_integer(n)
    return n > 0 and n % 1 == 0 and n <= 2147483647
end

local function parse_args(argv)
    local opts = {
        seed = DEFAULT_SEED,
        steps = DEFAULT_STEPS,
        perf_runs = DEFAULT_PERF_RUNS,
        shrink = true,
        run_sim = true,
        run_perf = true,
        strict_cpu = false,
    }
    local positional = {}
    local i = 1
    while i <= #argv do
        local a = argv[i]
        if a == "--profile" then
            i = i + 1; opts.profile = assert(argv[i], "--profile requires a name")
        elseif a == "--stop-at" then
            i = i + 1; opts.stop_at = assert(tonumber(argv[i]), "--stop-at requires a number")
        elseif a == "--no-shrink" then
            opts.shrink = false
        elseif a == "--sim-only" then
            require_arg(opts.run_sim, "Choose one mode.")
            opts.run_sim, opts.run_perf = true, false
        elseif a == "--perf-only" then
            require_arg(opts.run_perf, "Choose one mode.")
            opts.run_sim, opts.run_perf = false, true
        elseif a == "--perf-runs" then
            i = i + 1; opts.perf_runs = assert(tonumber(argv[i]), "--perf-runs requires a number")
        elseif a == "--scenario" then
            i = i + 1; opts.scenario = assert(argv[i], "--scenario requires a name")
        elseif a == "--strict-cpu" then
            opts.strict_cpu = true
        elseif a == "--control" then
            i = i + 1; opts.control = assert(argv[i], "--control requires a name")
        elseif a == "--help" or a == "-h" then
            print("Usage: lua addon/test/qa/run.lua [seed] [steps] [flags]")
            print("Defaults: seed=" .. DEFAULT_SEED .. " steps=" .. DEFAULT_STEPS .. " perf_runs=" .. DEFAULT_PERF_RUNS)
            print("Profiles: " .. table.concat(S.PROFILE_ORDER, ", "))
            os.exit(0)
        elseif a:sub(1, 2) == "--" then
            error("unknown flag: " .. a, 0)
        else
            positional[#positional + 1] = a
        end
        i = i + 1
    end
    if positional[1] then
        opts.seed = assert(tonumber(positional[1]), "seed must be a number: " .. tostring(positional[1]))
    end
    if positional[2] then
        opts.steps = assert(tonumber(positional[2]), "steps must be a number: " .. tostring(positional[2]))
    end
    require_arg(#positional <= 2 and positive_integer(opts.seed) and positive_integer(opts.steps)
        and positive_integer(opts.perf_runs), "Use positive whole numbers for the seed, steps and number of runs.")
    require_arg(not opts.stop_at or (positive_integer(opts.stop_at) and opts.stop_at <= opts.steps),
        "Choose a stop step in the run.")
    if opts.scenario then
        local found = false
        for _, sc in ipairs(P.SCENARIOS) do
            if sc.name == opts.scenario then found = true end
        end
        require_arg(found and opts.run_perf, "Choose a valid performance scenario.")
    end
    if opts.control then
        if SIM_CONTROLS[opts.control] then
            require_arg(opts.run_sim and not opts.scenario and (not opts.profile or opts.profile == SIM_CONTROLS[opts.control]),
                "Choose the raid profile for this control.")
            opts.profile = opts.profile or SIM_CONTROLS[opts.control]
            opts.run_sim, opts.run_perf = true, false
        elseif PERF_CONTROLS[opts.control] then
            require_arg(opts.run_perf and not opts.profile and (not opts.scenario or opts.scenario == PERF_CONTROLS[opts.control]),
                "Choose the performance scenario for this control.")
            opts.scenario = opts.scenario or PERF_CONTROLS[opts.control]
            opts.run_sim, opts.run_perf = false, true
        else
            error("unknown --control: " .. tostring(opts.control), 0)
        end
    end
    require_arg(opts.run_sim or not (opts.profile or opts.stop_at), "Use a raid profile only with the simulator.")
    return opts
end

local function main()
    local opts = parse_args(arg or {})
    local failed = 0
    local t_start = os.clock()

    print(string.format("QA RUN seed=%d steps=%d lua=%s%s",
        opts.seed, opts.steps, _VERSION, opts.control and (" control=" .. opts.control) or ""))

    if opts.run_sim then
        local profiles = opts.profile and {opts.profile} or S.PROFILE_ORDER
        for _, pname in ipairs(profiles) do
            assert(S.PROFILES[pname], "unknown profile: " .. tostring(pname))
            local plan = S.generate_plan(opts.seed, opts.steps, pname)
            local t0 = os.clock()
            local res = S.execute(plan, {stop_at = opts.stop_at, control = opts.control})
            local dt_ms = (os.clock() - t0) * 1000
            if res.ok then
                print(string.format("PASS sim %-24s steps=%d checks=%d frames=%d ms=%.1f",
                    pname, res.steps_run, res.checks, res.frames_total or 0, dt_ms))
            else
                failed = failed + 1
                io.stderr:write(string.format(
                    "FAIL sim %-24s seed=%d step=%d/%d action=[%s] err=%s\n",
                    pname, opts.seed, res.failing_step or 0, res.total_steps or opts.steps,
                    S.format_action(res.failing_action), tostring(res.err)
                ))
                io.stderr:write(string.format(
                    "REPLAY lua addon/test/qa/run.lua %d %d --profile %s --stop-at %d --sim-only%s\n",
                    opts.seed, opts.steps, pname, math.max(1, res.failing_step or 1),
                    opts.control and (" --control " .. opts.control) or ""
                ))
                if opts.shrink and (res.failing_pos or 0) > 1 then
                    local sh = S.shrink(plan, res, {control = opts.control})
                    local idx_strs = {}
                    for k = 1, #sh.indices do idx_strs[k] = tostring(sh.indices[k]) end
                    io.stderr:write(string.format(
                        "SHRINK %d -> %d steps (trials=%d) indices=[%s]\n",
                        sh.original_len, sh.shrunk_len, sh.trials, table.concat(idx_strs, ",")
                    ))
                    for k = 1, #sh.actions do
                        io.stderr:write("  " .. S.format_action(sh.actions[k]) .. "\n")
                    end
                end
            end
        end
    end

    if opts.run_perf then
        local pres = P.run_all({
            runs = opts.perf_runs,
            control = opts.control,
            strict_cpu = opts.strict_cpu,
            scenario = opts.scenario,
        })
        for _, r in ipairs(pres.results) do
            local tag = r.ok and (#r.advisories > 0 and "ADVISORY" or "PASS") or "FAIL"
            local line = string.format(
                "%s perf %-28s ops=%-4d alloc=%.1f/%dB/%s ret=%.2f/%.0fKiB frames=%d/%d ui=%d/%d cpu_p50=%.1f/%.0fus/%s (%.1f..%.1f)",
                tag, r.name, r.ops,
                r.alloc.p50, r.budget.max_alloc_b_op, r.unit,
                r.retained.p50, r.budget.max_retained_kb,
                r.frames_created, r.budget.max_frames_created,
                r.ui_ops, r.budget.max_ui_ops,
                r.cpu.p50, r.budget.advisory_us_op, r.unit,
                r.cpu.min, r.cpu.max
            )
            if r.ok then
                print(line)
                for _, adv in ipairs(r.advisories) do
                    print("  ADVISORY " .. r.name .. ": " .. adv)
                end
            else
                failed = failed + 1
                io.stderr:write(line .. "\n")
                for _, fmsg in ipairs(r.failures) do
                    io.stderr:write("  BUDGET " .. r.name .. ": " .. fmsg .. "\n")
                end
            end
        end
    end

    local cpu_s = os.clock() - t_start
    if failed == 0 then
        print(string.format("PASS qa seed=%d steps=%d cpu=%.2fs", opts.seed, opts.steps, cpu_s))
        os.exit(0)
    else
        io.stderr:write(string.format("FAIL qa seed=%d steps=%d failures=%d cpu=%.2fs\n",
            opts.seed, opts.steps, failed, cpu_s))
        os.exit(1)
    end
end

main()
