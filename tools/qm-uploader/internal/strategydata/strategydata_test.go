package strategydata

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"
)

const revision = "s1-0000000000000000000000000000000000000000000000000000000000000001"

var revisionLine = regexp.MustCompile(`(?m)^  \["revision"\] = "(s1-[0-9a-f]{64})",$`)

func fileRevision(file []byte) string {
	match := revisionLine.FindSubmatch(file)
	if match == nil {
		return ""
	}
	return string(match[1])
}

func sample(edit func(map[string]any)) []byte {
	reply := map[string]any{
		"schema": 1, "revision": revision,
		"nights":    []any{map[string]any{"key": "wednesday", "label": "Wednesday"}, map[string]any{"key": "sunday", "label": "Sun\"day"}},
		"my_nights": []any{"sunday"},
		"strategies": []any{map[string]any{
			"id": 7, "night": "sunday", "boss": "Kael'thas", "boss_key": "kael'thas", "summary": "Kill adds.",
			"phases":    []any{map[string]any{"name": "Phase 1", "lines": []any{"Line \\ one", "Pipe || kept"}}},
			"cooldowns": []any{map[string]any{"when": "Pull", "player": "Brindle", "ability": "Heroism"}},
			"pull_check": map[string]any{
				"buffs": []any{"Fortitude"}, "consumables": []any{}, "resistances": []any{map[string]any{"school": "fire", "min": 120}},
				"min_durability_pct": 80,
			},
			"confirmed_at": "2026-12-05T18:00:00.000Z",
		}},
	}
	if edit != nil {
		edit(reply)
	}
	raw, _ := json.Marshal(reply)
	return raw
}

func strategyOf(reply map[string]any) map[string]any {
	return reply["strategies"].([]any)[0].(map[string]any)
}

func TestRenderWritesEscapedLuaAndKeepsTheRevision(t *testing.T) {
	file, err := Render(sample(nil), time.Unix(1795651200, 0))
	if err != nil {
		t.Fatal(err)
	}
	text := string(file)
	for _, want := range []string{
		"TigerQuartermasterStrategies = {", `["generated_at"] = 1795651200`, `["schema"] = 1`,
		`"Sun\"day"`, `"Line \\ one"`, `"Pipe || kept"`, `["min_durability_pct"] = 80`,
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("the file lacks %s:\n%s", want, text)
		}
	}
	if fileRevision(file) != revision {
		t.Fatalf("revision read back: %q", fileRevision(file))
	}
	if strings.Contains(text, "\x00") || strings.Count(text, "\n") < 10 {
		t.Fatalf("unexpected file:\n%s", text)
	}
}

func TestRenderRefusesWhatTheAddonCannotTrust(t *testing.T) {
	cases := map[string]func(map[string]any){
		"another schema":        func(r map[string]any) { r["schema"] = 2 },
		"a bad revision":        func(r map[string]any) { r["revision"] = "abc" },
		"an unknown night":      func(r map[string]any) { strategyOf(r)["night"] = "monday" },
		"a single | sign":       func(r map[string]any) { strategyOf(r)["boss"] = "Kael|cff0000ff" },
		"an odd run of | signs": func(r map[string]any) { strategyOf(r)["summary"] = "a ||| b" },
		"a control character":   func(r map[string]any) { strategyOf(r)["summary"] = "a\nb" },
		"too many phases": func(r map[string]any) {
			phase := map[string]any{"name": "P", "lines": []any{"x"}}
			strategyOf(r)["phases"] = []any{phase, phase, phase, phase, phase, phase, phase, phase, phase}
		},
		"a school that is unknown": func(r map[string]any) {
			strategyOf(r)["pull_check"].(map[string]any)["resistances"] = []any{map[string]any{"school": "holy", "min": 5}}
		},
		"a missing list": func(r map[string]any) { delete(r, "my_nights") },
	}
	for name, edit := range cases {
		if _, err := Render(sample(edit), time.Unix(1, 0)); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	if _, err := Render([]byte(`{"schema":1} {"x":1}`), time.Unix(1, 0)); err == nil {
		t.Error("two values were accepted")
	}
	if _, err := Render([]byte(`not json`), time.Unix(1, 0)); err == nil {
		t.Error("text that is not JSON was accepted")
	}
}

func TestAStrategyTextCannotEndTheLuaStringOrAddCode(t *testing.T) {
	hostile := `"]] .. os.execute("x") .. [[` + "\\"
	file, err := Render(sample(func(r map[string]any) { strategyOf(r)["summary"] = hostile }), time.Unix(1, 0))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(file), `\"]] .. os.execute(\"x\") .. [[\\"`) {
		t.Fatalf("the text was not escaped:\n%s", file)
	}
}

