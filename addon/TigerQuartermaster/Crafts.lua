local _, ns = ...

local Crafts = {}
Crafts.PREFIX = "TigerQMC"
Crafts.MAX_EVENT_BYTES = 96 * 1024
Crafts.DAY = 86400
-- Required reagents of a recipe, kept once per recipe ID (SYNC.md, "Recipe reagents").
Crafts.MAX_REAGENTS = 12
Crafts.MAX_REAGENT_COUNT = 100
Crafts.MAX_REAGENT_RECIPES = 4096

local professions = {
    {"alchemy", "Alchemy", 171, "Alchimie", "Alquimia", "Алхимия", "연금술", "炼金术", "鍊金術"},
    {"blacksmithing", "Blacksmithing", 164, "Schmiedekunst", "Forge", "Herrería", "Ferraria", "Кузнечное дело", "대장기술", "锻造", "鍛造"},
    {"enchanting", "Enchanting", 333, "Verzauberkunst", "Enchantement", "Encantamiento", "Encantamento", "Наложение чар", "마법부여", "附魔"},
    {"engineering", "Engineering", 202, "Ingenieurskunst", "Ingénierie", "Ingeniería", "Engenharia", "Инженерное дело", "기계공학", "工程学", "工程學"},
    {"herbalism", "Herbalism", 182, "Kräuterkunde", "Herboristerie", "Herboristería", "Herborismo", "Травничество", "약초채집", "草药学", "草藥學"},
    {"leatherworking", "Leatherworking", 165, "Lederverarbeitung", "Travail du cuir", "Peletería", "Couraria", "Кожевничество", "가죽세공", "制皮", "製皮"},
    {"mining", "Mining", 186, "Smelting", "Bergbau", "Verhüttung", "Minage", "Fonte", "Minería", "Mineração", "Горное дело", "채광", "采矿", "採礦"},
    {"skinning", "Skinning", 393, "Kürschnerei", "Dépeçage", "Desuello", "Esfolamento", "Снятие шкур", "무두질", "剥皮", "剝皮"},
    {"tailoring", "Tailoring", 197, "Schneiderei", "Couture", "Sastrería", "Alfaiataria", "Портняжное дело", "재봉술", "裁缝", "裁縫"},
    {"cooking", "Cooking", 185, "Kochkunst", "Cuisine", "Cocina", "Culinária", "Кулинария", "요리", "烹饪", "烹飪"},
    {"first_aid", "First Aid", 129, "Erste Hilfe", "Secourisme", "Primeros auxilios", "Primeiros Socorros", "Первая помощь", "응급치료", "急救"},
    {"fishing", "Fishing", 356, "Angeln", "Pêche", "Pesca", "Рыбная ловля", "낚시", "钓鱼", "釣魚"},
}

-- Lower case for search: ASCII plus the Latin-1 capitals (UTF-8 "\195\128" to "\195\158", except the sign "\195\151").
local function lower_latin(byte)
    if byte ~= "\151" then return "\195" .. string.char(byte:byte() + 32) end
end

local function fold(text)
    local lower = text:lower()
    if lower:find("\195", 1, true) then lower = lower:gsub("\195([\128-\158])", lower_latin) end
    if #lower > 0 and (lower:byte(1) <= 32 or lower:byte(-1) <= 32) then
        return (lower:gsub("^%s+", ""):gsub("%s+$", ""))
    end
    return lower
end

