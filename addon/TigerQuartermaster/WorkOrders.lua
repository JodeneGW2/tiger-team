local _, ns = ...
local WorkOrders = {NOTE_BYTES = 200}
local MAX_QUEUE, MAX_RECEIPTS = 32, 128
local materials = {have = true, partial = true, none = true}
local states = {open = true, claimed = true, ready = true, completed = true, cancelled = true, expired = true}
local ops = {claim = true, ready = true, complete = true, cancel = true, release = true}

local function plain(s, max)
    if type(s) ~= "string" or #s > max then return false end
    local i = 1
    while i <= #s do
        local a = s:byte(i)
        local n, value
        if a < 128 then n, value = 1, a
        elseif a >= 194 and a <= 223 then n, value = 2, a - 192
        elseif a >= 224 and a <= 239 then n, value = 3, a - 224
        elseif a >= 240 and a <= 244 then n, value = 4, a - 240
        else return false end
        if i + n - 1 > #s then return false end
        for j = 1, n - 1 do
            local b = s:byte(i + j)
            if b < 128 or b > 191 then return false end
            value = value * 64 + b - 128
        end
        if (n == 3 and value < 2048) or (n == 4 and value < 65536) or
            value > 1114111 or (value >= 55296 and value <= 57343) or
            value < 32 or (value >= 127 and value <= 159) then return false end
        i = i + n
    end
    return true
end

local function integer(s, max)
    if type(s) ~= "string" or not s:match("^%d+$") or #s > 10 then return nil end
    local n = tonumber(s)
    if n > max then return nil end
    return n