func TestFileRevisionIgnoresTextInsideAStrategy(t *testing.T) {
	forged := `x", ["revision"] = "s1-` + strings.Repeat("f", 64) + `",`
	file, err := Render(sample(func(r map[string]any) { strategyOf(r)["summary"] = forged }), time.Unix(1, 0))
	if err != nil {
		t.Fatal(err)
	}
	if got := fileRevision(file); got != revision {
		t.Fatalf("a strategy text changed the revision: %q", got)
	}
	if fileRevision([]byte("-- empty\n")) != "" {
		t.Fatal("a file with no revision gave one")
	}
}

// goldenReply is the reply that addon/test/fixtures/StrategyData.sample.lua comes from. The Lua test
// strategy.test.lua loads that file, so the writer here and the validator of the addon stay in step.
// Set UPDATE_GOLDEN=1 to write the file again.
func goldenReply() []byte {
	phase := map[string]any{"name": "Phase 1", "lines": []any{"Face away.", "Kill {star} first."}}
	check := map[string]any{
		"buffs": []any{"Fortitude"}, "consumables": []any{},
		"resistances": []any{map[string]any{"school": "fire", "min": 120}}, "min_durability_pct": 80,
	}
	reply := map[string]any{
		"schema": 1, "revision": "s1-" + strings.Repeat("0", 63) + "1",
		"nights":    []any{map[string]any{"key": "wednesday", "label": "Wednesday"}, map[string]any{"key": "sunday", "label": "Sun\"day"}},
		"my_nights": []any{"sunday"},
		"strategies": []any{
			map[string]any{
				"id": 2, "night": "sunday", "boss": "Kael'thas", "boss_key": "kael'thas",
				"summary": "A \"quote\", a \\ backslash and a || pipe.",
				"phases":  []any{phase},
				"cooldowns": []any{
					map[string]any{"when": "Pull", "player": "Brindle", "ability": "Heroism"},
					map[string]any{"when": "30%", "player": "Cassia", "ability": "Bloodlust", "note": "after the first ||cff00ff00 text"},
				},
				"pull_check": check, "confirmed_at": "2026-12-05T18:00:00.000Z",
			},
			map[string]any{
				"id": 1, "night": "wednesday", "boss": "Vashj", "boss_key": "vashj",
				"phases": []any{phase}, "cooldowns": []any{},
				"pull_check": map[string]any{"buffs": []any{}, "consumables": []any{}, "resistances": []any{}}, "confirmed_at": "2026-12-04T18:00:00.000Z",
			},
		},
	}
	raw, _ := json.Marshal(reply)
	return raw
}