Crafts.codes = {}
Crafts.labels = {}
local aliases = {}
for _, row in ipairs(professions) do
    local code = row[1]
    Crafts.codes[#Crafts.codes + 1] = code
    Crafts.labels[code] = row[2]
    for _, name in ipairs(row) do aliases[fold(tostring(name))] = code end
end

function Crafts.profession(value)
    return aliases[fold(tostring(value))]
end

local function integer(value, min, max)
    return type(value) == "number" and value >= min and value <= max and value == math.floor(value)
end
Crafts.integer = integer

local function hash_text(value)
    return type(value) == "string" and #value == 8 and value:match("^[0-9a-f]+$") ~= nil
end

local function unix(value)
    return integer(value, 1000000000, 4000000000)
end

local function spaces(code)
    return code == 32 or code == 160 or code == 5760 or (code >= 8192 and code <= 8202)
        or code == 8232 or code == 8233 or code == 8239 or code == 8287 or code == 12288 or code == 65279
end

local function clean_text(value, limit)
    if type(value) ~= "string" then return nil end
    if value:find("|[acdhknrst|ACDHKNRST]") then return nil end
    if not value:find("[^ -~]") then
        local trimmed = value:match("^ *(.-) *$")
        if #trimmed > limit then return nil end
        return trimmed
    end
    local first, last, pos = nil, nil, 1
    while pos <= #value do
        local head = value:byte(pos)
        local width, code = 1, head
        if head >= 194 and head <= 223 then width, code = 2, head - 192
        elseif head >= 224 and head <= 239 then width, code = 3, head - 224
        elseif head >= 240 and head <= 244 then width, code = 4, head - 240
        elseif head >= 128 then return nil end
        for i = 1, width - 1 do
            local byte = value:byte(pos + i)
            if not byte or byte < 128 or byte > 191 then return nil end
            code = code * 64 + byte - 128
        end
        if (width == 3 and code < 2048) or (width == 4 and code < 65536)
            or code > 1114111 or (code >= 55296 and code <= 57343)
            or code < 32 or (code >= 127 and code <= 159)
        then return nil end
        if not spaces(code) then
            first = first or pos
            last = pos + width - 1
        end
        pos = pos + width
    end
    if not first then return "" end
    if last - first + 1 > limit then return nil end
    return value:sub(first, last)
end

function Crafts.scan_text(value, limit)
    if type(value) ~= "string" then return nil end
    value = value:gsub("|[cC]%x%x%x%x%x%x%x%x", ""):gsub("|[rR]", "")
        :gsub("|[Hh][^|]*|[Hh](.-)|[Hh]", "%1")
    return clean_text(value, limit)
end

local function fields(...)
    local parts = {}
    for i = 1, select("#", ...) do
        local value = tostring(select(i, ...))
        parts[i] = #value .. ":" .. value
    end
    return table.concat(parts)
end

local function reader(text)
    local pos = 1
    return function()
        if pos > #text then return nil end
        local first, last, n = text:find("^(%d+):", pos)
        n = tonumber(n)
        if not first or n > #text - last or #tostring(n) ~= last - first then
            pos = #text + 2
            return nil
        end
        pos = last + n + 1
        return text:sub(last + 1, pos - 1)
    end, function() return pos == #text + 1 end
end

local function bytes_less(a, b)
    for i = 1, math.min(#a, #b) do
        local x, y = a:byte(i), b:byte(i)
        if x ~= y then return x < y end
    end
    return #a < #b
end

local recipe_fields = {"recipe_name", "item_name", "item_id", "recipe_id", "category"}
local recipe_limits = {recipe_name = 120, item_name = 120, category = 64}

local function recipe_tuple(recipe)
    return recipe.recipe_name, recipe.item_name or "", recipe.item_id or 0, recipe.recipe_id or 0, recipe.category or ""
end

local function from_tuple(name, item, item_id, recipe_id, category)
    if type(name) ~= "string" or type(item) ~= "string" or type(category) ~= "string"
        or not integer(item_id, 0, 2147483647) or not integer(recipe_id, 0, 2147483647)
    then return nil end
    return {
        recipe_name = name, item_name = item ~= "" and item or nil, category = category ~= "" and category or nil,
        item_id = item_id ~= 0 and item_id or nil, recipe_id = recipe_id ~= 0 and recipe_id or nil,
    }
end

function Crafts.recipe_key(recipe)
    return recipe.recipe_id and tostring(recipe.recipe_id)
        or fields(recipe.recipe_name, recipe.item_id or 0, recipe.category or "")
end

local function array(value, maximum)
    if type(value) ~= "table" or #value > maximum then return false end
    local count = 0
    for key in pairs(value) do
        if not integer(key, 1, #value) then return false end
        count = count + 1
    end
    return count == #value
end

local function check_recipe(recipe)
    if type(recipe) ~= "table" then return nil end
    local row = {}
    for key, value in pairs(recipe) do
        if recipe_limits[key] then
            local cleaned = clean_text(value, recipe_limits[key])
            if not cleaned then return nil end
            if cleaned ~= "" then row[key] = cleaned end
        elseif (key == "item_id" or key == "recipe_id") and integer(value, 1, 2147483647) then
            row[key] = value
        else
            return nil
        end
    end
    if not row.recipe_name then return nil end
    return row
end

local function checked_recipes(recipes)
    if not array(recipes, 1024) then return nil end
    local checked, seen = {}, {}
    for i, recipe in ipairs(recipes) do
        local row = check_recipe(recipe)
        if not row then return nil end
        local key = Crafts.recipe_key(row)
        if seen[key] then return nil end
        seen[key] = true
        checked[i] = row
    end
    return checked
end

local function recipe_intern_key(recipe)
    return (recipe.recipe_id or 0) .. "\0" .. (recipe.item_id or 0) .. "\0"
        .. (recipe.recipe_name or "") .. "\0" .. (recipe.item_name or "") .. "\0" .. (recipe.category or "")
end

local function intern_book_list(recipes, pool)
    for i = 1, #recipes do
        local recipe = recipes[i]
        if type(recipe) == "table" then
            local key = recipe_intern_key(recipe)
            local shared = pool[key]
            if shared then
                if shared ~= recipe then recipes[i] = shared end
            else
                pool[key] = recipe
            end
        end
    end
end

-- Interns the recipes of every book in by_char: a table of character -> rows -> record.
local function intern_rows(by_char, pool)
    if type(by_char) ~= "table" then return end
    for _, rows in pairs(by_char) do
        if type(rows) == "table" then
            for _, record in pairs(rows) do
                local book = type(record) == "table" and record.book
                if type(book) == "table" and type(book.recipes) == "table" then
                    intern_book_list(book.recipes, pool)
                end
            end
        end
    end
end

function Crafts.intern_saved(saved, pool)
    if type(saved) ~= "table" then return pool end
    pool = pool or {}
    if type(saved.guilds) == "table" then
        for _, cache in pairs(saved.guilds) do intern_rows(cache, pool) end
    end
    if type(saved.own) == "table" then
        for _, own in pairs(saved.own) do
            if type(own) == "table" then intern_rows(own.scans, pool) end
        end
    end
    return pool
end

function Crafts.canonical(content)
    local parts = {fields(content.op, content.profession)}
    if content.op == "rank" then
        parts[2] = fields(content.skill, content.max_skill)
    elseif content.op == "book" then
        local keyed = {}
        for _, recipe in ipairs(content.recipes) do keyed[Crafts.recipe_key(recipe)] = recipe end
        local keys = {}
        for key in pairs(keyed) do keys[#keys + 1] = key end
        table.sort(keys, bytes_less)
        for _, key in ipairs(keys) do parts[#parts + 1] = fields(recipe_tuple(keyed[key])) end
    end
    return table.concat(parts)
end

local bit_bxor = type(bit) == "table" and type(bit.bxor) == "function" and bit.bxor or nil
local xor_nibble
if not bit_bxor then
    xor_nibble = {}
    for a = 0, 15 do
        xor_nibble[a] = {}
        for b = 0, 15 do
            local result, mask = 0, 1
            for _ = 1, 4 do
                if math.floor(a / mask) % 2 ~= math.floor(b / mask) % 2 then result = result + mask end
                mask = mask * 2
            end
            xor_nibble[a][b] = result
        end
    end
end

local sbyte = string.byte

local function fnv_step(hash, text)
    for i = 1, #text do
        local byte = sbyte(text, i)
        if bit_bxor then
            hash = bit_bxor(hash, byte)
        else
            local low = hash % 256
            hash = hash - low + xor_nibble[low % 16][byte % 16]
                + 16 * xor_nibble[math.floor(low / 16)][math.floor(byte / 16)]
        end
        -- The prime is 2^24 + 403. Both products stay exact in a Lua double.
        hash = (hash * 403 + (hash % 256) * 16777216) % 4294967296
    end
    return hash
end

local function fnv(text)
    return string.format("%08x", fnv_step(2166136261, text))
end

function Crafts.hash(content)
    return fnv(Crafts.canonical(content))
end

local function json_bytes(text)
    if not text:find('[\\"<>&\226]') then return #text + 2 end
    local _, quotes = text:gsub('[\\"]', "")
    local _, html = text:gsub("[<>&]", "")
    local _, lines = text:gsub("\226\128[\168\169]", "")
    return #text + 2 + quotes + 5 * html + 3 * lines
end

local function pair_bytes(key, value)
    return #key + 3 + (type(value) == "string" and json_bytes(value) or #tostring(value))
end

local function recipe_json_bytes(recipe)
    local bytes = pair_bytes("recipe_name", recipe.recipe_name)
    for j = 2, #recipe_fields do
        local key = recipe_fields[j]
        if recipe[key] ~= nil then bytes = bytes + 1 + pair_bytes(key, recipe[key]) end
    end
    return bytes
end

local book_recipe_bytes = setmetatable({}, {__mode = "k"})

function Crafts.operation_bytes(event, character)
    local total = 2 + 4 + pair_bytes("op", event.op)
        + pair_bytes("character", character or event.character) + pair_bytes("profession", event.profession)
        + pair_bytes("scanned_at", event.scanned_at) + pair_bytes("hash", event.hash)
    if event.op == "rank" then
        return total + 2 + pair_bytes("skill", event.skill) + pair_bytes("max_skill", event.max_skill)
    end
    if event.op == "book" then
        local recipes = event.recipes
        local cached = recipes and book_recipe_bytes[recipes]
        if cached and cached.n == #recipes then
            return total + cached.bytes
        end
        total = total + #',"recipes":[]'
        for i, recipe in ipairs(recipes) do
            total = total + (i > 1 and 3 or 2) + recipe_json_bytes(recipe)
        end
    end
    return total
end

function Crafts.event_bytes(event, seq, at)
    return Crafts.operation_bytes(event) + 3 + pair_bytes("kind", "crafts")
        + pair_bytes("seq", seq or event.seq) + pair_bytes("at", at or event.at)
end

function Crafts.valid_time(at, now, removal)
    return unix(at) and at <= now + 300 and at >= now - (removal and 31 or 30) * Crafts.DAY
end

function Crafts.observation(content, character, at, downloaded)
    character = clean_text(character, 48)
    if not character or character == "" or not Crafts.labels[content.profession] or not unix(at) then
        return nil, "Invalid craft observation"
    end
    local event = {op = content.op, profession = content.profession, character = character, scanned_at = at}
    if event.op == "rank" then
        if not integer(content.max_skill, 0, 2000) or not integer(content.skill, 0, content.max_skill) then
            return nil, "Invalid profession rank"
        end
        event.skill, event.max_skill = content.skill, content.max_skill
    elseif event.op == "book" then
        event.recipes = checked_recipes(content.recipes)
        if not event.recipes then return nil, "Invalid or duplicate recipe" end
    elseif event.op ~= "remove" then
        return nil, "Unknown craft operation"
    end
    event.hash = Crafts.hash(event)
    local size = downloaded and Crafts.operation_bytes(event, "x") or Crafts.event_bytes(event, 2000000000, 4000000000)
    if size > Crafts.MAX_EVENT_BYTES then
        return nil, "Recipe book exceeds 96 KiB"
    end
    return event
end

function Crafts.identity(name, realm)
    if type(name) ~= "string" or name == "" or type(realm) ~= "string" or realm == "" then return nil end
    local character, suffix = name:match("^([^-]+)%-(.+)$")
    local full = (character or name) .. "-" .. (suffix or realm):gsub("%s+", "")
    if clean_text(full, 48) ~= full then return nil end
    return fold(full), full
end

function Crafts.character_name(full)
    return full:match("^([^-]+)") or full
end

local operations = {"rank", "book", "remove"}

function Crafts.merge(cache, key, event, source)
    local rows = cache[key]
    local row = rows and rows[event.profession]
    local op, at = event.op, event.scanned_at
    local previous = row and row[op]
    if previous and at <= previous.scanned_at then
        if at == previous.scanned_at and event.hash ~= previous.hash then return false, "Conflicting craft observation" end
        if at ~= previous.scanned_at or previous.recipes or not event.recipes then return false end
    end
    if op ~= "remove" and row and row.remove and at <= row.remove.scanned_at then return false end
    if op == "book" and not event.recipes and previous and previous.recipes then return false end
    rows = rows or {}
    row = row or {}
    cache[key], rows[event.profession] = rows, row
    if op == "remove" then
        for _, field in ipairs({"rank", "book"}) do
            if row[field] and row[field].scanned_at <= at then row[field] = nil end
        end
    end
    local stored = {}
    for name, value in pairs(event) do stored[name] = value end
    stored.source = source
    row[op] = stored
    return true
end

local READ_STEP = 256

-- With pause, the function calls it after each READ_STEP recipes and rows, so a coroutine can spread the work over frames.
function Crafts.decode_download(data, intern, pause)
    if type(data) ~= "table" or data.v ~= 1 or type(data.complete) ~= "boolean"
        or not array(data.dictionary, 256 * 1024) or not array(data.rows, 1024)
    then return nil end
    local work = 0
    local function did(count)
        work = work + count
        if pause and work >= READ_STEP then
            work = 0
            pause()
        end
    end
    local dictionary, dict_key, dict_field, dict_bytes = {}, {}, {}, {}
    for i, tuple in ipairs(data.dictionary) do
        if not array(tuple, 5) or #tuple ~= 5 then return nil end
        local recipe = from_tuple(unpack(tuple))
        local row = recipe and check_recipe(recipe)
        if not row then return nil end
        if intern then
            local ik = recipe_intern_key(row)
            local shared = intern[ik]
            if shared then row = shared else intern[ik] = row end
        end
        dictionary[i] = row
        dict_key[i] = Crafts.recipe_key(row)
        dict_field[i] = fields(recipe_tuple(row))
        dict_bytes[i] = recipe_json_bytes(row)
        did(1)
    end
    did(#dictionary)
    local dict_order = {}
    for i = 1, #dictionary do dict_order[i] = i end
    table.sort(dict_order, function(a, b)
        local ka, kb = dict_key[a], dict_key[b]
        if ka == kb then return a < b end
        return bytes_less(ka, kb)
    end)
    local dict_rank, rank_field = {}, {}
    for rank, idx in ipairs(dict_order) do
        dict_rank[idx] = rank
        rank_field[rank] = dict_field[idx]
    end
    local out = {complete = data.complete, cache = {}}
    local book_prefix = 2 + 4 + pair_bytes("op", "book") + pair_bytes("character", "x")
    for _, row in ipairs(data.rows) do
        if not array(row, 10) or #row ~= 10 then return nil end
        local name, profession, skill, max_skill, rank_at, rank_hash, book_at, book_hash, removed_at, refs = unpack(row)
        if type(name) ~= "string" or clean_text(name, 48) ~= name or name == "" or not Crafts.labels[profession]
            or not integer(max_skill, 0, 2000) or not integer(skill, 0, max_skill) or type(refs) ~= "string" or #refs > 8192
            or not (removed_at == 0 or unix(removed_at))
            or (rank_at == 0 and (rank_hash ~= "" or skill ~= 0 or max_skill ~= 0))
            or (book_at == 0 and (book_hash ~= "" or (refs ~= "" and refs ~= "-")))
        then return nil end
        local key = fold(name)
        local rows = out.cache[key] or {}
        if rows[profession] then return nil end
        out.cache[key] = rows
        local record = {}
        rows[profession] = record
        did(1)
        for _, op in ipairs(operations) do
            local at = op == "rank" and rank_at or op == "book" and book_at or removed_at
            if at ~= 0 then
                if not unix(at) or (op ~= "remove" and at <= removed_at) then return nil end
                local event
                if op == "book" and refs == "-" then
                    if data.complete or not hash_text(book_hash) then return nil end
                    event = {op = op, profession = profession, character = name, scanned_at = at, hash = book_hash}
                elseif op == "book" then
                    local recipes, seen, ranks = {}, {}, {}
                    local recipe_sum = 0
                    if refs ~= "" then
                        if not refs:match("^[a-z0-9,]+$") or refs:match("^,") or refs:match(",$") or refs:find(",,", 1, true) then return nil end
                        for ref in refs:gmatch("[^,]+") do
                            local idx = #ref <= 4 and tonumber(ref, 36) or nil
                            local recipe = idx and dictionary[idx]
                            if not recipe or #recipes >= 1024 then return nil end
                            local rkey = dict_key[idx]
                            if seen[rkey] then return nil end
                            seen[rkey] = true
                            recipes[#recipes + 1] = recipe
                            ranks[#ranks + 1] = dict_rank[idx]
                            recipe_sum = recipe_sum + dict_bytes[idx]
                        end
                    end
                    local hash_num = fnv_step(2166136261, fields("book", profession))
                    if #ranks > 0 then
                        table.sort(ranks)
                        for i = 1, #ranks do
                            hash_num = fnv_step(hash_num, rank_field[ranks[i]])
                            did(1)
                        end
                    end
                    local hash = string.format("%08x", hash_num)
                    if hash ~= book_hash then return nil end
                    local n = #recipes
                    local recipe_total = #',"recipes":[]' + (n > 0 and (3 * n - 1) or 0) + recipe_sum
                    local size = book_prefix + pair_bytes("profession", profession)
                        + pair_bytes("scanned_at", at) + pair_bytes("hash", hash) + recipe_total
                    if size > Crafts.MAX_EVENT_BYTES then return nil end
                    book_recipe_bytes[recipes] = {n = n, bytes = recipe_total}
                    event = {op = "book", profession = profession, character = name, scanned_at = at, hash = hash, recipes = recipes}
                else
                    local content = {op = op, profession = profession}
                    local expected = op == "rank" and rank_hash or nil
                    if op == "rank" then content.skill, content.max_skill = skill, max_skill end
                    event = Crafts.observation(content, name, at, true)
                    if not event or (expected ~= nil and event.hash ~= expected) then return nil end
                end
                event.source = "download"
                record[op] = event
            end
        end
    end
    return out
end

function Crafts.compact_download(download)
    if type(download) ~= "table" or download.compacted or type(download.cache) ~= "table" then return end
    for _, rows in pairs(download.cache) do
        for _, record in pairs(rows) do
            for _, op in ipairs(operations) do
                local ev = record[op]
                if ev then record[op] = {scanned_at = ev.scanned_at} end
            end
        end
    end
    download.compacted = true
end

local alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
local digits = {}
for i = 1, #alphabet do digits[alphabet:byte(i)] = i - 1 end

local function base64(text)
    local parts, value, bits = {}, 0, 0
    for i = 1, #text do
        value, bits = value * 256 + text:byte(i), bits + 8
        while bits >= 6 do
            bits = bits - 6
            local index = math.floor(value / 2 ^ bits) + 1
            parts[#parts + 1] = alphabet:sub(index, index)
            value = value % 2 ^ bits
        end
    end
    if bits > 0 then
        local index = value * 2 ^ (6 - bits) + 1
        parts[#parts + 1] = alphabet:sub(index, index)
    end
    return table.concat(parts)
end

local function from_base64(text)
    if #text % 4 == 1 then return nil end
    local parts, value, bits = {}, 0, 0
    for i = 1, #text do
        local digit = digits[text:byte(i)]
        if not digit then return nil end
        value, bits = value * 64 + digit, bits + 6
        if bits >= 8 then
            bits = bits - 8
            parts[#parts + 1] = string.char(math.floor(value / 2 ^ bits))
            value = value % 2 ^ bits
        end
    end
    if value == 0 then return table.concat(parts) end
end

local function natural(text, min, max)
    if type(text) ~= "string" or #text > 10 or not text:match("^%d+$") then return nil end
    local n = tonumber(text)
    if tostring(n) == text and integer(n, min, max) then return n end
end

local function observation_key(event)
    return fields(event.character, event.profession, event.op)
end

local function decode_key(key)
    local read, done = reader(key)
    local character, profession, op = read(), read(), read()
    if not done() or type(character) ~= "string" or character == "" or clean_text(character, 48) ~= character
        or not Crafts.labels[profession] or (op ~= "rank" and op ~= "book" and op ~= "remove")
    then return nil end
    return character, profession, op
end

local PAGE_SIZE = 128
local MAX_DIRECTORY = 4096
local CHUNK_SIZE = 200
local MAX_CHUNKS = 1024
local TIMEOUT = 30

local function dir_cursor(root, page)
    return page == 1 and root or root .. "." .. tostring(page)
end

function Crafts.parse_message(body, channel)
    if type(body) ~= "string" or #Crafts.PREFIX + 1 + #body > 255 then return nil end
    local v, kind, tail = body:match("^([^|]+)|([^|]+)|(.+)$")
    if v ~= "C1" then return nil end
    if kind == "D" and channel == "GUILD" then
        local scope, root, count = tail:match("^([^|]+)|([^|]+)|([^|]+)$")
        count = natural(count, 0, MAX_DIRECTORY)
        if (scope == "self" or scope == "officer") and hash_text(root) and count then
            return {kind = kind, scope = scope, root = root, count = count}
        end
    elseif channel == "WHISPER" and kind == "R" then
        local id, op, value = tail:match("^([^|]+)|([^|]+)|(.+)$")
        if not hash_text(id) then return nil end
        if op == "dir" then
            local root, page = value:match("^([0-9a-f]+)%.(%d+)$")
            if root then page = natural(page, 2, MAX_DIRECTORY / PAGE_SIZE) else root, page = value, 1 end
            if hash_text(root) and page then return {kind = kind, id = id, op = op, root = root, page = page} end
        elseif op == "data" then
            local key, at, hash = value:match("^([^|]+)|([^|]+)|([^|]+)$")
            key = key and from_base64(key)
            at = natural(at, 1000000000, 4000000000)
            if key and decode_key(key) and at and hash_text(hash) then
                return {kind = kind, id = id, op = op, key = key, at = at, hash = hash}
            end
        end
    elseif channel == "WHISPER" and kind == "B" then
        local id, index, count, chunk = tail:match("^([^|]+)|([^|]+)|([^|]+)|([A-Za-z0-9_%-]+)$")
        index, count = natural(index, 1, MAX_CHUNKS), natural(count, 1, MAX_CHUNKS)
        if hash_text(id) and index and count and index <= count and #chunk <= CHUNK_SIZE
            and (index == count or #chunk == CHUNK_SIZE)
        then return {kind = kind, id = id, index = index, count = count, chunk = chunk} end
    end
end

local function entry_bytes(entry)
    return fields(entry.key, entry.at, entry.hash, entry.available and "1" or "0")
end

local function directory_hash(entries, complete)
    local parts = {complete and "1" or "0"}
    for _, entry in ipairs(entries) do parts[#parts + 1] = entry_bytes(entry) end
    return fnv(table.concat(parts))
end

local function directory_page(directory, page)
    local start = (page - 1) * PAGE_SIZE + 1
    if page > 1 and start > #directory.entries then return nil end
    local parts = {fields(directory.complete and "1" or "0", dir_cursor(directory.root, page))}
    for i = start, math.min(start + PAGE_SIZE - 1, #directory.entries) do
        parts[#parts + 1] = entry_bytes(directory.entries[i])
    end
    return table.concat(parts)
end

local function decode_page(raw, request, realm, now)
    local read, done = reader(raw)
    local complete, cursor = read(), read()
    if (complete ~= "0" and complete ~= "1") or cursor ~= dir_cursor(request.root, request.page) then return nil end
    local count = math.min(PAGE_SIZE, request.count - (request.page - 1) * PAGE_SIZE)
    local entries = {}
    for i = 1, count do
        local key, at, hash, available = read(), natural(read(), 1000000000, 4000000000), read(), read()
        local character, profession, op
        if key then character, profession, op = decode_key(key) end
        local owner = Crafts.identity(character, realm)
        if not owner or not character:find("-", 1, true) or not Crafts.valid_time(at, now, op == "remove")
            or not hash_text(hash) or (available ~= "1" and (available ~= "0" or op ~= "book"))
        then return nil end
        entries[i] = {key = key, at = at, hash = hash, available = available == "1",
            character = character, owner = owner, profession = profession, op = op}
    end
    if done() then return entries, complete == "1" end
end

local function data_bytes(event)
    return fields(observation_key(event), event.scanned_at, event.hash) .. Crafts.canonical(event)
end

local function decode_observation(raw, expected)
    local read, done = reader(raw)
    local key, at, hash, op, profession = read(), read(), read(), read(), read()
    if key ~= expected.key or at ~= tostring(expected.at) or hash ~= expected.hash
        or op ~= expected.op or profession ~= expected.profession then return nil end
    local content = {op = op, profession = profession}
    if op == "rank" then
        content.skill, content.max_skill = natural(read(), 0, 2000), natural(read(), 0, 2000)
    elseif op == "book" then
        content.recipes = {}
        while not done() do
            local name, item, item_id, recipe_id, category = read(), read(), read(), read(), read()
            local recipe = from_tuple(name, item, natural(item_id, 0, 2147483647), natural(recipe_id, 0, 2147483647), category)
            if not recipe or #content.recipes >= 1024 then return nil end
            content.recipes[#content.recipes + 1] = recipe
        end
    end
    if not done() then return nil end
    local event = Crafts.observation(content, expected.character, expected.at)
    if event and event.hash == hash and raw == data_bytes(event) then return event end
end

local function bytes_to_send(id, raw)
    local encoded = base64(raw)
    local count = math.ceil(#encoded / CHUNK_SIZE)
    if count < 1 or count > MAX_CHUNKS then return nil end
    local packets = {}
    for i = 1, count do
        packets[i] = table.concat({"C1", "B", id, i, count, encoded:sub((i - 1) * CHUNK_SIZE + 1, i * CHUNK_SIZE)}, "|")
    end
    return packets
end

function Crafts.saved(value)
    if type(value) ~= "table" or value.v ~= 1 then value = {v = 1} end
    for _, field in ipairs({"own", "guilds", "pending", "reagents"}) do
        if type(value[field]) ~= "table" then value[field] = {} end
    end
    if next(value.guilds) ~= nil or next(value.own) ~= nil then
        Crafts.intern_saved(value)
    end
    return value
end

-- The required reagents of one recipe from Client.get_recipe_reagents: 1 to 12 rows of a safe name,
-- an optional item ID and a count of 1 to 100. Anything else gives nil, so nothing is kept.
function Crafts.checked_reagents(list)
    if not array(list, Crafts.MAX_REAGENTS) or #list == 0 then return nil end
    local checked = {}
    for i, reagent in ipairs(list) do
        if type(reagent) ~= "table" then return nil end
        local name = Crafts.scan_text(reagent.name, 120)
        if not name or name == "" or not integer(reagent.count, 1, Crafts.MAX_REAGENT_COUNT) then return nil end
        if reagent.item_id ~= nil and not integer(reagent.item_id, 1, 2147483647) then return nil end
        checked[i] = {name = name, count = reagent.count, item_id = reagent.item_id}
    end
    return checked
end

-- A name that the game gave before the item was in its cache. Such a row is read again on the next scan.
local function placeholder(row)
    for _, reagent in ipairs(row) do
        if reagent.name:find("^Item #%d+$") or reagent.name == "Reagent" then return true end
    end
    return false
end

-- True when a scan should read the reagents of this recipe: none are kept yet, or a name is a placeholder.
function Crafts.reagents_needed(saved, recipe_id)
    local row = type(saved.reagents) == "table" and saved.reagents[recipe_id] or nil
    return type(row) ~= "table" or placeholder(row)
end

-- Keep the reagents once per recipe ID, for every character on this account. The watcher adds them to the
-- recipes of a shared book. They are not part of the observation hash, so old scans stay valid.
function Crafts.record_reagents(saved, recipe_id, list)
    if not integer(recipe_id, 1, 2147483647) then return false end
    local checked = Crafts.checked_reagents(list)
    if not checked then return false end
    if type(saved.reagents) ~= "table" then saved.reagents = {} end
    if saved.reagents[recipe_id] == nil then
        local count = 0
        for _ in pairs(saved.reagents) do count = count + 1 end
        if count >= Crafts.MAX_REAGENT_RECIPES then return false end
    end
    saved.reagents[recipe_id] = checked
    return true
end

local function reset_network(session)
    session.queue, session.incoming, session.peers = {}, {}, {}
    session.offers, session.advertised = {}, nil
    session.synced, session.syncing, session.dirty = false, true, true
end

function Crafts.new_session(saved, player, realm, clock, now)
    local key, full = Crafts.identity(player, realm)
    if not key then return nil end
    local own = saved.own[key]
    if type(own) ~= "table" then own = {} end
    if type(own.share_crafts) ~= "boolean" then own.share_crafts = true end
    for _, field in ipairs({"scans", "shared", "withdrawals"}) do
        if type(own[field]) ~= "table" then own[field] = {} end
    end
    saved.own[key] = own
    local seed = tonumber(fnv(fields(key, now)), 16)
    local session = {saved = saved, own = own, key = key, name = full, realm = realm, seed = seed, counter = 0,
        next_packet = clock, next_ad = clock + 10 + seed % 51, refresh_at = clock + 280 + seed % 41,
        initial_sync_until = clock + 60}
    reset_network(session)
    return session
end

function Crafts.pause(session)
    reset_network(session)
    session.scan = nil
end

function Crafts.set_roster(session, roster, now)
    local guild = roster and roster.key
    local old = session.roster
    local changed = session.guild ~= guild or (old and roster and old.officer ~= roster.officer)
    if old and roster and not changed then
        local old_n, new_n = 0, 0
        for key, member in pairs(old.members) do
            old_n = old_n + 1
            if not roster.members[key] or roster.members[key].officer ~= member.officer then changed = true break end
        end
        if not changed then
            for _ in pairs(roster.members) do new_n = new_n + 1 end
            if old_n ~= new_n then changed = true end
        end
    end
    local dirty = changed or old == nil
    if changed then
        session.download_complete = nil
        reset_network(session)
    end
    session.roster, session.guild, session.cache = roster, guild, nil
    if not guild then return end
    local cache = session.saved.guilds[guild]
    if type(cache) ~= "table" then
        cache = {}
        session.saved.guilds[guild] = cache
        dirty = true
    end
    session.cache = cache
    for character in pairs(cache) do
        if not roster.members[character] then
            cache[character] = nil
            session.book_bytes = nil
            dirty = true
        end
    end
    for profession, removal in pairs(session.own.withdrawals[guild] or {}) do
        if not Crafts.valid_time(removal.scanned_at, now, true) then
            session.own.withdrawals[guild][profession] = nil
        elseif Crafts.merge(cache, session.key, removal, "self") then
            session.book_bytes = nil
            dirty = true
        end
    end
    local replayed
    if session.own.share_crafts and roster.members[session.key] then
        local shared_guild = session.own.shared[guild]
        for profession, row in pairs(session.own.scans[session.key] or {}) do
            local removal = row.remove
            if removal and Crafts.valid_time(removal.scanned_at, now, true)
                and Crafts.merge(cache, session.key, removal, "self")
            then
                if shared_guild and shared_guild[profession] then
                    shared_guild[profession] = math.max(shared_guild[profession], removal.scanned_at)
                end
                session.book_bytes = nil
                dirty = true
                replayed = replayed or {}
                replayed[#replayed + 1] = removal
            end
        end
    end
    for _, saved_cache in pairs(session.saved.guilds) do
        for character, rows in pairs(saved_cache) do
            for profession, row in pairs(rows) do
                for _, op in ipairs(operations) do
                    local ev = row[op]
                    if ev and not Crafts.valid_time(ev.scanned_at, now, op == "remove") then
                        row[op], session.book_bytes = nil, nil
                        dirty = true
                    end
                end
                if next(row) == nil then rows[profession] = nil end
            end
            if next(rows) == nil then saved_cache[character] = nil end
        end
    end
    if dirty then session.dirty = true end
    return replayed
end

local function count_book_bytes(session)
    local bytes = 0
    for _, cache in pairs(session.saved.guilds) do
        for _, rows in pairs(cache) do
            for _, row in pairs(rows) do
                if row.book and row.book.recipes then
                    local size = row.book.payload_bytes or Crafts.event_bytes(row.book, 2000000000, 4000000000)
                    row.book.payload_bytes = size
                    bytes = bytes + size
                end
            end
        end
    end
    return bytes
end

local function merge_shared(session, owner, event, source)
    local record = (session.cache[owner] or {})[event.profession] or {}
    local last = record[event.op]
    if last and (event.scanned_at < last.scanned_at
        or (event.scanned_at == last.scanned_at and event.hash == last.hash and (last.recipes ~= nil or event.recipes == nil)))
    then
        return false
    end
    if event.op ~= "remove" and record.remove and event.scanned_at <= record.remove.scanned_at then
        return false
    end
    if event.op == "book" and event.recipes then
        local op_bytes = Crafts.operation_bytes(event)
        local size = op_bytes + 3 + pair_bytes("kind", "crafts")
            + pair_bytes("seq", 2000000000) + pair_bytes("at", 4000000000)
        local limit_size = source == "download"
            and (op_bytes - pair_bytes("character", event.character) + pair_bytes("character", "x"))
            or size
        if limit_size > Crafts.MAX_EVENT_BYTES then return false, "Recipe book exceeds 96 KiB" end
        session.book_bytes = session.book_bytes or count_book_bytes(session)
        if session.book_bytes + size - (last and last.payload_bytes or 0) > 6 * 1024 * 1024 then
            return false, "Guild recipe cache is full"
        end
        event.payload_bytes = size
    end
    local accepted, reason = Crafts.merge(session.cache, owner, event, source)
    if accepted then
        if event.op == "book" and session.book_bytes then
            session.book_bytes = session.book_bytes + (event.payload_bytes or 0) - (last and last.payload_bytes or 0)
        elseif event.op == "remove" and record.book == nil then
            session.book_bytes = nil
        end
    end
    return accepted, reason
end

local function find_roster_member(session, name)
    local key = Crafts.identity(name, session.realm)
    if key and session.roster.members[key] then return key, true end
    local first = name:match("^(%S+)%s")
    key = first and Crafts.identity(first, session.realm)
    if key and session.roster.members[key] then return key, false end
end

function Crafts.hydrate(session, download, now)
    if not session.cache or not download or download.compacted then return end
    session.download_complete = session.download_complete ~= false and download.complete
    local matches, exact = {}, {}
    for name, rows in pairs(download.cache) do
        local key, direct = find_roster_member(session, name)
        if key then
            if direct then
                matches[key], exact[key] = rows, true
            elseif not exact[key] then
                if matches[key] == nil then matches[key] = rows else matches[key] = false end
            end
        end
    end
    for key, rows in pairs(matches) do
        if rows and (key ~= session.key or session.own.share_crafts) then
            for _, record in pairs(rows) do
                for _, op in ipairs(operations) do
                    local observation = record[op]
                    if observation and Crafts.valid_time(observation.scanned_at, now, op == "remove") then
                        local copy = {}
                        for field, value in pairs(observation) do copy[field] = value end
                        copy.character = session.roster.members[key].name
                        local _, reason = merge_shared(session, key, copy, "download")
                        if reason then session.reason = reason end
                    end
                end
            end
        end
    end
    session.dirty = true
end

local function changed_daily(previous, event)
    return not previous or (event.scanned_at > previous.scanned_at
        and (event.hash ~= previous.hash or event.scanned_at - previous.scanned_at >= Crafts.DAY))
end

function Crafts.record_scan(session, event)
    local changed = Crafts.merge(session.own.scans, session.key, event, "self")
    if not session.own.share_crafts or not session.cache then return changed end
    local cache_row = (session.cache[session.key] or {})[event.profession] or {}
    if not changed_daily(cache_row[event.op], event) then return changed end
    local shared, reason = merge_shared(session, session.key, event, "self")
    if reason then session.reason = reason end
    if shared then
        local history = session.own.shared[session.guild] or {}
        session.own.shared[session.guild] = history
        history[event.profession] = math.max(history[event.profession] or 0, event.scanned_at)
        session.dirty = true
        return true, event
    end
    return changed
end

function Crafts.set_sharing(session, enabled, now)
    if enabled == session.own.share_crafts then return end
    session.own.share_crafts = enabled
    if enabled then return end
    reset_network(session)
    session.book_bytes = nil
    for guild, history in pairs(session.own.shared) do
        local removals = session.own.withdrawals[guild] or {}
        session.own.withdrawals[guild] = removals
        for profession, at in pairs(history) do
            local removal = Crafts.observation({op = "remove", profession = profession}, session.name, math.max(now, at + 1))
            if removal then removals[profession] = removal end
        end
        session.own.shared[guild] = nil
    end
    for guild, cache in pairs(session.saved.guilds) do
        cache[session.key] = nil
        for _, removal in pairs(session.own.withdrawals[guild] or {}) do
            Crafts.merge(cache, session.key, removal, "self")
        end
    end
end

local function build_directory(session, now)
    local entries = {}
    local scope = session.roster.officer and "officer" or "self"
    local complete = scope == "self" or session.download_complete ~= false
    for owner, rows in pairs(session.cache) do
        if session.roster.members[owner] and (owner == session.key or scope == "officer") then
            for _, record in pairs(rows) do
                for _, op in ipairs(operations) do
                    local event = record[op]
                    if event and Crafts.valid_time(event.scanned_at, now, op == "remove")
                        and (event.source == "self" or (owner ~= session.key and (event.source == "owner" or event.source == "download")))
                        and (owner ~= session.key or session.own.share_crafts or op == "remove")
                    then
                        local available = op ~= "book" or event.recipes ~= nil
                        entries[#entries + 1] = {key = observation_key(event), at = event.scanned_at, hash = event.hash,
                            event = event, available = available}
                        if not available then complete = false end
                    end
                end
            end
        end
    end
    table.sort(entries, function(a, b)
        local x, y = a.event, b.event
        if x.character ~= y.character then return bytes_less(x.character, y.character) end
        if x.profession ~= y.profession then return bytes_less(x.profession, y.profession) end
        return bytes_less(x.op, y.op)
    end)
    if #entries > MAX_DIRECTORY then
        complete = false
        for i = MAX_DIRECTORY + 1, #entries do entries[i] = nil end
    end
    local by_key = {}
    for _, entry in ipairs(entries) do by_key[entry.key] = entry end
    return {entries = entries, by_key = by_key, complete = complete, scope = scope, root = directory_hash(entries, complete)}
end

local function add_job(session, job)
    if #session.queue >= 32 then return false end
    local count = 0
    for _, other in ipairs(session.queue) do
        if other.peer == job.peer and job.peer then count = count + 1 end
        if job.response and other.response and other.peer == job.peer and other.id == job.id then return false end
    end
    if count >= 2 then return false end
    job.index = 1
    session.queue[#session.queue + 1] = job
    return true
end

local function request(session, peer, wanted, clock)
    local total, count = 0, 0
    for _, waiting in pairs(session.incoming) do
        total = total + 1
        if waiting.peer == peer then
            if waiting.op == wanted.op and waiting.key == wanted.key and waiting.root == wanted.root then return false end
            count = count + 1
        end
        if wanted.op == "data" and waiting.key == wanted.key then return false end
    end
    if total >= 8 or count >= 2 then return false end
    session.counter = session.counter + 1
    local id = string.format("%08x", (session.seed + session.counter) % 4294967296)
    local value = wanted.op == "dir" and dir_cursor(wanted.root, wanted.page)
        or table.concat({base64(wanted.key), wanted.entry.at, wanted.entry.hash}, "|")
    local packet = table.concat({"C1", "R", id, wanted.op, value}, "|")
    if not add_job(session, {peer = peer, id = id, packets = {packet}, deadline = clock + TIMEOUT}) then return false end
    wanted.peer, wanted.parts, wanted.received, wanted.deadline = peer, {}, 0, clock + TIMEOUT
    session.incoming[id] = wanted
    return true
end

local function need_observation(session, entry)
    local row = (session.cache[entry.owner] or {})[entry.profession] or {}
    local current = row[entry.op]
    return (entry.op == "remove" or not row.remove or row.remove.scanned_at < entry.at)
        and (not current or current.scanned_at < entry.at
            or (entry.op == "book" and current.scanned_at == entry.at and current.hash == entry.hash and not current.recipes))
end

-- The game said that this member is not playing. The member is offline, whatever the roster cache says.
-- The ad, the requests and the jobs of the member go, so nobody whispers it again.
function Crafts.mark_offline(session, name)
    local peer = session.roster and Crafts.identity(name, session.realm)
    local member = peer and session.roster.members[peer]
    if not member or peer == session.key then return false end
    member.online = false
    session.peers[peer] = nil
    for id, request in pairs(session.incoming) do
        if request.peer == peer then session.incoming[id] = nil end
    end
    for i = #session.queue, 1, -1 do
        if session.queue[i].peer == peer then table.remove(session.queue, i) end
    end
    return true
end

local function can_whisper(session, peer)
    local member = session.roster.members[peer]
    return member ~= nil and member.online ~= false
end

local function schedule_requests(session, clock, now, visible, profession)
    if next(session.peers) == nil then
        session.synced = false
        session.syncing = clock < session.initial_sync_until
        return
    end
    local best = {}
    local syncing, complete, partial = false, false, false
    for peer, ad in pairs(session.peers) do
        if ad.expires > clock and can_whisper(session, peer) then
            if not ad.entries then
                syncing = true
                if clock >= (ad.retry_at or 0) and (ad.scope == "officer" or visible or session.roster.officer or session.cache[peer]) then
                    local page = ad.pages and math.floor(#ad.pages / PAGE_SIZE) + 1 or 1
                    if request(session, peer, {op = "dir", root = ad.root, count = ad.count, page = page}, clock) then
                        ad.retry_at = clock + TIMEOUT
                    end
                end
            else
                if ad.scope == "officer" then
                    if ad.complete then complete = true else partial = true end
                end
                for _, entry in ipairs(ad.entries) do
                    if (entry.owner ~= session.key or entry.op == "remove")
                        and Crafts.valid_time(entry.at, now, entry.op == "remove") and need_observation(session, entry)
                    then
                        if entry.available then
                            syncing = true
                            local previous = best[entry.key]
                            local tried = session.offers[entry.key]
                            local weight = peer == entry.owner and 2 or 1
                            if tried and tried.peer == peer and tried.at == entry.at and tried.retry_at <= clock then weight = 0 end
                            if not previous or weight > previous.weight
                                or (weight == previous.weight and (entry.at > previous.entry.at
                                    or (entry.at == previous.entry.at and peer < previous.peer)))
                            then best[entry.key] = {entry = entry, peer = peer, weight = weight} end
                        elseif not complete then
                            syncing = true
                        end
                    end
                end
            end
        end
    end
    local choices = {}
    for _, candidate in pairs(best) do choices[#choices + 1] = candidate end
    table.sort(choices, function(a, b)
        local function priority(row)
            if row.entry.op == "remove" then return 1 end
            if visible and (not profession or row.entry.profession == profession) then return 2 end
            if session.roster.officer and row.peer == row.entry.owner then return 3 end
            return 4
        end
        local pa, pb = priority(a), priority(b)
        if pa ~= pb then return pa < pb end
        return bytes_less(a.entry.key, b.entry.key)
    end)
    for _, choice in ipairs(choices) do
        local entry = choice.entry
        local tried = session.offers[entry.key]
        if (visible or session.roster.officer or entry.op == "remove")
            and (not tried or tried.at ~= entry.at or tried.retry_at <= clock)
            and request(session, choice.peer, {op = "data", root = session.peers[choice.peer].root, key = entry.key, entry = entry}, clock)
        then session.offers[entry.key] = {at = entry.at, peer = choice.peer, retry_at = clock + TIMEOUT} end
    end
    session.synced = complete and not syncing
    session.syncing = syncing or (not complete and (partial or clock < session.initial_sync_until))
end

local function raw_response(session, request)
    local advertised = session.advertised
    if not advertised then return nil end
    if request.op == "dir" then
        if request.root == advertised.root then return directory_page(advertised, request.page) end
    else
        local entry = advertised.by_key[request.key]
        if entry and entry.available and request.at == entry.at and request.hash == entry.hash then
            local owner = Crafts.identity(entry.event.character, session.realm)
            local current = (session.cache[owner] or {})[entry.event.profession] or {}
            if current[entry.event.op] == entry.event then return data_bytes(entry.event) end
        end
    end
end

local function receive_chunk(session, peer, msg, clock, now)
    local request = session.incoming[msg.id]
    if not request or request.peer ~= peer or request.deadline <= clock then return nil end
    local ad = session.peers[peer]
    if not ad or ad.root ~= request.root or (ad.scope == "officer" and not session.roster.members[peer].officer) then
        session.incoming[msg.id] = nil
        return nil
    end
    local duplicate = request.parts[msg.index]
    if (request.count_chunks and request.count_chunks ~= msg.count) or (duplicate and duplicate ~= msg.chunk)
        or (request.op == "dir" and msg.count > 112)
    then
        session.incoming[msg.id] = nil
        ad.pages = nil
        return nil
    end
    if duplicate then return nil end
    request.parts[msg.index], request.count_chunks = msg.chunk, msg.count
    request.deadline, request.received = clock + TIMEOUT, request.received + 1
    if request.received ~= msg.count then return nil end
    session.incoming[msg.id] = nil
    local raw = from_base64(table.concat(request.parts))
    if not raw then ad.pages = nil return nil end

    if request.op == "dir" then
        local entries, complete = decode_page(raw, request, session.realm, now)
        if not entries or (ad.pages and complete ~= ad.complete) then ad.pages = nil return nil end
        local pages, keys = ad.pages or {}, {}
        for _, entry in ipairs(pages) do keys[entry.key] = true end
        for _, entry in ipairs(entries) do
            if keys[entry.key] or not session.roster.members[entry.owner]
                or (ad.scope == "self" and entry.owner ~= peer)
            then ad.pages = nil return nil end
            keys[entry.key] = true
            pages[#pages + 1] = entry
        end
        ad.pages, ad.complete, ad.retry_at = pages, complete, clock
        if #pages == ad.count then
            ad.pages = nil
            if directory_hash(pages, complete) == ad.root then ad.entries = pages end
        end
        return nil
    end

    local expected = request.entry
    if not session.roster.members[expected.owner] or (expected.owner ~= peer and ad.scope ~= "officer")
        or (expected.owner == session.key and expected.op ~= "remove")
        or not Crafts.valid_time(expected.at, now, expected.op == "remove")
    then return nil end
    local event = decode_observation(raw, expected)
    if not event then return nil end
    local source = expected.owner == peer and "owner" or "officer"
    local accepted, reason = merge_shared(session, expected.owner, event, source)
    session.reason = reason or session.reason
    if accepted then
        session.dirty = session.dirty or (session.roster.officer and source == "owner")
        return event, source
    end
end

function Crafts.receive(session, body, channel, sender, clock, now)
    if not session.cache then return nil end
    local peer = Crafts.identity(sender, session.realm)
    local member = peer and session.roster.members[peer]
    if not member or peer == session.key or member.online == false then return nil end
    local msg = Crafts.parse_message(body, channel)
    if not msg then return nil end
    if msg.kind == "D" then
        if msg.scope == "officer" and not member.officer then return nil end
        local previous = session.peers[peer]
        if previous and previous.seen + 60 > clock then return nil end
        if previous and previous.root == msg.root and previous.count == msg.count and previous.scope == msg.scope then
            previous.seen, previous.expires = clock, clock + 660
        else
            msg.seen, msg.expires = clock, clock + 660
            session.peers[peer] = msg
        end
    elseif msg.kind == "R" then
        local raw = raw_response(session, msg)
        local packets = raw and bytes_to_send(msg.id, raw)
        if packets then add_job(session, {peer = peer, id = msg.id, packets = packets, response = true, deadline = clock + TIMEOUT}) end
    else
        return receive_chunk(session, peer, msg, clock, now)
    end
end

function Crafts.tick(session, clock, now, blocked, send, visible, profession)
    if not session.cache then return end
    for id, request in pairs(session.incoming) do
        if request.deadline <= clock or not can_whisper(session, request.peer) then
            session.incoming[id] = nil
            if request.op == "dir" then
                local ad = session.peers[request.peer]
                if ad and ad.root == request.root then ad.retry_at = clock + 2 end
            end
        end
    end
    for peer, ad in pairs(session.peers) do
        if ad.expires <= clock then session.peers[peer] = nil end
    end
    for key, offer in pairs(session.offers) do
        if offer.retry_at + 60 <= clock then session.offers[key] = nil end
    end
    for i = #session.queue, 1, -1 do
        local job = session.queue[i]
        if job.deadline <= clock or not can_whisper(session, job.peer) then table.remove(session.queue, i) end
    end
    if blocked or clock < session.next_packet then return end

    schedule_requests(session, clock, now, visible, profession)
    local job = session.queue[1]
    local advertise = clock >= session.next_ad and (session.dirty or clock >= session.refresh_at)
    local directory
    local packet, target
    if advertise then
        directory = build_directory(session, now)
        if not session.advertised or directory.root ~= session.advertised.root or clock >= session.refresh_at then
            packet = table.concat({"C1", "D", directory.scope, directory.root, #directory.entries}, "|")
        else
            session.dirty = false
        end
    end
    if not packet and job then
        packet, target = job.packets[job.index], session.roster.members[job.peer].name
    end
    if not packet then return end

    local ok, reason = send(packet, target)
    session.next_packet = clock + (ok and 0.5 or reason == "throttled" and 10 or 2)
    if not ok then return end
    if not target then
        session.advertised, session.dirty = directory, false
        session.next_ad, session.refresh_at = clock + 60, clock + 280 + session.seed % 41
    elseif job.index == #job.packets then
        table.remove(session.queue, 1)
    else
        job.index, job.deadline = job.index + 1, clock + TIMEOUT
        -- Rotate independent replies so each active receiver sees progress.
        table.remove(session.queue, 1)
        session.queue[#session.queue + 1] = job
    end
end

local function match_quality(text, query)
    text = fold(text or "")
    if text == query then return 1 end
    local start = text:find(query, 1, true)
    if start == 1 then return 2 end
    if start then return 3 end
    return 4
end

local function recipe_before(a, b)
    if not a or not b then return not a and b ~= nil end
    return bytes_less(Crafts.recipe_key(a), Crafts.recipe_key(b))
end

local function search_less(a, b)
    if a.quality ~= b.quality then return a.quality < b.quality end
    if a.observed.scanned_at ~= b.observed.scanned_at then return a.observed.scanned_at > b.observed.scanned_at end
    if a.owner ~= b.owner then return bytes_less(a.owner, b.owner) end
    if a.profession ~= b.profession then return a.profession < b.profession end
    return recipe_before(a.recipe, b.recipe)
end

local function each_owner(session, visit)
    if session.cache then
        for owner, rows in pairs(session.cache) do
            if owner ~= session.key then visit(owner, rows) end
        end
    end
    if session.own and session.own.scans then
        visit(session.key, session.own.scans[session.key] or {})
    end
end
-- Rows go to emit(row) one by one. emit returns true to keep the row; a row it does not keep is reused.
-- With no emit, rows collect in the returned list.
local function search_rows(session, query, profession, now, display_name, mode, category, emit)
    local results, fallback, known = {}, {}, false
    if not session then return results, known end
    local emitted, spare = 0, nil
    if not emit then emit = function(row) results[#results + 1] = row; return true end end
    query = fold(query or "")
    local cat_filter = category and fold(category) or nil
    if cat_filter == "" then cat_filter = nil end
    local id_type, id = query:match("^(%a+):(%d+)$")
    id = tonumber(id)
    local want_summaries = mode ~= "recipes"
    local want_recipes = mode ~= "crafters"
    -- Guild members often share the same recipes. Score each text once per query.
    local scores, mains = {}, {}
    local function score(text)
        text = text or ""
        if not scores[text] then scores[text] = match_quality(text, query) end
        return scores[text]
    end
    local function recipe_quality(recipe)
        local quality = math.min(score(recipe.recipe_name), score(recipe.item_name), score(recipe.category))
        if id and ((id_type == "item" and recipe.item_id == id) or (id_type == "recipe" and recipe.recipe_id == id)) then
            quality = 1
        end
        return quality
    end
    local function category_ok(recipe)
        return not cat_filter or (recipe.category and fold(recipe.category) == cat_filter)
    end
    local function collect_rows(owner, rows)
        for code, row in pairs(rows) do
            local rank = row.rank
            local book = row.book
            if rank and not Crafts.valid_time(rank.scanned_at, now) then rank = nil end
            if book and not Crafts.valid_time(book.scanned_at, now) then book = nil end
            if rank or book then
                known = true
                if not profession or code == profession then
                    local observation = rank or book
                    local name = Crafts.character_name(observation.character)
                    local main = mains[name]
                    if main == nil then
                        main = display_name and display_name(name) or false
                        mains[name] = main
                    end
                    main = main or nil
                    local function append(quality, recipe, observed)
                        local row = spare or {}
                        row.character, row.main, row.profession, row.rank, row.book = name, main, code, rank, book
                        row.recipe, row.observed, row.quality, row.owner = recipe, observed, quality, owner
                        emitted = emitted + 1
                        spare = not emit(row) and row or nil
                    end
                    local title_match = math.min(score(code), score(Crafts.labels[code]), score(name), score(main))
                    local newest = (not rank or book and book.scanned_at > rank.scanned_at) and book or rank
                    if want_summaries then
                        local summary_match = title_match
                        if mode == "crafters" and query ~= "" and summary_match == 4 and book and book.recipes then
                            for _, recipe in ipairs(book.recipes) do
                                local quality = recipe_quality(recipe)
                                if quality < summary_match then summary_match = quality end
                            end
                        end
                        if query == "" or summary_match < 4 then
                            append(query == "" and 1 or summary_match, nil, newest)
                        end
                    elseif not cat_filter and (not book or not book.recipes or #book.recipes == 0)
                        and (query == "" or title_match < 4)
                    then
                        fallback[#fallback + 1] = {character = name, main = main, profession = code, rank = rank,
                            book = book, recipe = nil, observed = newest, quality = query == "" and 1 or title_match,
                            owner = owner}
                    end
                    local show_recipes = want_recipes and book and book.recipes ~= nil
                    if show_recipes and query == "" then
                        show_recipes = mode == "recipes" or (mode == "browse" and profession ~= nil)
                    end
                    if show_recipes then
                        for _, recipe in ipairs(book.recipes) do
                            if category_ok(recipe) then
                                local quality = 1
                                if query ~= "" then
                                    quality = recipe_quality(recipe)
                                    if mode ~= nil then quality = math.min(title_match, quality) end
                                end
                                if quality < 4 then append(quality, recipe, book) end
                            end
                        end
                    end
                end
            end
        end
    end
    each_owner(session, collect_rows)
    if mode == "recipes" and emitted == 0 then
        for _, row in ipairs(fallback) do emit(row) end
    end
    return results, known
end

function Crafts.search(session, query, profession, now, display_name, mode, category)
    local results, known = search_rows(session, query, profession, now, display_name, mode, category)
    table.sort(results, search_less)
    return results, known
end

function Crafts.order_recipes(session, now)
    local recipes = {}
    local rows = Crafts.search(session, "", nil, now, nil, "recipes")
    for _, row in ipairs(rows) do
        if row.recipe then recipes[row.profession .. ":" .. Crafts.recipe_key(row.recipe)] = row.recipe end
    end
    return recipes
end

function Crafts.categories(session, profession, now)
    local by_key = {}
    if not session then return {} end
    local category_keys = {}
    local function add_rows(_, rows)
        for code, row in pairs(rows or {}) do
            if Crafts.labels[code] and (not profession or code == profession) then
                local book = row.book
                if book and book.recipes and Crafts.valid_time(book.scanned_at, now) then
                    for _, recipe in ipairs(book.recipes) do
                        if recipe.category and recipe.category ~= "" then
                            local key = category_keys[recipe.category] or fold(recipe.category)
                            category_keys[recipe.category] = key
                            local entry = by_key[key]
                            if not entry then
                                entry = {name = recipe.category, count = 0}
                                by_key[key] = entry
                            end
                            entry.count = entry.count + 1
                        end
                    end
                end
            end
        end
    end
    each_owner(session, add_rows)
    local list = {}
    for _, entry in pairs(by_key) do list[#list + 1] = entry end
    table.sort(list, function(a, b)
        local la, lb = fold(a.name), fold(b.name)
        if la ~= lb then return la < lb end
        return a.name < b.name
    end)
    return list
end

function Crafts.is_online(session, owner)
    if not session or not owner then return false end
    if owner == session.key then return true end
    local member = session.roster and session.roster.members and session.roster.members[owner]
    return type(member) == "table" and member.online == true
end

local function recipe_group_key(profession, recipe)
    if recipe.item_id then return profession .. ":item:" .. tostring(recipe.item_id) end
    if recipe.recipe_id then return profession .. ":recipe:" .. tostring(recipe.recipe_id) end
    return profession .. ":name:" .. fold(recipe.recipe_name or "")
end

function Crafts.overview(session, now, skip_recipes)
    local counts = {}
    local seen_recipes = {}
    local seen_crafters = {}
    local online_crafters = {}
    local total_recipes = 0
    for _, code in ipairs(Crafts.codes) do
        counts[code] = {crafters = 0, online = 0, recipes = 0, unique_recipes = 0}
        seen_recipes[code] = {}
    end
    if session then
        local function add_rows(owner, rows)
            local is_on = Crafts.is_online(session, owner)
            for code, row in pairs(rows or {}) do
                if Crafts.labels[code] then
                    local rank = row.rank
                    local book = row.book
                    if rank and not Crafts.valid_time(rank.scanned_at, now) then rank = nil end
                    if book and not Crafts.valid_time(book.scanned_at, now) then book = nil end
                    if rank or book then
                        local entry = counts[code]
                        entry.crafters = entry.crafters + 1
                        if is_on then entry.online = entry.online + 1 end
                        seen_crafters[owner] = true
                        if is_on then online_crafters[owner] = true end
                        if not skip_recipes and book and book.recipes then
                            entry.recipes = entry.recipes + #book.recipes
                            local bucket = seen_recipes[code]
                            for _, r in ipairs(book.recipes) do
                                local key = recipe_group_key(code, r)
                                if not bucket[key] then
                                    bucket[key] = true
                                    entry.unique_recipes = entry.unique_recipes + 1
                                    total_recipes = total_recipes + 1
                                end
                            end
                        end
                    end
                end
            end
        end
        each_owner(session, add_rows)
    end
    local total_crafters, total_online, active_profs = 0, 0, 0
    for _ in pairs(seen_crafters) do total_crafters = total_crafters + 1 end
    for _ in pairs(online_crafters) do total_online = total_online + 1 end
    for _, code in ipairs(Crafts.codes) do
        if counts[code].crafters > 0 then active_profs = active_profs + 1 end
    end
    return {
        counts = counts,
        total_recipes = total_recipes,
        total_crafters = total_crafters,
        online_crafters = total_online,
        active_professions = active_profs,
    }
end

local function compare_crafter_entries(a, b)
    if a.online ~= b.online then return a.online end
    if a.skill ~= b.skill then return a.skill > b.skill end
    if a.observed.scanned_at ~= b.observed.scanned_at then return a.observed.scanned_at > b.observed.scanned_at end
    return fold(a.character) < fold(b.character)
end

-- search_less for rows of one group, which share a profession.
local function beats(row, quality, observed, owner, recipe)
    if row.quality ~= quality then return row.quality < quality end
    local scanned_at = row.observed.scanned_at
    if scanned_at ~= observed.scanned_at then return scanned_at > observed.scanned_at end
    if row.owner ~= owner then return bytes_less(row.owner, owner) end
    return recipe_before(row.recipe, recipe)
end

function Crafts.grouped_recipes(session, query, profession, now, display_name, opts)
    opts = opts or {}
    local has_query = fold(query or "") ~= ""
    local by_key, groups, crafters = {}, {}, {}
    local last_owner, last_online
    -- A group keeps the fields of its best row (quality, recipe, observed, owner) and of its best row
    -- with a category (cat_*). No row is kept, so search_rows reuses one row for every result.
    local function add(row)
        local owner = row.owner
        if owner ~= last_owner then last_owner, last_online = owner, Crafts.is_online(session, owner) end
        local online = last_online
        if opts.online_only and not online then return end
        local recipe = row.recipe
        local key, kind
        if recipe then
            key = recipe_group_key(row.profession, recipe)
            kind = "recipe"
        else
            key = "profession:" .. row.profession
            kind = "profession"
        end
        local group = by_key[key]
        if not group then
            group = {
                kind = kind,
                key = key,
                profession = row.profession,
                crafters = {},
                online_count = 0,
                best_skill = 0,
                quality = row.quality,
                recipe = recipe,
                observed = row.observed,
                owner = owner,
            }
            by_key[key] = group
            groups[#groups + 1] = group
        elseif beats(row, group.quality, group.observed, group.owner, group.recipe) then
            group.quality, group.recipe, group.observed, group.owner = row.quality, recipe, row.observed, owner
        end
        if recipe and recipe.category and (not group.cat_owner
            or beats(row, group.cat_quality, group.cat_observed, group.cat_owner, group.cat_recipe))
        then
            group.cat_quality, group.cat_recipe, group.cat_observed, group.cat_owner =
                row.quality, recipe, row.observed, owner
        end
        -- search_rows visits each owner once, with all of that owner's recipes together.
        if group.last_owner ~= owner then
            group.last_owner = owner
            local skill = row.rank and row.rank.skill or 0
            if skill > group.best_skill then group.best_skill = skill end
            if online then group.online_count = group.online_count + 1 end
            -- All recipes in a book have the same crafter for this search.
            local crafter = crafters[row.observed]
            if not crafter then
                crafter = {
                    owner = owner, character = row.character, main = row.main,
                    profession = row.profession, rank = row.rank, book = row.book,
                    observed = row.observed, online = online, skill = skill,
                }
                crafters[row.observed] = crafter
            end
            group.crafters[#group.crafters + 1] = crafter
        end
    end
    local _, known = search_rows(session, query, profession, now, display_name, "recipes", opts.category, add)
    for _, group in ipairs(groups) do
        -- The best copy supplies the title. Prefer the best copy with a category for details.
        local recipe = group.recipe
        group.title = recipe and recipe.recipe_name or Crafts.labels[group.profession]
        if group.cat_owner then group.recipe = group.cat_recipe end
        group.observed, group.owner, group.last_owner = nil, nil, nil
        group.cat_quality, group.cat_recipe, group.cat_observed, group.cat_owner = nil, nil, nil, nil
        group.sort_title = fold(group.title)
        if #group.crafters > 1 then table.sort(group.crafters, compare_crafter_entries) end
    end
    local sort_mode = opts.sort or "name"
    table.sort(groups, function(a, b)
        if has_query and a.quality ~= b.quality then return a.quality < b.quality end
        if sort_mode == "crafters" then
            if a.online_count ~= b.online_count then return a.online_count > b.online_count end
            if #a.crafters ~= #b.crafters then return #a.crafters > #b.crafters end
        elseif sort_mode == "skill" then
            if a.best_skill ~= b.best_skill then return a.best_skill > b.best_skill end
            if a.online_count ~= b.online_count then return a.online_count > b.online_count end
        end
        local ta, tb = a.sort_title, b.sort_title
        if ta ~= tb then return ta < tb end
        return a.key < b.key
    end)
    for _, group in ipairs(groups) do group.sort_title = nil end
    return groups, known
end

function Crafts.crafter_list(session, query, profession, now, display_name, opts)
    opts = opts or {}
    local raw, known = Crafts.search(session, query, profession, now, display_name, "crafters")
    local has_query = fold(query or "") ~= ""
    local by_owner, list, titles = {}, {}, {}
    for _, row in ipairs(raw) do
        local online = Crafts.is_online(session, row.owner)
        if not opts.online_only or online then
            local recipes = {}
            if row.book and row.book.recipes then
                for _, recipe in ipairs(row.book.recipes) do
                    recipes[#recipes + 1] = recipe
                    titles[recipe] = fold(recipe.recipe_name)
                end
                table.sort(recipes, function(a, b)
                    local na, nb = titles[a], titles[b]
                    if na ~= nb then return na < nb end
                    return bytes_less(Crafts.recipe_key(a), Crafts.recipe_key(b))
                end)
            end
            local skill = row.rank and row.rank.skill or 0
            local prof_entry = {
                profession = row.profession,
                label = Crafts.labels[row.profession],
                rank = row.rank,
                book = row.book,
                observed = row.observed,
                skill = skill,
                recipes = recipes,
                recipe_count = #recipes,
                quality = row.quality,
            }
            local person = by_owner[row.owner]
            if not person then
                person = {
                    kind = "crafter",
                    key = row.owner,
                    owner = row.owner,
                    character = row.character,
                    main = row.main,
                    online = online,
                    professions = {},
                    best_skill = 0,
                    total_recipes = 0,
                    quality = row.quality,
                }
                by_owner[row.owner] = person
                list[#list + 1] = person
            end
            person.professions[#person.professions + 1] = prof_entry
            if skill > person.best_skill then person.best_skill = skill end
            person.total_recipes = person.total_recipes + #recipes
            if row.quality < person.quality then person.quality = row.quality end
        end
    end
    for _, person in ipairs(list) do
        table.sort(person.professions, function(a, b)
            if has_query and a.quality ~= b.quality then return a.quality < b.quality end
            local ha, hb = a.recipe_count > 0, b.recipe_count > 0
            if ha ~= hb then return ha end
            if a.skill ~= b.skill then return a.skill > b.skill end
            return a.label < b.label
        end)
        person.prof_count = #person.professions
    end
    local sort_mode = opts.sort or "name"
    table.sort(list, function(a, b)
        if has_query and a.quality ~= b.quality then return a.quality < b.quality end
        if a.online ~= b.online then return a.online end
        if sort_mode == "skill" then
            if a.best_skill ~= b.best_skill then return a.best_skill > b.best_skill end
            if a.total_recipes ~= b.total_recipes then return a.total_recipes > b.total_recipes end
        elseif sort_mode == "crafters" then
            if a.total_recipes ~= b.total_recipes then return a.total_recipes > b.total_recipes end
            if a.best_skill ~= b.best_skill then return a.best_skill > b.best_skill end
        end
        return fold(a.character) < fold(b.character)
    end)
    return list, known
end

if type(ns) == "table" then ns.Crafts = Crafts end
return Crafts
