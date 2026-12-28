package diagnostics

import (
	"slices"
	"strconv"
	"strings"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/lua"
)

// The detail table of the addon, DB.diagnostic_details, is keyed by version .. "|" .. context and holds the optional
// companion of a retained report. A detail that is not exactly the fixed schema is dropped, and its report goes out
// plain, so one bad detail never blocks a report or a batch. DB.diagnostic_qa has the same keys and holds the optional
// QA counters of a detail. It is joined only to a valid detail, and a QA that is not exactly the eleven counters is
// dropped alone.
const (
	detailsKey   = "diagnostic_details"
	qaKey        = "diagnostic_qa"
	maxQA        = 100_000_000
	detailSchema = 2
	maxCounter   = 1_000_000
	maxStack     = 6
	maxTrail     = 8
	maxAgo       = 3600
	maxSpan      = 31_536_000
	maxBuild     = 99_999_999
)

var (
	categories = strings.Fields(`secret_value combat_lockdown nil_index nil_call bad_arg compare_err arithmetic_err concat_err
length_err sort_err stack_overflow script_timeout setup_failed unknown`)
	sites = strings.Fields(`loot_target_guid cooldown_target craft_scan strategy_load news_popup update_popup claim_view
combat_bar startup other`)

	// triggers are the v1 labels, the events that RaidTools registers, the widget scripts and the action families.
	triggers = slices.Concat(labels, strings.Fields(`
PLAYER_TARGET_CHANGED ENCOUNTER_START ENCOUNTER_END PLAYER_EQUIPMENT_CHANGED UNIT_AURA UNIT_INVENTORY_CHANGED
UPDATE_INVENTORY_DURABILITY UNIT_SPELLCAST_SENT UNIT_SPELLCAST_SUCCEEDED UNIT_SPELLCAST_FAILED UNIT_SPELLCAST_INTERRUPTED
SPELLS_CHANGED PLAYER_LOGIN PLAYER_DEAD CHAT_MSG_WHISPER PARTY_INVITE_REQUEST READY_CHECK READY_CHECK_CONFIRM
READY_CHECK_FINISHED
OnClick OnShow OnHide OnDragStop OnEvent OnEnter OnLeave OnMouseDown OnMouseUp OnValueChanged OnTextChanged OnDragStart
OnLoad OnSizeChanged OnKeyDown OnMouseWheel OnEnterPressed OnEscapePressed OnCheckButtonClicked
OnCursorChanged OnEditFocusGained OnEditFocusLost OnKeyUp OnTabPressed
loot crafts calendar orders strategy raid settings trade claims sync other`))

	groups      = []string{"solo", "party", "raid"}
	sizes       = []int{1, 5, 10, 25, 40}
	roles       = []string{"raider", "officer", "idle"}
	lootMethods = strings.Fields(`freeforall roundrobin master group needbeforegreed personalloot unknown`)
	instances   = strings.Fields(`none party raid pvp arena scenario unknown`)
	panels      = strings.Fields(`closed loot raid crafts strategy calendar orders settings other`)

	detailFields = strings.Fields(`schema category site hits sessions trigger stack build interface combat encounter chatLocked
lootOpen synced secretApi modernAuras partyLoot modernCraft group size role lootMethod instance panel trail span`)
	trailFields = []string{"event", "ago"}

	qaFields = strings.Fields(`seconds frames stalls frame_max_ms events slow_events slow_max_ms restricted messages_in messages_out memory_high_kb`)
)

// joinDetails adds the matching detail to each report. The key is exact: version, "|", context.
func joinDetails(details *lua.Table, reports []api.DiagnosticReport) {
	if details == nil {
		return
	}

	for i, r := range reports {
		item, _ := details.Get(r.Version + "|" + r.Context)

		if t, ok := item.(*lua.Table); ok {
			reports[i].Detail = readDetail(t)
		}
	}
}

// joinQA adds the matching QA to each report that kept a detail. A report without a detail gets none.
func joinQA(qa *lua.Table, reports []api.DiagnosticReport) {
	if qa == nil {
		return
	}

	for i, r := range reports {
		if r.Detail == nil {
			continue
		}

		item, _ := qa.Get(r.Version + "|" + r.Context)

		if t, ok := item.(*lua.Table); ok {
			reports[i].Detail.QA = readQA(t)
		}
	}
}

// readQA returns nil unless the table is exactly the eleven counters, each a whole number of 0 to maxQA.
func readQA(t *lua.Table) *api.DiagnosticQA {
	if !onlyKeys(t, qaFields) {
		return nil
	}

	values := make([]int, len(qaFields))
	ok := true

	for i, key := range qaFields {
		values[i], ok = integer(t, key, 0, maxQA, true, ok)
	}

	if !ok {
		return nil
	}

	return &api.DiagnosticQA{
		Seconds: values[0], Frames: values[1], Stalls: values[2], FrameMaxMs: values[3], Events: values[4], SlowEvents: values[5],
		SlowMaxMs: values[6], Restricted: values[7], MessagesIn: values[8], MessagesOut: values[9], MemoryHighK: values[10],
	}
}