end
local function member(s, optional)
    return (optional and s == "") or (type(s) == "string" and #s >= 17 and #s <= 20 and s:match("^%d+$") ~= nil)
end
local function order_id(s)
    return type(s) == "string" and #s == 35 and s:match("^wo_[0-9a-f]+$") ~= nil
end
local function token(s)
    return type(s) == "string" and #s >= 8 and #s <= 120 and s:match("^[A-Za-z0-9:_%-]+$") ~= nil
end
local function install_id(s)
    return type(s) == "string" and #s >= 16 and #s <= 128 and s:match("^[A-Za-z0-9_%-]+$") ~= nil
end
local function binding_id(s)
    return type(s) == "string" and #s == 32 and not s:find("[^0-9a-f]")
end
local GUILD = "Tiger Team"
WorkOrders.GUILD = GUILD
local IDENTITY_REFRESH = 86400
local function identity_text(s, allow_space)
    if not plain(s, 48) or s == "" or s:find("[~:\"\\]") then return false end
    if allow_space then
        return not (s:find("-", 1, true) or s:match("^ ") or s:match(" $") or s:find("  ", 1, true))
    end
    return not s:find("%s")
end
-- An item id or a recipe id: a decimal number from 1 to 2147483647 with no leading zero,
-- or an empty column when the order has none.
local function optional_id(s)
    if s == "" then return nil, true end
    if type(s) ~= "string" or #s > 10 or not s:match("^[1-9]%d*$") then return nil, false end
    local n = tonumber(s)
    if n > 2147483647 then return nil, false end
    return n, true
end
local KNOWN_OPS = {create = true, claim = true, ready = true, complete = true, cancel = true, release = true}
-- What a command is, as a receipt names it: its op and the order or the request key
-- that it acts on. The installer writes the same two texts (Command.KnownOp and
-- Command.Subject in tools/qm-uploader). A text that is not valid is empty.
local function command_op(command)
    return KNOWN_OPS[command.op] and command.op or ""
end
-- The same sum as Command.contentHash in tools/qm-uploader: djb2 modulo 2^32 of the
-- recipe, quantity, materials, target and note joined by newlines, as 8 hex digits.
local function content_hash(command)
    local quantity = type(command.quantity) == "number" and string.format("%d", command.quantity) or ""
    local s = table.concat({tostring(command.recipe or ""), quantity, tostring(command.materials or ""), tostring(command.target_member_id or ""), tostring(command.note or "")}, "\n")
    local h = 5381
    for i = 1, #s do h = (h * 33 + s:byte(i)) % 4294967296 end
    return string.format("%08x", h)
end
local function command_subject(command)
    if command.op == "create" then
        if not token(command.request_key) then return "" end
        local subject = command.request_key .. ":" .. content_hash(command)
        return token(subject) and subject or ""
    end
    return order_id(command.order_id) and command.order_id or ""
end
local function hextext(s, max)
    if #s % 2 ~= 0 or s:find("[^0-9a-f]") then return nil end
    local decoded = s:gsub("..", function(pair) return string.char(tonumber(pair, 16)) end)
    if not plain(decoded, max) then return nil end
    return decoded
end
local function fields(line)
    local out = {}
    for field in (line .. "\t"):gmatch("(.-)\t") do out[#out + 1] = field end
    return out
end
function WorkOrders.ensure(db)
    if type(db.orders) ~= "table" then db.orders = {} end
    local o = db.orders
    if type(o.queue) ~= "table" then o.queue = {} end
    if type(o.receipts) ~= "table" then o.receipts = {} end
    return o
end

-- A finished request (cancelled, expired or completed) that the member removed. It is hidden on this PC only.
-- The server sends at most 25 requests, so the newest 100 hidden ids are enough.
local MAX_HIDDEN = 100
function WorkOrders.hide(db, order_id)
    if type(order_id) ~= "string" or order_id == "" then return false end
    local o = WorkOrders.ensure(db)
    if type(o.hidden) ~= "table" then o.hidden = {} end
    for _, id in ipairs(o.hidden) do if id == order_id then return true end end
    o.hidden[#o.hidden + 1] = order_id
    while #o.hidden > MAX_HIDDEN do table.remove(o.hidden, 1) end
    return true
end
-- The epoch of a binding orders the bindings of one member. The installer gives
-- it, and it is always above every epoch that it gave before. Three numbers
-- live in the orders table:
--   binding_epoch    the epoch of the held binding, as the installer gave it
--   binding_estimate the game time of a pasted pairing, until the installer
--                    shows the true epoch of that binding. A paste carries none.
--   withdrawn_epoch  the highest withdrawal that was applied. An epoch up to it
--                    can never pair this account again.
-- An inbox pairing replaces or starts a binding only with an epoch above all
-- three, so an older copy of the inbox cannot bring an earlier binding back, and
-- the next binding of the installer is never blocked.
local MAX_EPOCH = 9007199254740991
local function epoch_value(value)
    if type(value) ~= "number" or value % 1 ~= 0 or value < 1 or value > MAX_EPOCH then return nil end
    return value
end
local function held_epoch(o)
    return math.max(tonumber(o.binding_epoch) or 0, tonumber(o.binding_estimate) or 0, tonumber(o.withdrawn_epoch) or 0)
end
-- The installer shows the true epoch of the held binding: it replaces the
-- estimate of a paste.
local function learn_epoch(o, epoch)
    if epoch and not o.binding_epoch then o.binding_epoch, o.binding_estimate = epoch, nil end
end

-- opts.inbox marks text that came from the inbox: a results document only,
-- or, with opts.pairing, the pairing line and its opts.epoch. A results document
-- from the inbox can carry the epoch of its binding in opts.epoch.
function WorkOrders.apply_import(db, text, opts)
    opts = type(opts) == "table" and opts or {}
    if type(db) ~= "table" or type(text) ~= "string" or #text > 16384 or text:sub(-1) ~= "\n" or text:find("[^\t\n\032-\126]") then return nil, "invalid_payload" end
    if text:sub(1, 6) == "QMWO1~" then
        if text:find("\t", 1, true) then return nil, "invalid_payload" end
        text = text:gsub("~", "\t")
    end
    local lines = {}
    for line in text:gmatch("(.-)\n") do lines[#lines + 1] = line end
    local h = fields(lines[1] or "")
    if h[1] ~= "QMWO1" or h[3] ~= db.install_id or not install_id(db.install_id) or not binding_id(h[4]) then return nil, "invalid_header" end
    if h[2] == "B" then
        if #h ~= 4 or #lines ~= 1 or (opts.inbox and not opts.pairing) then return nil, "invalid_pairing" end
        local o = WorkOrders.ensure(db)
        local epoch = epoch_value(opts.epoch)
        if o.binding_id == h[4] then
            -- The same binding again. An epoch that was missing is learned.
            if opts.inbox then learn_epoch(o, epoch) end
            o.v, o.opt_in = 1, true
            return true
        end
        if opts.inbox and (o.binding_id or held_epoch(o) > 0) then
            -- Older, equal, or unordered pairings never replace a binding, and never
            -- start one after a withdrawal. This check runs before anything of the
            -- account changes.
            if not epoch or epoch <= held_epoch(o) then return nil, "stale_pairing" end
        end
        -- A queue that no epoch ever owned is old as well: it is settled, not sent.
        if o.binding_id or #o.queue > 0 then
            o.receipts = {}
            for _, command in ipairs(o.queue) do
                if type(command) == "table" and type(command.id) == "string" then
                    o.receipts[#o.receipts + 1] = {command_id = command.id, outcome = "unconfirmed", reason = "binding_changed", op = command.op}
                end
            end
            -- Requests saved while another binding was held are not sent under
            -- the new one.
            if o.binding_id then o.pending = nil end
            o.queue, o.snapshot, o.next_id = {}, nil, 0
        end
        o.v, o.opt_in, o.binding_id = 1, true, h[4]
        if opts.inbox then
            o.binding_epoch, o.binding_estimate = epoch, nil
        else
            o.binding_epoch, o.binding_estimate = nil, epoch_value(opts.now)
        end
        return true
    end
    local current = type(db.orders) == "table" and db.orders or nil
    local at = integer(h[5], 4294967295)
    -- The seventh field is the revision of the snapshot. A document of an older
    -- installer has six fields and no revision. A revision of 0 is no revision.
    local revision = h[7] and integer(h[7], 4294967295)
    if h[2] ~= "S" or (#h ~= 6 and #h ~= 7) or not current or current.binding_id ~= h[4] or not current.opt_in or not at or (h[6] ~= "0" and h[6] ~= "1") or (h[7] and not revision) or lines[#lines] ~= "END" then return nil, "invalid_header" end
    if revision == 0 then revision = nil end
    local snapshot = {refreshed_at = at, revision = revision, partial = h[6] == "1", available = {}, mine = {}, requested = {}}
    local receipts, seen, order_seen = {}, {}, {available = {}, mine = {}, requested = {}}
    for i = 2, #lines - 1 do
        local f = fields(lines[i])
        if f[1] == "R" then
            -- Two more columns name the command that the receipt settled: its op and its order or
            -- request key. A document of an older installer has five columns and names nothing.
            if (#f ~= 5 and #f ~= 7) or not token(f[2]) or seen[f[2]] or (f[3] ~= "applied" and f[3] ~= "refused" and f[3] ~= "unconfirmed") or (f[4] ~= "" and (not f[4]:match("^[a-z][a-z0-9_]*$") or #f[4] > 100)) or (f[5] ~= "" and not order_id(f[5])) or #receipts >= MAX_RECEIPTS then return nil, "invalid_receipt" end
            if #f == 7 and ((f[6] ~= "" and not KNOWN_OPS[f[6]]) or (f[7] ~= "" and not token(f[7]))) then return nil, "invalid_receipt" end
            seen[f[2]] = true
            receipts[#receipts + 1] = {command_id = f[2], outcome = f[3], reason = f[4], order_id = f[5], named = #f == 7 and {op = f[6], subject = f[7]} or nil}
        elseif f[1] == "O" then
            local scope = snapshot[f[2]]
            local key, recipe, item, note = hextext(f[6] or "", 256), hextext(f[7] or "", 200), hextext(f[8] or "", 200), hextext(f[14] or "", WorkOrders.NOTE_BYTES)
            local quantity, expires = integer(f[9], 20), integer(f[15], 4294967295)
            -- Three more columns hold the names of the requester, the target and the
            -- crafter. A document of an older installer has none.
            local requester_name, target_name, crafter_name = hextext(f[16] or "", 64), hextext(f[17] or "", 64), hextext(f[18] or "", 64)
            -- Two more columns hold the item id and the recipe id as numbers, or nothing when the
            -- order has none. The addon looks the icon and the materials up with them.
            local item_id, item_ok = optional_id(f[19] or "")
            local recipe_id, recipe_ok = optional_id(f[20] or "")
            if (#f ~= 15 and #f ~= 18 and #f ~= 20) or not item_ok or not recipe_ok or not requester_name or not target_name or not crafter_name or not scope or type(scope) ~= "table" or not order_id(f[3]) or order_seen[f[2]][f[3]] or not states[f[4]] or #f[5] > 64 or not f[5]:match("^[a-z_]+$") or not key or key == "" or not recipe or recipe == "" or not item or not note or not quantity or quantity < 1 or not materials[f[10]] or not member(f[11], false) or not member(f[12], true) or not member(f[13], true) or not expires or #scope >= 50 then return nil, "invalid_order" end
            order_seen[f[2]][f[3]] = true
            scope[#scope + 1] = {order_id = f[3], state = f[4], profession = f[5], recipe_key = key, recipe_name = recipe, item_name = item, quantity = quantity, materials = f[10], requester_id = f[11], target_member_id = f[12], crafter_id = f[13], note = note, expires_at = expires,
                requester_name = requester_name, target_name = target_name, crafter_name = crafter_name,
                item_id = item_id, recipe_id = recipe_id}
        else return nil, "invalid_record" end
    end
    local o = WorkOrders.ensure(db)
    for _, receipt in ipairs(receipts) do
        -- The command leaves the queue with its result, but only a result that names the command.
        -- A result for the same id with another op or subject belongs to another command, and a
        -- result that names nothing cannot be proved to belong to this one. Both settle the queued
        -- command as unconfirmed, never as the result of another command. The result keeps what the
        -- board needs to name it: the kind of the command and, for a create, the recipe that the
        -- member asked for. The note stays out.
        local named = receipt.named
        receipt.named = nil
        receipt.op = named and named.op ~= "" and named.op or nil
        for i = #o.queue, 1, -1 do
            local command = o.queue[i]
            if type(command) == "table" and command.id == receipt.command_id then
                if not named or named.op ~= command_op(command) or named.subject ~= command_subject(command) then
                    receipt.outcome, receipt.reason, receipt.order_id = "unconfirmed", "command_changed", ""
                    -- This result was decided here. A later copy of the same receipt
                    -- arrives after the command left the queue and must not replace it.
                    receipt.held = true
                end
                receipt.op, receipt.recipe = command.op, command.recipe
                table.remove(o.queue, i)
            end
        end
        local found = false
        for i, old in ipairs(o.receipts) do
            if old.command_id == receipt.command_id then
                if not old.held or receipt.held then
                    receipt.op, receipt.recipe = receipt.op or old.op, receipt.recipe or old.recipe
                    o.receipts[i] = receipt
                end
                found = true
                break
            end
        end
        if not found then o.receipts[#o.receipts + 1] = receipt end
        while #o.receipts > MAX_RECEIPTS do table.remove(o.receipts, 1) end
    end
    -- A newer revision wins, whatever the clock of the PC says. A snapshot with a
    -- revision replaces one without (the upgrade of an old save). Two snapshots
    -- without a revision are ordered by their time, as before. The time stays for
    -- the display of the age.
    if at > 0 then
        local held = o.snapshot
        local newer = not held
            or (revision and (not held.revision or revision > held.revision))
            or (not revision and not held.revision and at > (tonumber(held.refreshed_at) or 0))
        if newer then o.snapshot = snapshot end
    end
    if opts.inbox then learn_epoch(o, epoch_value(opts.epoch)) end
    return true
end

-- The installer ended every binding up to epoch: the key was refused or
-- forgotten, the member key changed, or the account was bound again. The orders
-- that the account holds for such a binding are private and are dropped: the
-- orders of the three lists with their notes, the receipts and the queued
-- actions. The rest of the saved file stays. A binding above the epoch, a
-- withdrawal that was applied before, and anything that is not a whole epoch
-- change nothing, so an old copy of the inbox cannot drop a newer binding.
-- A held binding with no known epoch cannot be ordered, so it is dropped as well.
-- It reports whether it dropped anything.
function WorkOrders.withdraw(db, epoch)
    epoch = epoch_value(epoch)
    if type(db) ~= "table" or not epoch then return false end
    local o = WorkOrders.ensure(db)
    if epoch <= (tonumber(o.withdrawn_epoch) or 0) then return false end
    o.withdrawn_epoch = epoch
    local known = tonumber(o.binding_epoch)
    if known and known > epoch then return false end
    o.v, o.opt_in, o.binding_id, o.binding_epoch, o.binding_estimate = nil, nil, nil, nil, nil
    -- A saved request belongs to no binding, so it stays for the next pairing.
    o.queue, o.receipts, o.snapshot, o.next_id = {}, {}, nil, nil
    return true
end

-- Records the guild character that the roster showed for this account. The
-- installer reads it from the saved file and asks the server whether the member
-- owns it. Only a character of the Tiger Team roster is recorded, and an
-- unchanged record is written again after a day.
function WorkOrders.note_identity(db, full, guild, now)
    if type(db) ~= "table" or guild ~= GUILD or type(full) ~= "string" or type(now) ~= "number" or now < 1 then return false end
    local name, realm = full:match("^([^-]+)%-(.+)$")
    if not identity_text(name, true) or not identity_text(realm, false) then return false end
    now = math.floor(now)
    local id = db.identity
    if type(id) == "table" and id.v == 1 and id.name == name and id.realm == realm and id.guild == guild
        and type(id.at) == "number" and id.at <= now and now - id.at < IDENTITY_REFRESH then return false end
    db.identity = {v = 1, name = name, realm = realm, guild = guild, at = now}
    return true
end

-- Applies a pairing line that the installer put in the inbox. It needs the
-- character record of this account and a pairing line, and nothing else.
function WorkOrders.pair(db, text, epoch)
    local id = type(db) == "table" and db.identity or nil
    if type(id) ~= "table" or id.v ~= 1 or id.guild ~= GUILD or not identity_text(id.name, true) then return nil, "no_identity" end
    if type(text) ~= "string" or (text:sub(1, 8) ~= "QMWO1~B~" and text:sub(1, 8) ~= "QMWO1\tB\t") then return nil, "invalid_pairing" end
    return WorkOrders.apply_import(db, text, {inbox = true, pairing = true, epoch = epoch})
end

local nonce_counter = 0
-- A short text from the time, two random numbers and a counter of the session.
function WorkOrders.nonce()
    nonce_counter = (nonce_counter + 1) % 65536
    local clock = type(time) == "function" and time() or 0
    return string.format("%x%06x%06x%x", math.floor(clock) % 4294967296, math.random(0, 16777215), math.random(0, 16777215), nonce_counter)
end

-- The subject that a receipt must name to settle this queued command.
WorkOrders.subject = command_subject

local function valid_create(spec)
    return plain(spec.recipe, 200) and spec.recipe:find("%S") ~= nil and type(spec.quantity) == "number" and spec.quantity % 1 == 0
        and spec.quantity >= 1 and spec.quantity <= 20 and materials[spec.materials] == true
        and member(spec.target_member_id or "", true) and plain(spec.note or "", WorkOrders.NOTE_BYTES)
end

local function paired(db, o)
    return o.v == 1 and o.opt_in and binding_id(o.binding_id) and install_id(db.install_id)
end

function WorkOrders.queue(db, spec)
    if type(db) ~= "table" or type(spec) ~= "table" then return nil, "invalid_command" end
    local o = WorkOrders.ensure(db)
    if not paired(db, o) then return nil, "not_paired" end
    if #o.queue >= MAX_QUEUE then return nil, "queue_full" end
    local command = {op = spec.op}
    if spec.op == "create" then
        if not valid_create(spec) then return nil, "invalid_command" end
        command.recipe, command.quantity, command.materials = spec.recipe, spec.quantity, spec.materials
        command.target_member_id, command.note = spec.target_member_id, spec.note
    elseif ops[spec.op] and order_id(spec.order_id) then
        for _, pending in ipairs(o.queue) do if type(pending) == "table" and pending.order_id == spec.order_id then return nil, "order_pending" end end
        command.order_id = spec.order_id
    else return nil, "invalid_command" end
    local seq = o.next_id or 0
    if type(seq) ~= "number" or seq < 0 or seq % 1 ~= 0 or seq >= 999999999 then return nil, "sequence_exhausted" end
    seq = seq + 1
    o.next_id = seq
    -- The counter is part of the save, and a save can be restored from an older
    -- copy. The nonce makes the id of a new command differ from the id of every
    -- command of the timeline that was lost, so a settled command of that
    -- timeline is never taken for this one. The id is stored with the command,
    -- so every retry sends the same id.
    command.id = "cmd-" .. o.binding_id .. "-" .. string.format("%.0f", seq) .. "-" .. WorkOrders.nonce()
    if spec.op == "create" then command.request_key = "rq-" .. command.id end
    o.queue[#o.queue + 1] = command
    return command
end

-- A request that a member makes before the Tiger app has linked the account
-- waits here. It is only the wish of the member: it holds no binding, no
-- command id and no epoch. When a pairing applies, flush_pending turns each
-- entry into a normal queued command of the new binding, and the entry leaves
-- the list in the same step, so it is never queued twice. An entry is checked
-- like a create command when it is added and again when it is queued.
local MAX_PENDING, PENDING_TTL = 3, 7 * 86400
WorkOrders.MAX_PENDING, WorkOrders.PENDING_TTL = MAX_PENDING, PENDING_TTL

local function prune_pending(o, now)
    local list = type(o.pending) == "table" and o.pending or {}
    local kept = {}
    for _, entry in ipairs(list) do
        if type(entry) == "table" and entry.op == "create" and type(entry.at) == "number" and entry.at % 1 == 0 and entry.at >= 1 and valid_create(entry) then
            -- Only the known fields are kept, so an old or edited save cannot add others.
            local at = math.min(entry.at, now)
            if now - at < PENDING_TTL and #kept < MAX_PENDING then
                kept[#kept + 1] = {op = "create", recipe = entry.recipe, quantity = entry.quantity, materials = entry.materials,
                    target_member_id = entry.target_member_id, note = entry.note, at = at}
            end
        end
    end
    if next(kept) == nil and o.pending == nil then return kept end
    o.pending = kept
    return kept
end

-- Returns the number of saved requests that still wait, after old and damaged
-- entries are removed.
function WorkOrders.pending_count(db, now)
    if type(db) ~= "table" or type(now) ~= "number" or now < 1 then return 0 end
    return #prune_pending(WorkOrders.ensure(db), math.floor(now))
end

-- Saves one create request for later. It refuses an account that is linked
-- (the caller queues it then), a request that is not valid, and a full list.
function WorkOrders.pend(db, spec, now)
    if type(db) ~= "table" or type(spec) ~= "table" or type(now) ~= "number" or now < 1 then return nil, "invalid_command" end
    local o = WorkOrders.ensure(db)
    if paired(db, o) then return nil, "paired" end
    if spec.op ~= "create" or not valid_create(spec) then return nil, "invalid_command" end
    now = math.floor(now)
    local list = prune_pending(o, now)
    if #list >= MAX_PENDING then return nil, "pending_full" end
    local entry = {op = "create", recipe = spec.recipe, quantity = spec.quantity, materials = spec.materials,
        target_member_id = spec.target_member_id or "", note = spec.note or "", at = now}
    list[#list + 1] = entry
    o.pending = list
    return entry
end

-- Send valid requests in order. Keep the rest for the next attempt if the queue stops.
function WorkOrders.flush_pending(db, now)
    -- Without a real clock the list is not checked, so nothing is queued.
    if type(db) ~= "table" or type(now) ~= "number" or now < 1 then return 0 end
    local o = WorkOrders.ensure(db)
    if not paired(db, o) then return 0 end
    local list = prune_pending(o, math.floor(now))
    local queued = 0
    while #list > 0 do
        local entry = list[1]
        if not WorkOrders.queue(db, entry) then break end
        table.remove(list, 1)
        queued = queued + 1
    end
    if #list == 0 then o.pending = nil end
    return queued
end

-- Guild gossip of the open board. These messages are hints between members in
-- game: the server stays the one authority, and the next inbox of the account
-- always wins over a gossiped board of the same or a lower revision. Nothing
-- here queues a command or writes into the saved results of the account. Every
-- piece of state lives in a table of the session (see gossip_new).
WorkOrders.PREFIX = "TigerQMWO"
local WIRE = "W1"
local LIMITS = {announce_gap = 60, transfer_gap = 30, request_wait = 60, notice_ttl = 1800, send_gap = 0.5,
    chunk = 180, max_chunks = 128, max_orders = 20, max_notices = 64, max_seen = 128, outbox = 160, transfer_queue = 60}
WorkOrders.GOSSIP_LIMITS = LIMITS
local MAX_REVISION = 4294967295

local B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
local B64_INDEX = {}
for i = 1, 64 do B64_INDEX[B64:sub(i, i)] = i - 1 end
local function b64_encode(s)
    local out = {}
    for i = 1, #s, 3 do
        local a, b, c = s:byte(i, i + 2)
        local n = a * 65536 + (b or 0) * 256 + (c or 0)
        local d1, d2, d3, d4 = math.floor(n / 262144) % 64, math.floor(n / 4096) % 64, math.floor(n / 64) % 64, n % 64
        out[#out + 1] = B64:sub(d1 + 1, d1 + 1) .. B64:sub(d2 + 1, d2 + 1)
            .. (b and B64:sub(d3 + 1, d3 + 1) or "") .. (c and B64:sub(d4 + 1, d4 + 1) or "")
    end
    return table.concat(out)
end
local function b64_decode(s)
    if #s % 4 == 1 or s:find("[^A-Za-z0-9_%-]") then return nil end
    local out = {}
    for i = 1, #s, 4 do
        local v = {}
        for j = 1, 4 do v[j] = B64_INDEX[s:sub(i + j - 1, i + j - 1)] end
        local n = v[1] * 262144 + v[2] * 4096 + (v[3] or 0) * 64 + (v[4] or 0)
        out[#out + 1] = string.char(math.floor(n / 65536) % 256)
        if v[3] then out[#out + 1] = string.char(math.floor(n / 256) % 256) end
        if v[4] then out[#out + 1] = string.char(n % 256) end
    end
    local text = table.concat(out)
    if b64_encode(text) ~= s then return nil end
    return text
end

-- A whole number from 0 to max, with no sign and no leading zero.
local function whole(s, max)
    if type(s) ~= "string" or #s > 10 or not (s == "0" or s:match("^[1-9]%d*$")) then return nil end
    local n = tonumber(s)
    if n > max then return nil end
    return n
end
local function split(body)
    local parts = {}
    for part in (body .. "|"):gmatch("(.-)|") do parts[#parts + 1] = part end
    return parts
end
-- The name of a character as the guild roster shows it: no realm, no separator of the wire.
local function actor_name(s)
    return identity_text(s, false) and not s:find("[|%-]")
end
-- The part of a command id that the guild may see: the counter and the nonce, never the binding.
local function notice_key(command_id)
    return type(command_id) == "string" and command_id:match("%-(%d+%-%x+)$") or nil
end

function WorkOrders.gossip_new(opts)
    opts = type(opts) == "table" and opts or {}
    return {random = opts.random or function(max) return math.random(0, max) end,
        peers = {}, served = {}, incoming = {}, outbox = {}, notices = {}, seen = {}, seen_count = 0,
        next_send = 0, board = nil, request = nil}
end

local function linked(db)
    return type(db) == "table" and type(db.orders) == "table" and binding_id(db.orders.binding_id)
end

-- The board this account holds: its own snapshot, or a guild board of a higher
-- revision. The own snapshot wins a tie, and a snapshot without a revision
-- cannot be compared, so it also wins.
local function held(db, g)
    local snapshot = linked(db) and db.orders.snapshot or nil
    local own = snapshot and tonumber(snapshot.revision)
    local guild = linked(db) and g and g.board or nil
    if guild and own and guild.revision > own + 1000000 then g.board, guild = nil, nil end
    if guild and (not snapshot or (own and guild.revision > own)) then return guild.revision, guild, snapshot end
    return own or 0, nil, snapshot
end

-- The revision of the own snapshot, which is the only board this account serves: 0 without one.
local function own_revision(db)
    local snapshot = linked(db) and db.orders.snapshot or nil
    local revision = snapshot and tonumber(snapshot.revision)
    return revision and revision >= 1 and math.floor(revision) or 0
end

-- The orders that a member may share: open, for the guild, not expired. A personal order never leaves.
local function shareable(rows, now, limit)
    local out = {}
    for _, row in ipairs(rows or {}) do
        if type(row) == "table" and row.state == "open" and (row.target_member_id or "") == "" and order_id(row.order_id)
            and not (now and type(row.expires_at) == "number" and row.expires_at <= now) then
            if #out >= limit then return out, true end
            out[#out + 1] = row
        end
    end
    return out
end

local function base_view(db, g)
    local revision, guild, snapshot = held(db, g)
    if guild then
        return {revision = revision, partial = guild.partial, from_guild = true, available = guild.orders,
            mine = snapshot and snapshot.mine or {}, requested = snapshot and snapshot.requested or {}}, revision
    end
    return snapshot, revision
end

function WorkOrders.gossip_available_count(db, g, clock)
    if g and g.board and g.board.received_at and clock - g.board.received_at >= 1800 then g.board = nil end
    local view = base_view(db, g)
    return #(view and view.available or {})
end
local function find_row(view, id)
    for _, scope in ipairs({"available", "mine", "requested"}) do
        for _, row in ipairs(view and view[scope] or {}) do
            if row.order_id == id then return row end
        end
    end
end

-- The board to show: the best held board with the notices of members laid over
-- its orders. A notice shows until a board of a higher revision is held, or its
-- time ends. The saved snapshot is never changed. With no notice and no guild
-- board it is the saved snapshot itself.
function WorkOrders.gossip_view(db, g, clock)
    if g and g.board and g.board.received_at and clock - g.board.received_at >= 1800 then g.board = nil end
    local view, revision = base_view(db, g)
    if not view or not g then return view end
    local live = {}
    for id, notice in pairs(g.notices) do
        if clock - notice.at < LIMITS.notice_ttl and revision <= notice.revision then live[id] = notice
        else g.notices[id] = nil end
    end
    if not next(live) then return view end
    local out = {}
    for key, value in pairs(view) do out[key] = value end
    for _, scope in ipairs({"available", "mine", "requested"}) do
        local rows = {}
        for i, row in ipairs(view[scope] or {}) do
            local notice = live[row.order_id]
            if notice then
                local copy = {}
                for key, value in pairs(row) do copy[key] = value end
                copy.notice = {action = notice.action, actor = notice.actor}
                row = copy
            end
            rows[i] = row
        end
        out[scope] = rows
    end
    return out
end

local function push(g, body, peer)
    if #g.outbox < LIMITS.outbox then g.outbox[#g.outbox + 1] = {body = body, peer = peer} end
end

-- Ask for an announce soon, after a delay that differs per member so that the guild does not answer together.
function WorkOrders.gossip_announce_soon(g, clock, delay)
    if type(g) ~= "table" then return end
    local due = clock + (delay or 0)
    if not g.announce_due or due < g.announce_due then g.announce_due = due end
end
local function jitter(g, base, spread) return base + g.random(spread) end

-- The text of one notice for the guild channel, or nil. It needs a guild order
-- that the account can see (a personal order sends nothing), and it carries no
-- note, no id of the install and no id of the binding.
function WorkOrders.notice_body(db, g, spec)
    if not linked(db) or type(spec) ~= "table" or not ops[spec.action] or not order_id(spec.order_id) or not actor_name(spec.actor) then return nil end
    local key = notice_key(spec.command_id)
    if not key or #key > 32 then return nil end
    local row = find_row((base_view(db, g)), spec.order_id)
    if not row or (row.target_member_id or "") ~= "" then return nil end
    local body = table.concat({WIRE, "N", spec.order_id, spec.action, spec.actor, key}, "|")
    if #WorkOrders.PREFIX + 1 + #body > 255 then return nil end
    return body
end

local function serialize_board(revision, partial, rows)
    local lines = {revision .. "\t" .. (partial and "1" or "0")}
    for _, row in ipairs(rows) do
        lines[#lines + 1] = table.concat({row.order_id, row.profession, row.recipe_name, row.item_name or "",
            string.format("%d", row.quantity), row.materials, row.requester_name or "", string.format("%d", row.expires_at),
            row.item_id and string.format("%d", row.item_id) or "", row.recipe_id and string.format("%d", row.recipe_id) or ""}, "\t")
    end
    return table.concat(lines, "\n") .. "\n"
end
local function parse_board(text)
    local flat = text:gsub("[\t\n]", " ")
    if text:sub(-1) ~= "\n" or not plain(flat, #text) then return nil end
    local lines = {}
    for line in text:gmatch("(.-)\n") do lines[#lines + 1] = line end
    local head = fields(lines[1] or "")
    local revision = whole(head[1], MAX_REVISION)
    if #head ~= 2 or not revision or revision < 1 or (head[2] ~= "0" and head[2] ~= "1") or #lines - 1 > LIMITS.max_orders then return nil end
    local orders, seen = {}, {}
    for i = 2, #lines do
        local f = fields(lines[i])
        local quantity, expires = whole(f[5], 20), whole(f[8], MAX_REVISION)
        local item_id, item_ok = optional_id(f[9] or "")
        local recipe_id, recipe_ok = optional_id(f[10] or "")
        if #f ~= 10 or not order_id(f[1]) or seen[f[1]] or #f[2] > 64 or not f[2]:match("^[a-z_]+$")
            or not plain(f[3], 200) or f[3] == "" or not plain(f[4], 200) or not quantity or quantity < 1
            or not materials[f[6]] or not plain(f[7], 64) or not expires or not item_ok or not recipe_ok then return nil end
        seen[f[1]] = true
        orders[#orders + 1] = {order_id = f[1], state = "open", profession = f[2], recipe_key = "", recipe_name = f[3], item_name = f[4],
            quantity = quantity, materials = f[6], requester_id = "", target_member_id = "", crafter_id = "", note = "",
            expires_at = expires, requester_name = f[7], target_name = "", crafter_name = "", item_id = item_id, recipe_id = recipe_id}
    end
    return {revision = revision, partial = head[2] == "1", orders = orders}
end

local function parse_message(body, channel)
    if type(body) ~= "string" or #WorkOrders.PREFIX + 1 + #body > 255 or not plain(body, 244) then return nil end
    local p = split(body)
    if p[1] ~= WIRE then return nil end
    if p[2] == "A" and channel == "GUILD" and #p == 3 then
        local revision = whole(p[3], MAX_REVISION)
        if revision then return {kind = "A", revision = revision} end
    elseif p[2] == "Q" and channel == "WHISPER" and #p == 3 then
        local revision = whole(p[3], MAX_REVISION)
        if revision then return {kind = "Q", revision = revision} end
    elseif p[2] == "B" and channel == "WHISPER" and #p == 6 then
        local index, count = whole(p[4], LIMITS.max_chunks), whole(p[5], LIMITS.max_chunks)
        local chunk = p[6]
        if p[3]:match("^[0-9a-f]+$") and #p[3] == 8 and index and count and index >= 1 and index <= count
            and #chunk >= 1 and #chunk <= LIMITS.chunk and chunk:match("^[A-Za-z0-9_%-]+$")
            and (index == count or #chunk == LIMITS.chunk) then
            return {kind = "B", tid = p[3], index = index, count = count, chunk = chunk}
        end
    elseif p[2] == "N" and channel == "GUILD" and #p == 6 then
        if order_id(p[3]) and ops[p[4]] and actor_name(p[5]) and #p[6] <= 32 and p[6]:match("^%d+%-%x+$") then
            return {kind = "N", order_id = p[3], action = p[4], actor = p[5], key = p[6]}
        end
    end
end

-- Only the own snapshot is served, never a board from the guild: a relayed
-- board would restart its 30-minute expiry at each member and could circulate.
-- It returns false, and queues nothing, when the parts would not be sent in
-- time for the requester.
local function serve(db, g, _clock, now, peer)
    local snapshot = db.orders.snapshot
    local revision = snapshot and tonumber(snapshot.revision)
    if not revision or revision < 1 then return false end
    local rows, truncated = shareable(snapshot.available, now, LIMITS.max_orders)
    local partial = snapshot.partial or truncated
    local chunks = {}
    local data = b64_encode(serialize_board(revision, partial, rows))
    for i = 1, #data, LIMITS.chunk do chunks[#chunks + 1] = data:sub(i, i + LIMITS.chunk - 1) end
    if #g.outbox + #chunks > LIMITS.transfer_queue then return false end
    local tid = string.format("%04x%04x", g.random(65535), g.random(65535))
    for i, chunk in ipairs(chunks) do
        push(g, table.concat({WIRE, "B", tid, i, #chunks, chunk}, "|"), peer)
    end
    return true
end

-- One message from the guild. peer is the key of the sender in the guild roster
-- and name is the character name of the sender; the caller has already refused
-- the player itself and every sender that is not on the roster. It returns true
-- when the board to show changed.
function WorkOrders.gossip_receive(db, g, clock, now, body, channel, peer, name)
    if not linked(db) or type(g) ~= "table" or not peer or type(name) ~= "string" then return false end
    local msg = parse_message(body, channel)
    if not msg then return false end
    if g.board and g.board.received_at and clock - g.board.received_at >= 1800 then g.board = nil end
    local revision, guild = held(db, g)
    local own = db.orders.snapshot and tonumber(db.orders.snapshot.revision)
    if msg.kind == "A" and own and msg.revision > own + 1000000 then return false end
    if msg.kind == "A" then
        local state = g.peers[peer] or {}
        g.peers[peer] = state
        if state.announced_at and clock - state.announced_at < LIMITS.announce_gap then return false end
        state.announced_at = clock
        if msg.revision > revision then
            local request = g.request
            if not request or request.deadline <= clock then
                g.request = {peer = peer, deadline = clock + LIMITS.request_wait}
                push(g, table.concat({WIRE, "Q", revision}, "|"), peer)
            end
        elseif own and own >= 1 and msg.revision < own then
            if not g.reannounce_due then g.reannounce_due = clock + jitter(g, 2, 8) end
        elseif own and own >= 1 then
            g.reannounce_due = nil
        end
    elseif msg.kind == "Q" then
        if not own or own < 1 or msg.revision >= own then return false end
        if g.served[peer] and clock - g.served[peer] < LIMITS.transfer_gap then return false end
        if serve(db, g, clock, now, peer) then g.served[peer] = clock end
    elseif msg.kind == "B" then
        local request = g.request
        if not request or request.peer ~= peer or request.deadline <= clock then return false end
        local transfer = g.incoming[peer]
        if not transfer or transfer.tid ~= msg.tid then
            transfer = {tid = msg.tid, count = msg.count, chunks = {}, got = 0}
            g.incoming[peer] = transfer
        end
        if transfer.count ~= msg.count then g.incoming[peer], g.request = nil, nil return false end
        if not transfer.chunks[msg.index] then
            transfer.chunks[msg.index] = msg.chunk
            transfer.got = transfer.got + 1
        end
        if transfer.got < transfer.count then return false end
        g.incoming[peer], g.request = nil, nil
        local text = b64_decode(table.concat(transfer.chunks))
        local board = text and parse_board(text)
        if not board or (own and board.revision > own + 1000000) then return false end
        if board.revision < revision or (board.revision == revision and not guild) then return false end
        board.received_at = clock
        g.board = board
        return board.revision > revision
    elseif msg.kind == "N" then
        if g.seen[msg.key] or msg.actor:lower() ~= name:lower() then return false end
        local row = find_row((base_view(db, g)), msg.order_id)
        if not row or (row.target_member_id or "") ~= "" then return false end
        g.seen[msg.key] = true
        g.seen_count = g.seen_count + 1
        if g.seen_count > LIMITS.max_seen then g.seen, g.seen_count = {[msg.key] = true}, 1 end
        local count = 0
        for _ in pairs(g.notices) do count = count + 1 end
        if count >= LIMITS.max_notices and not g.notices[msg.order_id] then return false end
        g.notices[msg.order_id] = {action = msg.action, actor = msg.actor, at = clock, revision = revision}
        return true
    end
    return false
end

-- Sends what is due, one message at a time. send(body, peer) returns true, or
-- false and "throttled" to wait. ready is true once the guild roster is known.
function WorkOrders.gossip_tick(db, g, clock, ready, blocked, send)
    if type(g) ~= "table" then return end
    if g.board and g.board.received_at and clock - g.board.received_at >= 1800 then g.board = nil end
    if not ready or not linked(db) then return end
    if not g.login_done then
        g.login_done = true
        WorkOrders.gossip_announce_soon(g, clock, jitter(g, 0, 10))
    end
    for peer in pairs(g.incoming) do
        if not g.request or g.request.peer ~= peer or g.request.deadline <= clock then g.incoming[peer] = nil end
    end
    if g.request and g.request.deadline <= clock then g.request = nil end
    local due = g.announce_due
    if g.reannounce_due and (not due or g.reannounce_due < due) then due = g.reannounce_due end
    if due and clock >= due and (not g.announced_at or clock - g.announced_at >= LIMITS.announce_gap) then
        g.announce_due, g.reannounce_due, g.announced_at = nil, nil, clock
        push(g, table.concat({WIRE, "A", own_revision(db)}, "|"))
    end
    if blocked or clock < g.next_send or not g.outbox[1] then return end
    local item = g.outbox[1]
    local ok, reason = send(item.body, item.peer)
    if ok or reason ~= "throttled" then table.remove(g.outbox, 1) end
    g.next_send = clock + (reason == "throttled" and 10 or LIMITS.send_gap)
end

if type(ns) == "table" then ns.WorkOrders = WorkOrders end
return WorkOrders