func TestTheSampleFileOfTheAddonTestsIsWhatTheWriterGives(t *testing.T) {
	file, err := Render(goldenReply(), time.Unix(1795651200, 0))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "..", "..", "addon", "test", "fixtures", "StrategyData.sample.lua")
	if os.Getenv("UPDATE_GOLDEN") == "1" {
		if err := os.WriteFile(path, file, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(want) != string(file) {
		t.Fatalf("The sample file is not what the writer gives. Run the test with UPDATE_GOLDEN=1.\n%s", file)
	}
}

// A boss has one plan for every raid. The bot sends one fixed night and no my_nights, and the writer must take that reply.
func TestRenderTakesTheOneNightReplyOfTheBot(t *testing.T) {
	reply := sample(func(r map[string]any) {
		r["nights"] = []any{map[string]any{"key": "wednesday", "label": "All raids"}}
		r["my_nights"] = []any{}
		strategyOf(r)["night"] = "wednesday"
	})
	file, err := Render(reply, time.Unix(1795651200, 0))
	if err != nil {
		t.Fatalf("render: %v", err)
	}
	text := string(file)
	for _, want := range []string{`"All raids"`, `["night"] = "wednesday"`, `["my_nights"] = {}`} {
		if !strings.Contains(text, want) {
			t.Fatalf("the file lacks %s:\n%s", want, text)
		}
	}
}

func withIDs(rows ...any) func(map[string]any) {
	return func(r map[string]any) {
		check := strategyOf(r)["pull_check"].(map[string]any)
		check["consumables"] = []any{"Flask", "Elixir"}
		if rows != nil {
			check["consumable_ids"] = rows
		}
	}
}

func idRow(name string, item any, aura any) map[string]any {
	row := map[string]any{"name": name, "item_id": item}
	if aura != nil {
		row["aura_spell_id"] = aura
	}
	return row
}

func TestRenderKeepsTheConsumableIDsAndLegacyRepliesStayValid(t *testing.T) {
	file, err := Render(sample(withIDs(idRow("Flask", 13458, 17546), idRow("Elixir", 2147483647, nil))), time.Unix(1, 0))
	if err != nil {
		t.Fatal(err)
	}
	text := string(file)
	for _, want := range []string{`["consumable_ids"] = {`, `["name"] = "Flask"`, `["item_id"] = 13458`, `["aura_spell_id"] = 17546`, `["item_id"] = 2147483647`} {
		if !strings.Contains(text, want) {
			t.Fatalf("the file lacks %s:\n%s", want, text)
		}
	}
	if strings.Count(text, `["aura_spell_id"]`) != 1 {
		t.Fatalf("a missing aura ID was invented:\n%s", text)
	}
	for name, edit := range map[string]func(map[string]any){"no list": withIDs(), "an empty list": withIDs([]any{}...)} {
		legacy, err := Render(sample(edit), time.Unix(1, 0))
		if err != nil || strings.Contains(string(legacy), "consumable_ids") {
			t.Fatalf("%s: %v\n%s", name, err, legacy)
		}
	}
}

func TestRenderRefusesConsumableIDsThatDoNotMatch(t *testing.T) {
	cases := map[string][]any{
		"an unknown name":            {idRow("Potion", 1, nil)},
		"a name with another case":   {idRow("flask", 1, nil)},
		"the same name twice":        {idRow("Flask", 1, nil), idRow("Flask", 2, nil)},
		"an item ID of zero":         {idRow("Flask", 0, nil)},
		"a negative item ID":         {idRow("Flask", -4, nil)},
		"an item ID above the limit": {idRow("Flask", 2147483648, nil)},
		"an item ID with a fraction": {idRow("Flask", 1.5, nil)},
		"an item ID that is text":    {idRow("Flask", 1, nil), map[string]any{"name": "Elixir", "item_id": "7"}},
		"a missing item ID":          {map[string]any{"name": "Flask"}},
		"an aura ID of zero":         {idRow("Flask", 1, 0)},
		"an aura ID above the limit": {idRow("Flask", 1, 2147483648)},
		"more rows than names":       {idRow("Flask", 1, nil), idRow("Elixir", 2, nil), idRow("Flask", 3, nil)},
	}
	for name, rows := range cases {
		if _, err := Render(sample(withIDs(rows...)), time.Unix(1, 0)); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}

func TestSameStrategiesIgnoresOnlyTheDownloadTime(t *testing.T) {
	full := sample(withIDs(idRow("Flask", 13458, 17546)))
	first, _ := Render(full, time.Unix(100, 0))
	later, _ := Render(full, time.Unix(200, 0))
	if !SameStrategies(first, later) {
		t.Fatal("the download time made two equal files differ")
	}
	// An older installer wrote the same revision and dropped the IDs.
	dropped, _ := Render(sample(withIDs()), time.Unix(100, 0))
	if fileRevision(dropped) != fileRevision(first) || SameStrategies(dropped, first) {
		t.Fatal("a file without the IDs passed for the current file")
	}
}
