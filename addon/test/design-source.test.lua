-- G1 checks the two files that draw addon windows. Native item quality
-- and the shared token table own the only literal palettes.
local function violations(line)
    local reasons = {}
    local function reject(reason) reasons[#reasons + 1] = reason end
    if line:find("Client%.rgb%s*%(") or line:find("|[cC]%x%x%x%x%x%x%x%x") then reject("literal colour") end
    if line:find('%f[%w]SetFont%f[%W]') or line:find('%f[%w]SetFontSize%f[%W]')
        or line:find('SetFontObject') or line:find('SetTextHeight') or line:find('fontSize%s*=%s*%d')
        or line:find('font_?size%s*=%s*%d') or line:find('font_px%s*=%s*%d')
        or line:find('apply_strategy_font%([^)]-,%s*%d') or line:find('set_font_px%(%s*%d')
        or line:find('set_row_font%([^)]-,%s*%d') or line:find('apply_font%([^)]-,%s*%d') then
        reject("local font adjustment")
    end
    if line:find("and%s+[01]%.%d+%s+or.-,%s*[%w_.]+%s+and%s+[01]%.%d+") then
        reject("conditional colour channels")
    end
    -- Crops, clamp insets and scroll positions are geometry. Ignore integer
    -- counter initializers. Colour calls with integer channels still count.
    if not (line:find("SetTexCoord") or line:find("SetClampRectInsets") or line:find("update_scrollbar")
        or line:find("boss_scroll, self.detail_scroll = nights") or line:match("^%s*local [a-z_, ]+ = [nil, 0]+$")) then
        local number = "(%d*%.?%d+)"
        for a, b, c in line:gmatch("%f[%d.]" .. number .. "%s*,%s*" .. number .. "%s*,%s*" .. number .. "%f[^%d.]") do
            if tonumber(a) <= 1 and tonumber(b) <= 1 and tonumber(c) <= 1 then
                reject("literal colour channels")
                break
            end
        end
    end
    return reasons
end

for _, example in ipairs({'Client.method(fs, "SetFont", path, 15)', 'fs:SetFont(path, size)',
        'Client.safe_text_color(fs, 1, 0, 0)', 'local tone = {.2, 0.1, 1}', 'label = "|cff123456"',
        'local font_size = 17', 'view:set_font_px(17)', 'Client.apply_strategy_font(api, fs, name, false, 17)',
        'set_bg_color(bg, on and 0.2 or 0.3, on and 0.3 or 0.4, b)', 'Client.apply_font(fs, 15)'}) do
    assert(#violations(example) > 0, example)
end

local client = dofile("addon/TigerQuartermaster/ClientAdapter.lua")
assert(client.color_code({179.999999 / 255, 0, 1}) == "|cffb400ff", "round each text colour channel")

local failures = 0
for _, file in ipairs({"UI.lua", "RaidTools.lua"}) do
    local tokens, number, count = false, 0, 0
    for raw in io.lines("addon/TigerQuartermaster/" .. file) do
        number = number + 1
        local line = raw:gsub("%-%-.*$", "")
        if file == "UI.lua" and (line == "local T = {" or line == "local QUALITY_COLORS = {") then tokens = true end
        if not tokens then
            for _, reason in ipairs(violations(line)) do
                count = count + 1
                if count <= 4 then print(file .. ":" .. number .. ": " .. reason) end
            end
        end
        if line == "}" then tokens = false end
    end
    assert(not tokens, "unclosed token table")
    print(file .. " G1 violations: " .. count)
    failures = failures + count
end
assert(failures == 0, "Use colour and font tokens from UI.kit")