// readDetail returns nil unless the table is exactly the schema 2 detail.
func readDetail(t *lua.Table) *api.DiagnosticDetail {
	if !onlyKeys(t, detailFields) {
		return nil
	}

	d := &api.DiagnosticDetail{}
	ok := true

	// A required field must be there. An optional one is left out when it is not in the table.
	d.Schema, ok = integer(t, "schema", detailSchema, detailSchema, true, ok)
	d.Category, ok = word(t, "category", categories, true, ok)
	d.Site, ok = word(t, "site", sites, true, ok)
	d.Hits, ok = integer(t, "hits", 1, maxCounter, true, ok)
	d.Sessions, ok = integer(t, "sessions", 1, maxCounter, true, ok)
	d.Trigger, ok = word(t, "trigger", triggers, false, ok)
	d.Build, ok = integer(t, "build", 1, maxBuild, false, ok)
	d.Interface, ok = integer(t, "interface", 1, maxBuild, false, ok)
	d.Group, ok = word(t, "group", groups, false, ok)
	d.Role, ok = word(t, "role", roles, false, ok)
	d.LootMethod, ok = word(t, "lootMethod", lootMethods, false, ok)
	d.Instance, ok = word(t, "instance", instances, false, ok)
	d.Panel, ok = word(t, "panel", panels, false, ok)

	for key, field := range map[string]**bool{
		"combat": &d.Combat, "encounter": &d.Encounter, "chatLocked": &d.ChatLocked, "lootOpen": &d.LootOpen,
		"synced": &d.Synced, "secretApi": &d.SecretAPI, "modernAuras": &d.ModernAuras, "partyLoot": &d.PartyLoot,
		"modernCraft": &d.ModernCraft,
	} {
		*field, ok = boolean(t, key, ok)
	}

	if v, set := t.Get("size"); set {
		size, isInt := whole(v)
		ok = ok && isInt && slices.Contains(sizes, size)
		d.Size = size
	}

	if v, set := t.Get("span"); set {
		span, isInt := whole(v)
		ok = ok && isInt && span >= 0 && span <= maxSpan
		d.Span = &span
	}

	d.Stack, ok = stack(t, ok)
	d.Trail, ok = trail(t, ok)

	if !ok {
		return nil
	}

	return d
}

// onlyKeys is true when every key of the table is a string of the list. An unknown field fails the whole detail.
func onlyKeys(t *lua.Table, allowed []string) bool {
	for _, e := range t.Entries {
		key, isText := e.Key.(string)

		if !isText || !slices.Contains(allowed, key) {
			return false
		}
	}

	return true
}

// whole reads a whole number of the saved file. A text, a fraction, an exponent and a sign are not one.
func whole(v any) (int, bool) {
	n, isNumber := v.(lua.Number)

	if !isNumber || len(n) == 0 || len(n) > 9 || n[0] < '0' || n[0] > '9' {
		return 0, false
	}

	i, err := strconv.Atoi(string(n))

	return i, err == nil && (len(n) == 1 || n[0] != '0')
}

func integer(t *lua.Table, key string, low, high int, required, ok bool) (int, bool) {
	v, set := t.Get(key)

	if !set {
		return 0, ok && !required
	}

	i, isInt := whole(v)

	return i, ok && isInt && i >= low && i <= high
}

func word(t *lua.Table, key string, allowed []string, required, ok bool) (string, bool) {
	v, set := t.Get(key)

	if !set {
		return "", ok && !required
	}

	s, isText := v.(string)

	return s, ok && isText && slices.Contains(allowed, s)
}

func boolean(t *lua.Table, key string, ok bool) (*bool, bool) {
	v, set := t.Get(key)

	if !set {
		return nil, ok
	}

	b, isBool := v.(bool)

	return &b, ok && isBool
}

// listOf returns the items of a list field. It is not a list when a key is not 1..n, so no entry hides in a stray key.
func listOf(t *lua.Table, key string, max int) ([]any, bool) {
	v, set := t.Get(key)

	if !set {
		return nil, true
	}

	list, isTable := v.(*lua.Table)

	if !isTable {
		return nil, false
	}

	items := list.List()

	return items, len(items) == len(list.Entries) && len(items) <= max
}

func stack(t *lua.Table, ok bool) ([]string, bool) {
	items, valid := listOf(t, "stack", maxStack)
	out := make([]string, 0, len(items))

	for _, item := range items {
		s, isText := item.(string)
		valid = valid && isText && knownSite(s)
		out = append(out, s)
	}

	if len(out) == 0 {
		out = nil
	}

	return out, ok && valid
}

// knownSite is File.lua:line of an addon file that v1 already allows.
func knownSite(value string) bool {
	file, line, found := strings.Cut(value, ":")

	if !found || len(value) > 40 || !slices.Contains(files, file) {
		return false
	}

	n, err := strconv.Atoi(line)

	return err == nil && line == strconv.Itoa(n) && n >= 1 && n <= 99999
}

func trail(t *lua.Table, ok bool) ([]api.TrailEvent, bool) {
	items, valid := listOf(t, "trail", maxTrail)
	out := make([]api.TrailEvent, 0, len(items))

	for _, item := range items {
		step, isTable := item.(*lua.Table)

		if !isTable || !onlyKeys(step, trailFields) {
			valid = false

			continue
		}

		var e api.TrailEvent
		var good bool

		e.Event, good = word(step, "event", triggers, true, true)
		valid = valid && good
		e.Ago, good = integer(step, "ago", 0, maxAgo, true, true)
		valid = valid && good
		out = append(out, e)
	}

	if len(out) == 0 {
		out = nil
	}

	return out, ok && valid
}
