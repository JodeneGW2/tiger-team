-- Pure Quartermaster loot policy engine (Lua 5.1, zero game API calls).
-- Matches packages/core/src/quartermaster.ts with exact arbitrary-precision fractions.
local _, ns = ...

local Rule = {}

local BASE = 10000000 -- 10^7; (BASE - 1)^2 < 10^14 << 2^53

local function normalize_limbs(limbs)
    local n = #limbs
    while n > 0 and limbs[n] == 0 do
        limbs[n] = nil
        n = n - 1
    end
    return limbs
end

local function big_zero()
    return { sign = 0, limbs = {} }
end

local function big_copy(a)
    local limbs = {}
    for i = 1, #a.limbs do limbs[i] = a.limbs[i] end
    return { sign = a.sign, limbs = limbs }
end

local function big_from_int(value)
    if type(value) ~= "number" or value ~= math.floor(value) or value == math.huge or value == -math.huge then
        error("invalid_integer", 0)
    end
    if value == 0 then return big_zero() end
    local sign = value < 0 and -1 or 1
    local mag = math.abs(value)
    local limbs = {}
    while mag > 0 do
        local rem = mag % BASE
        limbs[#limbs + 1] = rem
        mag = math.floor((mag - rem) / BASE)
    end
    return { sign = sign, limbs = normalize_limbs(limbs) }
end

local function big_from_str(text)
    if type(text) ~= "string" then error("invalid_integer_string", 0) end
    local trimmed = text:match("^%s*(.-)%s*$")
    local sign_char, digits = trimmed:match("^([%+%-]?)(%d+)$")
    if not digits then error("invalid_integer_string", 0) end
    digits = digits:gsub("^0+", "")
    if digits == "" then return big_zero() end
    local sign = sign_char == "-" and -1 or 1
    local limbs = {}
    local idx = #digits
    while idx > 0 do
        local start_idx = idx - 6
        if start_idx < 1 then start_idx = 1 end
        limbs[#limbs + 1] = tonumber(digits:sub(start_idx, idx))
        idx = start_idx - 1
    end
    return { sign = sign, limbs = normalize_limbs(limbs) }
end

local function to_big(value)
    if type(value) == "table" and type(value.sign) == "number" and type(value.limbs) == "table" then
        return value
    end
    if type(value) == "number" then return big_from_int(value) end
    if type(value) == "string" then return big_from_str(value) end
    error("invalid_big_input", 0)
end

local function big_is_zero(a)
    return a.sign == 0 or #a.limbs == 0
end

local function big_is_one(a)
    return a.sign == 1 and #a.limbs == 1 and a.limbs[1] == 1
end

local function big_neg(a)
    if big_is_zero(a) then return big_zero() end
    local c = big_copy(a)
    c.sign = -c.sign
    return c
end

local function big_abs(a)
    if big_is_zero(a) then return big_zero() end
    local c = big_copy(a)
    c.sign = 1
    return c
end

local function big_cmp_abs(a, b)
    local na, nb = #a.limbs, #b.limbs
    if na ~= nb then return na < nb and -1 or 1 end
    for i = na, 1, -1 do
        if a.limbs[i] ~= b.limbs[i] then
            return a.limbs[i] < b.limbs[i] and -1 or 1
        end
    end
    return 0
end

local function big_cmp(a, b)
    if a.sign ~= b.sign then return a.sign < b.sign and -1 or 1 end
    if a.sign == 0 then return 0 end
    local c = big_cmp_abs(a, b)
    return a.sign == 1 and c or -c
end

local function big_add_abs(a, b)
    local limbs = {}
    local carry = 0
    local n = math.max(#a.limbs, #b.limbs)
    for i = 1, n do
        local sum = (a.limbs[i] or 0) + (b.limbs[i] or 0) + carry
        if sum >= BASE then
            limbs[i] = sum - BASE
            carry = 1
        else
            limbs[i] = sum
            carry = 0
        end
    end
    if carry > 0 then limbs[#limbs + 1] = carry end
    normalize_limbs(limbs)
    if #limbs == 0 then return big_zero() end
    return { sign = 1, limbs = limbs }
end

-- Requires |a| >= |b|.
local function big_sub_abs(a, b)
    local limbs = {}
    local borrow = 0
    for i = 1, #a.limbs do
        local diff = (a.limbs[i] or 0) - (b.limbs[i] or 0) - borrow
        if diff < 0 then
            limbs[i] = diff + BASE
            borrow = 1
        else
            limbs[i] = diff
            borrow = 0
        end
    end
    normalize_limbs(limbs)
    if #limbs == 0 then return big_zero() end
    return { sign = 1, limbs = limbs }
end

local function big_add(a, b)
    if big_is_zero(a) then return big_copy(b) end
    if big_is_zero(b) then return big_copy(a) end
    if a.sign == b.sign then
        local res = big_add_abs(a, b)
        res.sign = a.sign
        return res
    end
    local c = big_cmp_abs(a, b)
    if c == 0 then return big_zero() end
    if c > 0 then
        local res = big_sub_abs(a, b)
        res.sign = a.sign
        return res
    end
    local res = big_sub_abs(b, a)
    res.sign = b.sign
    return res
end

local function big_mul_small(a, factor)
    if big_is_zero(a) or factor == 0 then return big_zero() end
    local limbs = {}
    local carry = 0
    for i = 1, #a.limbs do
        local prod = a.limbs[i] * factor + carry
        local rem = prod % BASE
        limbs[i] = rem
        carry = math.floor((prod - rem) / BASE)
    end
    while carry > 0 do
        local rem = carry % BASE
        limbs[#limbs + 1] = rem
        carry = math.floor((carry - rem) / BASE)
    end
    normalize_limbs(limbs)
    return { sign = a.sign, limbs = limbs }
end

local function big_mul(a, b)
    if big_is_zero(a) or big_is_zero(b) then return big_zero() end
    local na, nb = #a.limbs, #b.limbs
    local limbs = {}
    for i = 1, na + nb do limbs[i] = 0 end
    for i = 1, na do
        local ai = a.limbs[i]
        local carry = 0
        for j = 1, nb do
            local idx = i + j - 1
            local cur = limbs[idx] + ai * b.limbs[j] + carry
            local rem = cur % BASE
            limbs[idx] = rem
            carry = math.floor((cur - rem) / BASE)
        end
        local k = i + nb
        while carry > 0 do
            local cur = (limbs[k] or 0) + carry
            local rem = cur % BASE
            limbs[k] = rem
            carry = math.floor((cur - rem) / BASE)
            k = k + 1
        end
    end
    normalize_limbs(limbs)
    if #limbs == 0 then return big_zero() end
    return { sign = a.sign * b.sign, limbs = limbs }
end

local function big_divmod_abs(a, b)
    if big_is_zero(b) then error("division_by_zero", 0) end
    if big_is_zero(a) then return big_zero(), big_zero() end
    local cmp = big_cmp_abs(a, b)
    if cmp < 0 then return big_zero(), big_abs(a) end
    if cmp == 0 then return big_from_int(1), big_zero() end

    -- Fast single-limb divisor path.
    if #b.limbs == 1 then
        local d = b.limbs[1]
        local q_limbs = {}
        local rem = 0
        for i = #a.limbs, 1, -1 do
            local cur = rem * BASE + a.limbs[i]
            local q = math.floor(cur / d)
            rem = cur - q * d
            q_limbs[i] = q
        end
        normalize_limbs(q_limbs)
        local q_res = #q_limbs == 0 and big_zero() or { sign = 1, limbs = q_limbs }
        local r_res = rem == 0 and big_zero() or { sign = 1, limbs = { rem } }
        return q_res, r_res
    end

    -- General multi-limb long division using binary search per quotient limb.
    local b_pos = big_abs(b)
    local q_limbs = {}
    local rem = big_zero()
    for i = #a.limbs, 1, -1 do
        -- rem = rem * BASE + a.limbs[i]
        if big_is_zero(rem) then
            if a.limbs[i] > 0 then
                rem = { sign = 1, limbs = { a.limbs[i] } }
            end
        else
            table.insert(rem.limbs, 1, a.limbs[i])
        end
        local q_digit = 0
        if big_cmp_abs(rem, b_pos) >= 0 then
            local lo, hi = 1, BASE - 1
            while lo <= hi do
                local mid = math.floor((lo + hi) / 2)
                local prod = big_mul_small(b_pos, mid)
                local c = big_cmp_abs(prod, rem)
                if c <= 0 then
                    q_digit = mid
                    lo = mid + 1
                else
                    hi = mid - 1
                end
            end
            rem = big_sub_abs(rem, big_mul_small(b_pos, q_digit))
        end
        q_limbs[i] = q_digit
    end
    normalize_limbs(q_limbs)
    local q_res = #q_limbs == 0 and big_zero() or { sign = 1, limbs = q_limbs }
    return q_res, rem
end

local function big_div_exact(a, b)
    local q, r = big_divmod_abs(a, b)
    if not big_is_zero(r) then error("non_exact_division", 0) end
    if big_is_zero(q) then return big_zero() end
    q.sign = a.sign * b.sign
    return q
end

local function big_gcd(left, right)
    local a = big_abs(left)
    local b = big_abs(right)
    while not big_is_zero(b) do
        local _, rem = big_divmod_abs(a, b)
        a, b = b, rem
    end
    if big_is_zero(a) then return big_from_int(1) end
    return a
end

local function big_abs_to_str(a)
    if big_is_zero(a) then return "0" end
    local parts = {}
    local n = #a.limbs
    parts[1] = tostring(a.limbs[n])
    for i = n - 1, 1, -1 do
        parts[#parts + 1] = string.format("%07d", a.limbs[i])
    end
    return table.concat(parts)
end

-- Exact Credit API (matches packages/core/src/quartermaster.ts).

function Rule.credit(num, den)
    local n = to_big(num)
    local d = to_big(den == nil and 1 or den)
    if big_is_zero(d) then
        error("A credit denominator cannot be zero", 0)
    end
    if d.sign < 0 then
        n = big_neg(n)
        d = big_neg(d)
    end
    if big_is_zero(n) then
        return { num = big_zero(), den = big_from_int(1) }
    end
    local divisor = big_gcd(n, d)
    return {
        num = big_div_exact(n, divisor),
        den = big_div_exact(d, divisor),
    }
end

Rule.ZERO = Rule.credit(0, 1)

function Rule.parse_credit(value)
    if type(value) == "table" and value.num and value.den then
        return value
    end
    if type(value) == "number" then
        local ok, res = pcall(Rule.credit, value, 1)
        if not ok then return nil, "invalid_credit" end
        return res
    end
    if type(value) ~= "string" then
        return nil, "invalid_credit"
    end
    local trimmed = value:match("^%s*(.-)%s*$")
    local n_str, d_str = trimmed:match("^([%+%-]?%d+)%s*/%s*([%+%-]?%d+)$")
    if n_str and d_str then
        local ok, res = pcall(Rule.credit, n_str, d_str)
        if not ok then return nil, "invalid_credit" end
        return res
    end
    if trimmed:match("^[%+%-]?%d+$") then
        local ok, res = pcall(Rule.credit, trimmed, 1)
        if not ok then return nil, "invalid_credit" end
        return res
    end
    return nil, "invalid_credit"
end

function Rule.add_credit(left, right)
    local g = big_gcd(left.den, right.den)
    local left_den_reduced = big_div_exact(left.den, g)
    local right_den_reduced = big_div_exact(right.den, g)
    local num = big_add(big_mul(left.num, right_den_reduced), big_mul(right.num, left_den_reduced))
    local den = big_mul(left_den_reduced, right.den)
    return Rule.credit(num, den)
end

function Rule.compare_credit(left, right)
    local g = big_gcd(left.den, right.den)
    local lhs = big_mul(left.num, big_div_exact(right.den, g))
    local rhs = big_mul(right.num, big_div_exact(left.den, g))
    return big_cmp(lhs, rhs)
end

function Rule.credit_text(value)
    if big_is_zero(value.num) then return "0" end
    local sign = value.num.sign > 0 and "+" or "-"
    local mag = big_abs_to_str(value.num)
    if big_is_one(value.den) then
        return sign .. mag
    end
    return sign .. mag .. "/" .. big_abs_to_str(value.den)
end

-- Exact "num/den" text (for example "0/1", "1/3", "-1/6", "1/1").
function Rule.credit_fraction(value)
    if type(value) ~= "table" or not value.num or not value.den then return nil end
    if big_is_zero(value.num) then return "0/1" end
    local sign = value.num.sign < 0 and "-" or ""
    return sign .. big_abs_to_str(value.num) .. "/" .. big_abs_to_str(value.den)
end

local function is_valid_turn(value)
    return type(value) == "number"
        and value >= 1
        and value == math.floor(value)
        and value ~= math.huge
        and value ~= -math.huge
end

Rule.LEDGERS = { "ordinary", "prized", "offspec" }

-- Priority group selection (policy section 2).
function Rule.select_group(prized, claims)
    local main, offspec = {}, {}
    for i = 1, #claims do
        local c = claims[i]
        if c.claim == "main" then
            main[#main + 1] = c
        elseif c.claim == "offspec" then
            offspec[#offspec + 1] = c
        end
    end

    local groups
    if prized then
        local q_main, r_main, q_off, r_off = {}, {}, {}, {}
        for i = 1, #main do
            if main[i].qualified then q_main[#q_main + 1] = main[i]
            else r_main[#r_main + 1] = main[i] end
        end
        for i = 1, #offspec do
            if offspec[i].qualified then q_off[#q_off + 1] = offspec[i]
            else r_off[#r_off + 1] = offspec[i] end
        end
        groups = {
            { name = "qualified main", ledger = "prized", members = q_main },
            { name = "recruit main", ledger = "prized", members = r_main },
            { name = "qualified offspec", ledger = "offspec", members = q_off },
            { name = "recruit offspec", ledger = "offspec", members = r_off },
        }
    else
        groups = {
            { name = "main", ledger = "ordinary", members = main },
            { name = "offspec", ledger = "offspec", members = offspec },
        }
    end

    for i = 1, #groups do
        local g = groups[i]
        if #g.members > 0 then
            local ids = {}
            for j = 1, #g.members do
                ids[j] = g.members[j].memberId
            end
            return { name = g.name, ledger = g.ledger, memberIds = ids }
        end
    end
    return nil
end

-- Rank the selected group (policy section 3).
-- Refuses missing, non-integer, or duplicate turns rather than falling back to names.
function Rule.rank_group(group)
    if #group == 0 then return nil end
    local order = {}
    local seen_turns = {}
    for i = 1, #group do
        local st = group[i]
        if type(st) ~= "table" or not is_valid_turn(st.turn) then
            return nil, "invalid_turn"
        end
        if seen_turns[st.turn] then
            return nil, "duplicate_turn"
        end
        seen_turns[st.turn] = true
        order[i] = st
    end

    table.sort(order, function(left, right)
        local cmp = Rule.compare_credit(right.credit, left.credit)
        if cmp ~= 0 then return cmp < 0 end
        return left.turn < right.turn
    end)

    local winner = order[1]
    local reasons = {}
    local changes = {}

    if #order == 1 then
        reasons[winner.memberId] = "Wins: the only claim in its group, so the item is free. No credit or turn changes."
        return {
            winner = winner,
            order = order,
            reasons = reasons,
            changes = changes,
            contested = false,
        }
    end

    local share = Rule.credit(1, #order)
    local runner_up = order[2]
    local tie = runner_up ~= nil and Rule.compare_credit(winner.credit, runner_up.credit) == 0

    reasons[winner.memberId] = tie and "Wins: equal credit, earlier turn." or "Wins: highest credit."

    for i = 2, #order do
        local standing = order[i]
        if Rule.compare_credit(standing.credit, winner.credit) == 0 then
            reasons[standing.memberId] = "Equal credit, later turn."
        else
            reasons[standing.memberId] = "Lower credit."
        end
    end

    local minus_one = Rule.credit(-1, 1)
    for i = 1, #order do
        local standing = order[i]
        if standing == winner then
            changes[standing.memberId] = Rule.add_credit(share, minus_one)
        else
            changes[standing.memberId] = share
        end
    end

    return {
        winner = winner,
        order = order,
        reasons = reasons,
        changes = changes,
        contested = true,
    }
end

function Rule.outside_reason(selected, claim)
    if claim.claim == "pass" then return "Passed." end
    if selected == "main" or selected == "offspec" then return "Main-spec claims exist." end
    if selected and selected:sub(-4) == "main" and claim.claim == "offspec" then
        return "Main-spec claims exist."
    end
    return "Qualified claims exist."
end

-- Name normalization and matching (SYNC.md "Names").
function Rule.strip_realm(name)
    if type(name) ~= "string" then return "" end
    local n = #name
    if n == 0 then return "" end
    local trimmed = name
    if name:byte(1) <= 32 or name:byte(n) <= 32 then
        trimmed = name:match("^%s*(.-)%s*$")
    end
    if not trimmed:find("-", 1, true) then return trimmed end
    -- Strip trailing "-RealmName" (no spaces after hyphen).
    local stripped = trimmed:gsub("%-[^%s%-]+$", "")
    local sn = #stripped
    if sn > 0 and (stripped:byte(1) <= 32 or stripped:byte(sn) <= 32) then
        return stripped:match("^%s*(.-)%s*$")
    end
    return stripped
end

function Rule.lower_trim(value)
    if type(value) ~= "string" then return "" end
    local n = #value
    if n == 0 then return "" end
    if value:byte(1) <= 32 or value:byte(n) <= 32 then
        return value:match("^%s*(.-)%s*$"):lower()
    end
    return value:lower()
end

function Rule.match_character(in_game_name, characters)
    local clean = Rule.strip_realm(in_game_name)
    if clean == "" or type(characters) ~= "table" then return nil end
    local needle = clean:lower()

    for i = 1, #characters do
        local ch = characters[i]
        if type(ch) == "table" and type(ch.name) == "string" then
            if Rule.lower_trim(ch.name) == needle then
                return ch
            end
        end
    end

    -- One-word name matches first_name only when exactly one active character has it.
    if not needle:find("%s") then
        local found = nil
        local hits = 0
        for i = 1, #characters do
            local ch = characters[i]
            if type(ch) == "table" and type(ch.name) == "string" then
                local first = Rule.lower_trim(ch.name):match("^([^%s]+)")
                if first == needle then
                    found = ch
                    hits = hits + 1
                end
            end
        end
        if hits == 1 then return found end
    end

    return nil
end

Rule.LEGENDARY_QUALITY = 5

-- Matches Legendary quality (5+) first, then numeric item_id, then item_name fallback.
function Rule.is_prized(item_name, item_id, prized_list, quality)
    local q = tonumber(quality)
    if q and q >= Rule.LEGENDARY_QUALITY then return true end
    if type(prized_list) ~= "table" then return false end
    local num_id = tonumber(item_id)
    if num_id and num_id > 0 then
        for i = 1, #prized_list do
            local entry = prized_list[i]
            if type(entry) == "number" and entry > 0 and entry == num_id then
                return true
            end
        end
    end
    local needle = Rule.lower_trim(item_name)
    if needle ~= "" then
        for i = 1, #prized_list do
            local entry = prized_list[i]
            if type(entry) == "string" and Rule.lower_trim(entry) == needle then
                return true
            end
        end
    end
    return false
end


-- Exact 32-bit unsigned FNV-1a over UTF-8 bytes (SYNC.md "The saved order of a batch").
-- Uses two 16-bit halves so every intermediate product stays below 2^53 in Lua 5.1.
function Rule.batch_order_key(text)
    local h = 2166136261
    local s = tostring(text or "")
    for i = 1, #s do
        local b = string.byte(s, i)
        local low = h % 256
        local high = h - low
        local xor_low = 0
        local bit = 1
        for _ = 1, 8 do
            local la = low % 2
            local lb = b % 2
            if la ~= lb then xor_low = xor_low + bit end
            low = (low - la) / 2
            b = (b - lb) / 2
            bit = bit * 2
        end
        h = high + xor_low
        local lo = h % 65536
        local hi = (h - lo) / 65536
        h = (lo * 16777619 + ((hi * 16777619) % 65536) * 65536) % 4294967296
    end
    return h
end

-- Policy section 4: prized items before ordinary items, repeatable order within each category.
-- All batch ordering stays in this one function.
function Rule.sort_batch_items(items, prized_list, seed)
    local keyed = {}
    local prefix = tostring(seed or "0") .. ":"
    for i = 1, #items do
        local item = items[i]
        local prized = Rule.is_prized(item.name, item.item_id, prized_list, item.quality)
        keyed[i] = {
            item = item,
            prized = prized,
            key = Rule.batch_order_key(prefix .. tostring(item.slot_key or i)),
            slot_key = tostring(item.slot_key or ""),
        }
    end
    table.sort(keyed, function(a, b)
        if a.prized ~= b.prized then return a.prized end
        if a.key ~= b.key then return a.key < b.key end
        return a.slot_key < b.slot_key
    end)
    local out = {}
    for i = 1, #keyed do out[i] = keyed[i].item end
    return out
end

-- Two-copies rule helper (SYNC.md "Two copies of an item"):
-- true for rings, trinkets, and dual-wieldable one-hand weapons that are not unique-equipped.
function Rule.is_multi_slot_equip_loc(equip_loc, unique_equipped)
    if unique_equipped == true then return false end
    return equip_loc == "INVTYPE_FINGER"
        or equip_loc == "INVTYPE_TRINKET"
        or equip_loc == "INVTYPE_WEAPON"
end

-- The only version form that counts for an update: three numbers, each of 1 to 4 digits, and nothing else.
-- Text after the version, a prefix, a space, or a long number is not a version.
local function parse_semver(version)
    if type(version) ~= "string" then return nil end
    local maj, min, pat = version:match("^(%d+)%.(%d+)%.(%d+)$")
    if not maj or #maj > 4 or #min > 4 or #pat > 4 then return nil end
    return tonumber(maj), tonumber(min), tonumber(pat)
end

function Rule.is_update_version(version)
    return parse_semver(version) ~= nil
end

-- Compares the three numbers one by one (0.10.0 is more than 0.9.0). A bad version on either side gives false.
function Rule.is_newer_version(remote_ver, local_ver)
    local r1, r2, r3 = parse_semver(remote_ver)
    local l1, l2, l3 = parse_semver(local_ver)
    if not r1 or not l1 then return false end
    if r1 ~= l1 then return r1 > l1 end
    if r2 ~= l2 then return r2 > l2 end
    return r3 > l3
end

local CLASS_ALIASES = {
    warrior = "WARRIOR",
    paladin = "PALADIN",
    hunter = "HUNTER",
    rogue = "ROGUE",
    priest = "PRIEST",
    shaman = "SHAMAN",
    mage = "MAGE",
    warlock = "WARLOCK",
    druid = "DRUID",
}

local function normalize_class(cls)
    if type(cls) ~= "string" then return nil end
    return CLASS_ALIASES[Rule.lower_trim(cls)]
end

local ARMOR_SUBCLASS_BY_ID = {
    [0] = "misc",
    [1] = "cloth",
    [2] = "leather",
    [3] = "mail",
    [4] = "plate",
    [6] = "shield",
    [7] = "libram",
    [8] = "idol",
    [9] = "totem",
}

local ARMOR_SUBCLASS_BY_NAME = {
    miscellaneous = "misc",
    cloth = "cloth",
    leather = "leather",
    mail = "mail",
    plate = "plate",
    shields = "shield",
    shield = "shield",
    librams = "libram",
    libram = "libram",
    idols = "idol",
    idol = "idol",
    totems = "totem",
    totem = "totem",
}

local ARMOR_ALLOWED = {
    misc = { WARRIOR = true, PALADIN = true, HUNTER = true, ROGUE = true, PRIEST = true, SHAMAN = true, MAGE = true, WARLOCK = true, DRUID = true },
    cloth = { WARRIOR = true, PALADIN = true, HUNTER = true, ROGUE = true, PRIEST = true, SHAMAN = true, MAGE = true, WARLOCK = true, DRUID = true },
    leather = { WARRIOR = true, PALADIN = true, HUNTER = true, ROGUE = true, SHAMAN = true, DRUID = true },
    mail = { WARRIOR = true, PALADIN = true, HUNTER = true, SHAMAN = true },
    plate = { WARRIOR = true, PALADIN = true },
    shield = { WARRIOR = true, PALADIN = true, SHAMAN = true },
    libram = { PALADIN = true },
    idol = { DRUID = true },
    totem = { SHAMAN = true },
}

local WEAPON_SUBCLASS_BY_ID = {
    [0] = "axe_1h",
    [1] = "axe_2h",
    [2] = "bow",
    [3] = "gun",
    [4] = "mace_1h",
    [5] = "mace_2h",
    [6] = "polearm",
    [7] = "sword_1h",
    [8] = "sword_2h",
    [10] = "staff",
    [13] = "fist",
    [14] = "misc",
    [15] = "dagger",
    [16] = "thrown",
    [18] = "crossbow",
    [19] = "wand",
    [20] = "misc",
}

local WEAPON_SUBCLASS_BY_NAME = {
    ["one-handed axes"] = "axe_1h",
    ["two-handed axes"] = "axe_2h",
    ["bows"] = "bow",
    ["guns"] = "gun",
    ["one-handed maces"] = "mace_1h",
    ["two-handed maces"] = "mace_2h",
    ["polearms"] = "polearm",
    ["one-handed swords"] = "sword_1h",
    ["two-handed swords"] = "sword_2h",
    ["staves"] = "staff",
    ["fist weapons"] = "fist",
    ["miscellaneous"] = "misc",
    ["daggers"] = "dagger",
    ["thrown"] = "thrown",
    ["crossbows"] = "crossbow",
    ["wands"] = "wand",
    ["fishing poles"] = "misc",
}

local WEAPON_ALLOWED = {
    WARRIOR = { axe_1h = true, axe_2h = true, mace_1h = true, mace_2h = true, sword_1h = true, sword_2h = true, polearm = true, dagger = true, fist = true, staff = true, bow = true, crossbow = true, gun = true, thrown = true, misc = true },
    PALADIN = { axe_1h = true, axe_2h = true, mace_1h = true, mace_2h = true, sword_1h = true, sword_2h = true, polearm = true, misc = true },
    HUNTER = { axe_1h = true, axe_2h = true, sword_1h = true, sword_2h = true, polearm = true, dagger = true, fist = true, staff = true, bow = true, crossbow = true, gun = true, thrown = true, misc = true },
    ROGUE = { mace_1h = true, sword_1h = true, dagger = true, fist = true, bow = true, crossbow = true, gun = true, thrown = true, misc = true },
    PRIEST = { mace_1h = true, dagger = true, staff = true, wand = true, misc = true },
    SHAMAN = { axe_1h = true, axe_2h = true, mace_1h = true, mace_2h = true, dagger = true, fist = true, staff = true, misc = true },
    MAGE = { sword_1h = true, dagger = true, staff = true, wand = true, misc = true },
    WARLOCK = { sword_1h = true, dagger = true, staff = true, wand = true, misc = true },
    DRUID = { mace_1h = true, mace_2h = true, dagger = true, fist = true, staff = true, misc = true },
}

local ALWAYS_EQUIP_LOC = {
    INVTYPE_CLOAK = true,
    INVTYPE_NECK = true,
    INVTYPE_FINGER = true,
    INVTYPE_TRINKET = true,
    INVTYPE_HOLDABLE = true,
    INVTYPE_BODY = true,
    INVTYPE_TABARD = true,
}

-- Pure Classic Era usability check. Never hides lower armor types or unknown items (tokens).
function Rule.can_class_equip(player_class, item_info)
    local cls = normalize_class(player_class)
    if not cls or type(item_info) ~= "table" then return true end

    if type(item_info.classes) == "table" then
        local has_any = false
        local allowed = false
        for k, v in pairs(item_info.classes) do
            local candidate = type(v) == "string" and normalize_class(v) or (v == true and normalize_class(k) or nil)
            if candidate then
                has_any = true
                if candidate == cls then allowed = true end
            end
        end
        if has_any then
            if not allowed then return false end
        end
    end

    local equip_loc = type(item_info.equip_loc) == "string" and item_info.equip_loc or nil
    if equip_loc and ALWAYS_EQUIP_LOC[equip_loc] then
        return true
    end

    local class_id = type(item_info.class_id) == "number" and item_info.class_id or nil
    local item_type = type(item_info.item_type) == "string" and Rule.lower_trim(item_info.item_type) or ""
    local subclass_id = type(item_info.subclass_id) == "number" and item_info.subclass_id or nil
    local sub_name = type(item_info.item_sub_type) == "string" and Rule.lower_trim(item_info.item_sub_type) or ""

    if class_id == 4 or item_type == "armor" then
        local kind = (subclass_id ~= nil and ARMOR_SUBCLASS_BY_ID[subclass_id])
            or (sub_name ~= "" and ARMOR_SUBCLASS_BY_NAME[sub_name])
            or nil
        if not kind then return true end
        return ARMOR_ALLOWED[kind][cls] == true
    end

    if class_id == 2 or item_type == "weapon" then
        local kind = (subclass_id ~= nil and WEAPON_SUBCLASS_BY_ID[subclass_id])
            or (sub_name ~= "" and WEAPON_SUBCLASS_BY_NAME[sub_name])
            or nil
        if not kind then return true end
        return WEAPON_ALLOWED[cls][kind] == true
    end

    return true
end

-- Exact item comparison (SYNC.md "Claims" and "Deliveries"):
-- compare by item_id when both sides have a positive numeric id, otherwise by case-insensitive trimmed name.
function Rule.same_item(left_id, left_name, right_id, right_name)
    local has_left = type(left_id) == "number" and left_id > 0
    local has_right = type(right_id) == "number" and right_id > 0
    if has_left and has_right then
        return left_id == right_id
    end
    local ln = Rule.lower_trim(left_name)
    local rn = Rule.lower_trim(right_name)
    return ln ~= "" and ln == rn
end

local function explicit_member_id(ch)
    if type(ch) ~= "table" then return nil end
    local id = ch.member_id or ch.id
    if type(id) == "number" then return tostring(id) end
    if type(id) == "string" and id ~= "" then return id end
    return nil
end

local function is_guest_character(ch)
    if type(ch) ~= "table" then return false end
    if ch.guest == true then return true end
    if type(ch.rank) == "string" and Rule.lower_trim(ch.rank) == "guest" then return true end
    return false
end

Rule.is_guest_character = is_guest_character

-- Enrolls raid-rank members who have no account in a ledger at the back,
-- with credit 0/1, never falling back to alphabetical character names.
-- Enrolls a single missing member unambiguously; multiple missing members
-- require distinct explicit member_id values.
function Rule.with_new_members(ledgers, members)
    if type(ledgers) ~= "table" or type(members) ~= "table" then return ledgers end
    local candidates = {}
    local seen_cand = {}
    for i = 1, #members do
        local m = members[i]
        local name, member_id, is_main
        if type(m) == "table" and type(m.name) == "string" and m.name ~= "" then
            name = m.name
            member_id = explicit_member_id(m)
            is_main = m.main ~= false and not is_guest_character(m)
        end
        if is_main and name and name ~= "" then
            local key = Rule.lower_trim(name)
            if key ~= "" and not seen_cand[key] then
                seen_cand[key] = true
                candidates[#candidates + 1] = {
                    name = name,
                    key = key,
                    member_key = type(m.member) == "string" and Rule.lower_trim(m.member) or nil,
                    member_id = member_id,
                }
            end
        end
    end

    for _, kind in ipairs(Rule.LEDGERS) do
        local bucket = ledgers[kind]
        if bucket then
            local missing = {}
            local all_have_distinct_ids = true
            local seen_ids = {}
            for i = 1, #candidates do
                local c = candidates[i]
                local exists = bucket.by_key[c.key] ~= nil
                    or (c.member_key ~= nil and bucket.by_key[c.member_key] ~= nil)
                if not exists then
                    missing[#missing + 1] = c
                    if not c.member_id or seen_ids[c.member_id] then
                        all_have_distinct_ids = false
                    else
                        seen_ids[c.member_id] = true
                    end
                end
            end
            if #missing == 1 or (#missing > 1 and all_have_distinct_ids) then
                if #missing > 1 then
                    table.sort(missing, function(a, b)
                        return a.member_id < b.member_id
                    end)
                end
                for i = 1, #missing do
                    local c = missing[i]
                    local entry = {
                        name = c.name,
                        credit = Rule.ZERO,
                        turn = bucket.next_turn,
                    }
                    bucket.next_turn = bucket.next_turn + 1
                    bucket.entries[#bucket.entries + 1] = entry
                    bucket.by_key[c.key] = entry
                end
            end
        end
    end
    return ledgers
end

-- Deep copy of working ledgers: ledgers[kind][lower_name] = { name, credit (Credit), turn (number) }.
-- Strictly validates every credit and turn; refuses invalid credit, invalid turn, or duplicate turn.
function Rule.build_ledgers(raw_ledgers, characters, next_turns)
    local result = {
        ordinary = { entries = {}, by_key = {}, next_turn = 1 },
        prized = { entries = {}, by_key = {}, next_turn = 1 },
        offspec = { entries = {}, by_key = {}, next_turn = 1 },
    }
    if raw_ledgers ~= nil and type(raw_ledgers) ~= "table" then
        return nil, "invalid_ledgers"
    end
    if next_turns ~= nil and type(next_turns) ~= "table" then
        return nil, "invalid_next_turn"
    end
    if type(raw_ledgers) == "table" then
        for _, kind in ipairs(Rule.LEDGERS) do
            local bucket = result[kind]
            local rows = raw_ledgers[kind]
            if rows ~= nil and type(rows) ~= "table" then
                return nil, "invalid_ledgers"
            end
            local seen_turns = {}
            if type(rows) == "table" then
                for i = 1, #rows do
                    local row = rows[i]
                    if type(row) ~= "table" or type(row.name) ~= "string" or Rule.lower_trim(row.name) == "" then
                        return nil, "invalid_ledger_row"
                    end
                    local parsed = Rule.parse_credit(row.credit)
                    if not parsed then
                        return nil, "invalid_credit"
                    end
                    if not is_valid_turn(row.turn) then
                        return nil, "invalid_turn"
                    end
                    if seen_turns[row.turn] then
                        return nil, "duplicate_turn"
                    end
                    seen_turns[row.turn] = true
                    local key = Rule.lower_trim(row.name)
                    if bucket.by_key[key] then
                        return nil, "duplicate_ledger_member"
                    end
                    local entry = { name = row.name, credit = parsed, turn = row.turn }
                    bucket.entries[#bucket.entries + 1] = entry
                    bucket.by_key[key] = entry
                    if row.turn >= bucket.next_turn then
                        bucket.next_turn = row.turn + 1
                    end
                end
            end
            local explicit_next = (next_turns and next_turns[kind])
                or (type(raw_ledgers.next_turn) == "table" and raw_ledgers.next_turn[kind])
                or (type(rows) == "table" and rows.next_turn)
                or nil
            if explicit_next ~= nil then
                if not is_valid_turn(explicit_next) or explicit_next < bucket.next_turn then
                    return nil, "invalid_next_turn"
                end
                bucket.next_turn = explicit_next
            end
        end
    end
    if type(characters) == "table" and #characters > 0 then
        Rule.with_new_members(result, characters)
    end
    return result
end

Rule.ALREADY_WON_REASON = "already won copy in batch"
Rule.NOT_ELIGIBLE_REASON = "Not eligible for loot."
Rule.GUEST_EXCLUDED_REASON = "Guest cannot claim."
Rule.LEFT_GROUP_REASON = "Left the raid group."
Rule.JOINED_LATE_REASON = "Joined after boss kill."
Rule.OFFLINE_RAID_END_REASON = "Did not reconnect before raid end."

function Rule.is_exclusion_reason(reason)
    return reason == Rule.NOT_ELIGIBLE_REASON
        or reason == Rule.ALREADY_WON_REASON
        or reason == Rule.GUEST_EXCLUDED_REASON
        or reason == Rule.LEFT_GROUP_REASON
        or reason == Rule.JOINED_LATE_REASON
        or reason == Rule.OFFLINE_RAID_END_REASON
end

local function is_non_neg_int(value)
    return type(value) == "number"
        and value >= 0
        and value == math.floor(value)
        and value ~= math.huge
        and value ~= -math.huge
end

-- Craft data is optional. Store decodes it separately so a bad book cannot block loot.
Rule.BOUGH_ID = 266151
Rule.BOUGH_NAME = "Twisted Bough of the World Tree"
Rule.CHAIN_CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"

function Rule.chain_copy_key(raid, source, item, number)
    return string.format("%d:%s:%d:%d", raid, source, item, number)
end

function Rule.match_chain_copies(raid, source, item, slots, copies, held_key)
    if type(source) ~= "string" or #source > 100 or not source:match("^[A-Za-z0-9_-]+$") then
        return nil, "missing_source"
    end
    local prefix = Rule.chain_copy_key(raid, source, item, 1):sub(1, -2)
    local remaining, count, used = {}, 0, {}
    for _, copy in ipairs(copies) do
        if copy.copy_key:sub(1, #prefix) == prefix then
            count = count + 1
            if copy.state ~= "delivered" and not copy.custody then remaining[#remaining + 1] = copy.copy_key end
        end
    end
    if count > 0 and #slots ~= #remaining then return nil, "copy_count" end
    local ordered = {}
    for i, slot in ipairs(slots) do
        if type(slot) ~= "number" or slot < 1 or used[slot] then return nil, "copy_count" end
        used[slot] = true
        ordered[i] = slot
    end
    table.sort(ordered)
    table.sort(remaining, function(a, b) return tonumber(a:sub(#prefix + 1)) < tonumber(b:sub(#prefix + 1)) end)
    local first = 1
    if count == 0 and held_key and held_key:sub(1, #prefix) == prefix then
        local number = held_key:sub(#prefix + 1)
        if not number:match("^[1-9]%d?%d?$") then return nil, "copy_count" end
        first = tonumber(number)
        if first + #ordered - 1 > 999 then return nil, "copy_count" end
    end
    local matches = {}
    for i, slot in ipairs(ordered) do
        matches[slot] = remaining[i] or Rule.chain_copy_key(raid, source, item, first + i - 1)
    end
    return matches
end

function Rule.chain_exclusion(candidate, walk, copy)
    if not candidate or not candidate.eligible then return "ineligible" end
    local member = candidate.member_id
    if candidate.holder or (walk.holders[copy.chain_id] or {})[member] then return "holder" end
    if candidate.unresolved then return "unresolved" end
    for _, other in ipairs(walk.copies) do
        if other ~= copy and other.chain_id == copy.chain_id and other.winner_member_id == member then
            return "other_winner"
        end
    end
    if copy.passes[member] then return "passed" end
    if copy.failures[member] then return "failed" end
    if copy.loot_open[member] and copy.loot_open[member].possession then return "possession" end
end

function Rule.next_chain_candidate(candidates, walk, copy)
    local first
    for _, candidate in ipairs(candidates) do
        local open = copy.loot_open[candidate.member_id]
        if candidate.interested and open and open.group_state ~= "absent" and
            (open.group_state == "offline" or open.lootable ~= false) and
            not Rule.chain_exclusion(candidate, walk, copy)
        then
            if not first or (first.tier == candidate.tier and candidate.position < first.position) or
                (first.tier == "recruit" and candidate.tier == "qualified")
            then
                first = candidate
            end
        end
    end
    return first
end

function Rule.chain_code(value)
    return type(value) == "string" and #value == 4 and value:match("^[" .. Rule.CHAIN_CODE_ALPHABET .. "]+$") ~= nil
end

function Rule.chain_pass_code(text)
    if type(text) ~= "string" then return nil end
    local raw = text:match("^[ \t]*[Pp][Aa][Ss][Ss][ \t]*([A-Za-z0-9]+)[ \t]*$")
    local code = raw and raw:upper()
    return Rule.chain_code(code) and code or nil
end

local character_fields = {
    role = "string", spec = "string", rank = "string",
    qualified = "boolean", main = "boolean", guest = "boolean",
}

-- Check the downloaded schema 3 package before use. Accept cached schema 2 packages.
function Rule.validate_data(raw_data)
    if type(raw_data) ~= "table" then return false, "invalid_data" end
    if raw_data.schema ~= nil and raw_data.schema ~= 2 and raw_data.schema ~= 3 then
        return false, "unsupported_schema"
    end
    if raw_data.chains ~= nil and type(raw_data.chains) ~= "table" then return false, "invalid_chains" end
    if raw_data.chains and #raw_data.chains > 0 then
        local snap = raw_data.snapshot
        if raw_data.schema ~= 3 or type(snap) ~= "table" or
            type(snap.id) ~= "string" or snap.id == "" or not is_valid_turn(snap.version) or
            not Rule.is_update_version(raw_data.min_writer_version) or type(raw_data.raid) ~= "table" or
            not is_valid_turn(raw_data.raid.id) or type(raw_data.package_id) ~= "string" or raw_data.package_id == ""
        then
            return false, "invalid_chains"
        end
        for _, chain in ipairs(raw_data.chains) do
            if type(chain) ~= "table" or not is_valid_turn(chain.id) or not is_valid_turn(chain.precursor_id) or
                type(chain.name) ~= "string" or type(chain.candidates) ~= "table" or type(chain.possession_ids) ~= "table"
            then
                return false, "invalid_chains"
            end
            for _, id in ipairs(chain.possession_ids) do
                if not is_valid_turn(id) then return false, "invalid_chains" end
            end
            for _, c in ipairs(chain.candidates) do
                if type(c) ~= "table" or type(c.member_id) ~= "string" or type(c.main) ~= "string" or
                    not is_valid_turn(c.position) or (c.tier ~= "qualified" and c.tier ~= "recruit") or
                    type(c.eligible) ~= "boolean" or type(c.interested) ~= "boolean" or
                    type(c.holder) ~= "boolean" or type(c.unresolved) ~= "boolean"
                then
                    return false, "invalid_chains"
                end
            end
        end
    end
    for _, field in ipairs({"unreported_raids", "raid_reports"}) do
        if raw_data[field] ~= nil and type(raw_data[field]) ~= "table" then return false, "invalid_chains" end
    end
    for _, id in ipairs(raw_data.unreported_raids or {}) do
        if not is_valid_turn(id) then return false, "invalid_chains" end
    end
    if raw_data.acked ~= nil then
        if type(raw_data.acked) ~= "table" then return false, "invalid_acked" end
        for k, v in pairs(raw_data.acked) do
            if type(k) ~= "string" or k == "" or not is_non_neg_int(v) then
                return false, "invalid_acked"
            end
        end
    end
    if raw_data.season ~= nil then
        if type(raw_data.season) ~= "table" then return false, "invalid_season" end
        if raw_data.season.id ~= nil and not is_valid_turn(raw_data.season.id) then
            return false, "invalid_season"
        end
        if raw_data.season.ledger_revision ~= nil and not is_non_neg_int(raw_data.season.ledger_revision) then
            return false, "invalid_season"
        end
    end
    if raw_data.characters ~= nil then
        if type(raw_data.characters) ~= "table" then return false, "invalid_characters" end
        for i = 1, #raw_data.characters do
            local ch = raw_data.characters[i]
            if type(ch) ~= "table" or type(ch.name) ~= "string" or Rule.lower_trim(ch.name) == "" then
                return false, "invalid_characters"
            end
            for field, expected in pairs(character_fields) do
                if ch[field] ~= nil and type(ch[field]) ~= expected then
                    return false, "invalid_characters"
                end
            end
            if ch.member_id ~= nil and type(ch.member_id) ~= "string" and type(ch.member_id) ~= "number" then
                return false, "invalid_characters"
            end
        end
    end
    if raw_data.prized ~= nil and type(raw_data.prized) ~= "table" then
        return false, "invalid_prized"
    end
    -- Rule 12: the season of each item that an officer mapped. Optional: a package without it has no closed-season items.
    if raw_data.item_seasons ~= nil then
        if type(raw_data.item_seasons) ~= "table" then
            return false, "invalid_item_seasons"
        end
        for i = 1, #raw_data.item_seasons do
            local entry = raw_data.item_seasons[i]
            -- An entry names the item by its item_id, or by its name when no id is known yet (the bot matches the name at the first drop).
            local named = type(entry) == "table" and entry.item_id == nil and type(entry.name) == "string" and entry.name ~= ""
            if type(entry) ~= "table" or not is_valid_turn(entry.season_id) or not (named or is_valid_turn(entry.item_id)) then
                return false, "invalid_item_seasons"
            end
        end
    end
    local next_turns = raw_data.next_turns
    if next_turns == nil and type(raw_data.season) == "table" then
        next_turns = raw_data.season.next_turns
    end
    local ledgers, err = Rule.build_ledgers(raw_data.ledgers, nil, next_turns)
    if not ledgers then
        return false, err
    end
    return true
end

local function lookup_ledger_entry(bucket, name, member_name)
    local key = Rule.lower_trim(name)
    if bucket.by_key[key] then return bucket.by_key[key] end
    if member_name then
        local mkey = Rule.lower_trim(member_name)
        if bucket.by_key[mkey] then return bucket.by_key[mkey] end
    end
    return nil
end

local function group_label(prized, claim, qualified)
    if claim == "pass" then return "pass" end
    if prized then
        if claim == "main" then return qualified and "qualified main" or "recruit main" end
        return qualified and "qualified offspec" or "recruit offspec"
    end
    return claim == "main" and "main" or "offspec"
end

-- Decides one drop from raid members, live claims, passes, eligible candidates,
-- two-copies history, and current local ledgers.
-- Offline raid-rank mains in the group stay eligible; candidate_set applies only to online players.
function Rule.decide_item(opts)
    local item = assert(opts.item)
    local prized = opts.prized == true
    local multi_slot = opts.multi_slot == true or item.multi_slot == true
    local raid_members = opts.raid_members or {}
    local characters = opts.characters or {}
    local has_char_roster = type(characters) == "table" and #characters > 0
    local claims_in = opts.claims or {}
    local pass_set = {}
    local pass_list = {}
    if type(opts.passes) == "table" then
        for i = 1, #opts.passes do
            local p = opts.passes[i]
            local k = Rule.lower_trim(p)
            if k ~= "" and not pass_set[k] then
                pass_set[k] = true
                pass_list[#pass_list + 1] = p
            end
        end
    end

    local previous = opts.prior_copy_winners
    local prior_copy_map = previous and previous.winners
    local prior_total = previous and previous.count or 0

    -- Optional kill-time raid roster (Rule 9: claimant must be in the raid group at boss kill / opened_at).
    local kill_roster_set = opts.batch_roster
    if kill_roster_set and not next(kill_roster_set) then kill_roster_set = nil end

    local function name_set(names)
        if type(names) ~= "table" then return nil end
        local set = {}
        for i = 1, #names do
            local raw = names[i]
            if type(raw) == "string" and raw ~= "" then
                local clean = Rule.strip_realm(raw)
                local key = Rule.lower_trim(clean)
                if key ~= "" then set[key] = true end
                local ch = has_char_roster and Rule.match_character(clean, characters)
                if ch then set[Rule.lower_trim(ch.name)] = true end
            end
        end
        return set
    end
    local offline_ended_set = name_set(opts.offline_ended) or {}
    local candidate_set = name_set(opts.eligible_candidates)

    -- Build map of raid members currently in the group (all members + eligible raid-rank mains).
    local present = {}
    local raid_member_set = {}
    for i = 1, #raid_members do
        local rm = raid_members[i]
        local raw_name = type(rm) == "table" and rm.name or rm
        local is_online = true
        if type(rm) == "table" and rm.online == false then
            is_online = false
        end
        if type(raw_name) == "string" and raw_name ~= "" then
            local clean = Rule.strip_realm(raw_name)
            local raw_key = Rule.lower_trim(clean)
            if raw_key ~= "" then
                raid_member_set[raw_key] = { name = clean, online = is_online }
            end
            local ch = Rule.match_character(raw_name, characters)
            if ch and type(ch.name) == "string" then
                raid_member_set[Rule.lower_trim(ch.name)] = { name = ch.name, online = is_online }
            end
            if (not has_char_roster) or (ch ~= nil and ch.main ~= false and not is_guest_character(ch)) then
                local canonical = ch and ch.name or clean
                local key = Rule.lower_trim(canonical)
                if key ~= "" and not present[key] then
                    present[key] = {
                        name = canonical,
                        member = ch and ch.member or nil,
                        member_id = explicit_member_id(ch),
                        matched = ch ~= nil,
                        online = is_online,
                        has_qualified = ch ~= nil and type(ch.qualified) == "boolean",
                        qualified = ch ~= nil and ch.qualified == true,
                    }
                end
            end
        end
    end

    -- Merge main claims and optional guest_claims; latest entry per player wins.
    local all_claims_in = {}
    for i = 1, #claims_in do
        all_claims_in[#all_claims_in + 1] = claims_in[i]
    end
    if type(opts.guest_claims) == "table" then
        for i = 1, #opts.guest_claims do
            all_claims_in[#all_claims_in + 1] = opts.guest_claims[i]
        end
    end

    local claim_by_key = {}
    local claim_keys = {}
    local early_excluded_by_key = {}
    local early_excluded_keys = {}

    local function record_early_excluded(ekey, entry)
        local existing = early_excluded_by_key[ekey]
        if not existing then
            early_excluded_by_key[ekey] = entry
            early_excluded_keys[#early_excluded_keys + 1] = ekey
        elseif (entry.at or 0) >= (existing.at or 0) then
            early_excluded_by_key[ekey] = entry
        end
    end

    for i = 1, #all_claims_in do
        local c = all_claims_in[i]
        if type(c) == "table" and type(c.name) == "string" and c.reason ~= "unusable" then
            local raw_claim = (c.claim == "main" or c.claim == "offspec" or c.claim == "pass") and c.claim or nil
            if raw_claim then
                local clean = Rule.strip_realm(c.name)
                local ckey = Rule.lower_trim(clean)
                local entry_at = type(c.at) == "number" and c.at or 0
                local source = type(c.source) == "string" and c.source or "addon"
                local ch = has_char_roster and Rule.match_character(clean, characters) or nil
                local canon_name = ch and ch.name or clean
                local canon_key = Rule.lower_trim(canon_name)

                local in_raid_now = (raid_member_set[ckey] ~= nil) or (raid_member_set[canon_key] ~= nil)
                local in_kill_roster = (kill_roster_set == nil)
                    or (kill_roster_set[ckey] == true)
                    or (kill_roster_set[canon_key] == true)
                local is_alt = (has_char_roster and ch ~= nil and ch.main == false and not is_guest_character(ch))
                local is_guest = (c.guest == true)
                    or (ch ~= nil and is_guest_character(ch))
                    or (has_char_roster and ch == nil and (in_raid_now or (kill_roster_set ~= nil and kill_roster_set[ckey] == true)))

                local reason
                if is_guest then
                    reason = Rule.GUEST_EXCLUDED_REASON
                elseif not is_alt then
                    local who = present[ckey] or present[canon_key]
                    if not in_kill_roster then
                        reason = Rule.JOINED_LATE_REASON
                    elseif who then
                        local wkey = Rule.lower_trim(who.name)
                        local existing = claim_by_key[wkey]
                        local qual = who.has_qualified and who.qualified or (c.qualified == true)
                        if not existing then
                            claim_by_key[wkey] = {
                                name = who.name,
                                member = who.member,
                                member_id = who.member_id,
                                online = who.online,
                                original_claim = raw_claim,
                                source = source,
                                at = entry_at,
                                qualified = qual,
                            }
                            claim_keys[#claim_keys + 1] = wkey
                        elseif entry_at >= existing.at then
                            existing.original_claim = raw_claim
                            existing.source = source
                            existing.at = entry_at
                            existing.qualified = qual
                        end
                    elseif kill_roster_set then
                        reason = Rule.LEFT_GROUP_REASON
                    end
                end
                if reason and raw_claim ~= "pass" and source ~= "timeout" then
                    local rm_info = raid_member_set[ckey] or raid_member_set[canon_key]
                    record_early_excluded(canon_key, {
                        memberId = canon_name,
                        member = not is_guest and ch and ch.member or nil,
                        claim = raw_claim,
                        original_claim = raw_claim,
                        qualified = not is_guest and ((ch ~= nil and ch.qualified == true) or c.qualified == true),
                        source = source,
                        online = reason ~= Rule.LEFT_GROUP_REASON and (not rm_info or rm_info.online),
                        reason = reason,
                        is_guest = is_guest or nil,
                        at = entry_at,
                    })
                end
            end
        end
    end

    table.sort(claim_keys)
    table.sort(early_excluded_keys)

    -- Apply eligibility exclusions before group selection:
    -- 1. Offline winner did not reconnect before raid end (Rule 4) -> "Did not reconnect before raid end."
    -- 2. Online players missing from master-loot candidates -> "Not eligible for loot."
    --    (Offline players still in the raid group wait until reconnect.)
    -- 3. Prior copy winner in same batch (Rule 2) -> "already won copy in batch"
    --    (Exception: multi_slot == true, prior_total == 1, prior.count == 1, prior win was "main", and copy 2 claim is "main".)
    local raw_claims = {}
    local excluded_claims = {}
    for i = 1, #claim_keys do
        local key = claim_keys[i]
        local entry = claim_by_key[key]
        local is_marked_pass = pass_set[key] == true
        local effective_claim = is_marked_pass and "pass" or entry.original_claim
        local is_timeout_pass = (entry.original_claim == "pass" and entry.source == "timeout" and not is_marked_pass)

        if not is_timeout_pass then
            local prior = prior_copy_map and prior_copy_map[key] or nil
            local keeps_second_copy = multi_slot
                and prior ~= nil
                and prior_total == 1
                and prior.count == 1
                and prior.last_claim == "main"
                and effective_claim == "main"

            local reason
            if effective_claim ~= "pass" then
                if offline_ended_set[key] then
                    reason = Rule.OFFLINE_RAID_END_REASON
                elseif entry.online ~= false and candidate_set and not candidate_set[key] then
                    reason = Rule.NOT_ELIGIBLE_REASON
                elseif prior and not keeps_second_copy then
                    reason = Rule.ALREADY_WON_REASON
                end
            end
            local rows = reason and excluded_claims or raw_claims
            rows[#rows + 1] = {
                memberId = entry.name,
                member = entry.member,
                claim = effective_claim,
                original_claim = entry.original_claim,
                qualified = entry.qualified,
                source = entry.source,
                online = entry.online,
                reason = reason,
            }
        end
    end

    for i = 1, #early_excluded_keys do
        local key = early_excluded_keys[i]
        if not claim_by_key[key] then
            excluded_claims[#excluded_claims + 1] = early_excluded_by_key[key]
        end
    end

    local selected = Rule.select_group(prized, raw_claims)
    local ranked = nil
    local ledger_name = selected and selected.ledger or nil
    local bucket = ledger_name and opts.ledgers and opts.ledgers[ledger_name] or nil
    local assigned_turns = {}
    local winner_turn_after = nil

    if selected then
        -- Assign turns after the highest turn without falling back to character names.
        local missing = {}
        local seen_missing_ids = {}
        local can_order_missing = true
        for i = 1, #selected.memberIds do
            local name = selected.memberIds[i]
            local info = claim_by_key[Rule.lower_trim(name)]
            local entry = bucket and lookup_ledger_entry(bucket, name, info and info.member) or nil
            if not entry then
                local mid = info and info.member_id or nil
                missing[#missing + 1] = {
                    name = name,
                    member_id = mid,
                }
                if not mid or seen_missing_ids[mid] then
                    can_order_missing = false
                else
                    seen_missing_ids[mid] = true
                end
            end
        end

        if #missing > 1 then
            if not can_order_missing then
                return nil, "missing_turns"
            end
            table.sort(missing, function(a, b)
                return a.member_id < b.member_id
            end)
        end

        local next_turn = (bucket and bucket.next_turn) or 1
        for i = 1, #missing do
            assigned_turns[missing[i].name] = next_turn
            next_turn = next_turn + 1
        end

        local standings = {}
        for i = 1, #selected.memberIds do
            local name = selected.memberIds[i]
            local info = claim_by_key[Rule.lower_trim(name)]
            local entry = bucket and lookup_ledger_entry(bucket, name, info and info.member) or nil
            standings[i] = {
                memberId = name,
                credit = entry and entry.credit or Rule.ZERO,
                turn = entry and entry.turn or assigned_turns[name],
            }
        end
        local rank_err
        ranked, rank_err = Rule.rank_group(standings)
        if not ranked then
            return nil, rank_err or "invalid_turn"
        end
        if ranked.contested then
            winner_turn_after = next_turn
        else
            winner_turn_after = ranked.winner.turn
        end
    end

    -- Build UI + outbox claimants list: included (in ranked order), then outside/passed, then excluded.
    local included_set = {}
    local claimants = {}
    local ui_claimants = {}
    if ranked then
        for i = 1, #ranked.order do
            local st = ranked.order[i]
            included_set[st.memberId] = true
            local info = claim_by_key[Rule.lower_trim(st.memberId)]
            local reason = ranked.reasons[st.memberId] or ""
            local change = ranked.changes[st.memberId]
            local after_credit = change and Rule.add_credit(st.credit, change) or st.credit
            local after_turn = (i == 1 and ranked.contested) and winner_turn_after or st.turn
            local before_frac = Rule.credit_fraction(st.credit)
            local after_frac = Rule.credit_fraction(after_credit)
            claimants[#claimants + 1] = {
                name = st.memberId,
                claim = info.original_claim,
                group = selected.name,
                included = true,
                reason = reason,
                credit_before = before_frac,
                turn_before = st.turn,
                credit_after = after_frac,
                turn_after = after_turn,
            }
            ui_claimants[#ui_claimants + 1] = {
                name = st.memberId,
                claim = info.original_claim,
                group = selected.name,
                included = true,
                passed = false,
                excluded = false,
                online = info.online ~= false,
                source = info.source,
                credit_text = Rule.credit_text(st.credit),
                credit_before = before_frac,
                credit_after = after_frac,
                turn = st.turn,
                turn_before = st.turn,
                turn_after = after_turn,
                reason = reason,
                is_winner = (i == 1),
            }
        end
    end

    local function ledger_for_outside(c)
        if bucket then return bucket end
        if not opts.ledgers then return nil end
        if c.original_claim == "offspec" then return opts.ledgers.offspec end
        return opts.ledgers[prized and "prized" or "ordinary"]
    end

    -- Append outside-group and passed claimants deterministically.
    for i = 1, #raw_claims do
        local c = raw_claims[i]
        if not included_set[c.memberId] then
            local reason = selected and Rule.outside_reason(selected.name, c)
                or (c.claim == "pass" and "Passed." or "Not eligible.")
            local grp = group_label(prized, c.original_claim, c.qualified)
            local display_bucket = ledger_for_outside(c)
            local entry = display_bucket and lookup_ledger_entry(display_bucket, c.memberId, c.member) or nil
            local frac = entry and Rule.credit_fraction(entry.credit) or nil
            local turn = entry and entry.turn or nil
            claimants[#claimants + 1] = {
                name = c.memberId,
                claim = c.claim,
                group = grp,
                included = false,
                reason = reason,
                credit_before = frac,
                turn_before = turn,
                credit_after = frac,
                turn_after = turn,
            }
            ui_claimants[#ui_claimants + 1] = {
                name = c.memberId,
                claim = c.claim,
                group = grp,
                included = false,
                passed = (c.claim == "pass"),
                excluded = false,
                online = c.online ~= false,
                source = c.source,
                credit_text = entry and Rule.credit_text(entry.credit) or "0",
                credit_before = frac,
                credit_after = frac,
                turn = turn,
                turn_before = turn,
                turn_after = turn,
                reason = reason,
                is_winner = false,
            }
        end
    end

    -- Append excluded claimants (non-candidate, two-copies, guest, late joiner, left group, offline raid-end).
    for i = 1, #excluded_claims do
        local c = excluded_claims[i]
        local grp = c.is_guest and "guest" or group_label(prized, c.original_claim, c.qualified)
        local display_bucket = (not c.is_guest) and ledger_for_outside(c) or nil
        local entry = display_bucket and lookup_ledger_entry(display_bucket, c.memberId, c.member) or nil
        local frac = entry and Rule.credit_fraction(entry.credit) or nil
        local turn = entry and entry.turn or nil
        claimants[#claimants + 1] = {
            name = c.memberId,
            claim = c.claim,
            group = grp,
            included = false,
            reason = c.reason,
            credit_before = frac,
            turn_before = turn,
            credit_after = frac,
            turn_after = turn,
        }
        ui_claimants[#ui_claimants + 1] = {
            name = c.memberId,
            claim = c.claim,
            group = grp,
            included = false,
            passed = false,
            excluded = true,
            online = c.online ~= false,
            source = c.source,
            credit_text = entry and Rule.credit_text(entry.credit) or "0",
            credit_before = frac,
            credit_after = frac,
            turn = turn,
            turn_before = turn,
            turn_after = turn,
            reason = c.reason,
            is_winner = false,
        }
    end

    local winner_name = ranked and ranked.winner.memberId or nil
    local winner_info = winner_name and claim_by_key[Rule.lower_trim(winner_name)] or nil

    return {
        prized = prized,
        multi_slot = multi_slot,
        selected_group = selected and selected.name or nil,
        ledger = ledger_name,
        winner = winner_name,
        winner_claim = winner_info and winner_info.original_claim or nil,
        winner_online = not (winner_info ~= nil and winner_info.online == false),
        contested = ranked and ranked.contested or false,
        unclaimed = (selected == nil),
        ranked = ranked,
        assigned_turns = assigned_turns,
        claimants = claimants,
        ui_claimants = ui_claimants,
        passes = pass_list,
    }
end

-- Short ASD-STE100 reason shown under the primary Give button.
function Rule.short_reason(decision)
    if type(decision) ~= "table" or not decision.winner then
        return ""
    end
    local prefix
    if decision.ledger == "offspec" then
        prefix = "Offspec"
    elseif decision.prized or decision.ledger == "prized" then
        prefix = "Prized"
    else
        prefix = "Main spec"
    end
    if not decision.contested then
        return prefix .. ", only claim."
    end
    local winner_reason = decision.ranked and decision.ranked.reasons and decision.ranked.reasons[decision.winner] or ""
    if winner_reason == "Wins: equal credit, earlier turn." then
        return prefix .. ", next turn."
    end
    return prefix .. ", highest credit."
end

-- Applies a confirmed contested decision to a working ledgers table in place.
function Rule.apply_decision(ledgers, decision)
    if not decision or not decision.contested or not decision.winner or not decision.ledger or not decision.ranked then
        return false
    end
    local bucket = ledgers[decision.ledger]
    if not bucket then return false end

    local assigned = type(decision.assigned_turns) == "table" and decision.assigned_turns or {}
    local missing = {}
    for member_id in pairs(decision.ranked.changes) do
        local key = Rule.lower_trim(member_id)
        if not bucket.by_key[key] then
            missing[#missing + 1] = {
                name = member_id,
                turn = assigned[member_id],
            }
        end
    end
    if #missing > 1 then
        table.sort(missing, function(a, b)
            local ta = is_valid_turn(a.turn) and a.turn or math.huge
            local tb = is_valid_turn(b.turn) and b.turn or math.huge
            return ta < tb
        end)
    end
    for i = 1, #missing do
        local m = missing[i]
        local assigned_turn = is_valid_turn(m.turn) and m.turn or bucket.next_turn
        local entry = { name = m.name, credit = Rule.ZERO, turn = assigned_turn }
        if assigned_turn >= bucket.next_turn then
            bucket.next_turn = assigned_turn + 1
        end
        bucket.entries[#bucket.entries + 1] = entry
        bucket.by_key[Rule.lower_trim(m.name)] = entry
    end

    for member_id, change in pairs(decision.ranked.changes) do
        local key = Rule.lower_trim(member_id)
        local entry = bucket.by_key[key]
        entry.credit = Rule.add_credit(entry.credit, change)
    end

    local winner_entry = bucket.by_key[Rule.lower_trim(decision.winner)]
    if winner_entry then
        winner_entry.turn = bucket.next_turn
        bucket.next_turn = bucket.next_turn + 1
    end
    return true
end

if type(ns) == "table" then ns.Rule = Rule end
return Rule
