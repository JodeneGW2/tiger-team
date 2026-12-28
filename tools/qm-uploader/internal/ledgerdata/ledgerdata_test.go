package ledgerdata

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var revision = "l1-" + strings.Repeat("0", 63) + "1"

func rowOf(id string, position int, name, credit string, dec float64, turn, wins int, qualified, isNew bool) map[string]any {
	return map[string]any{
		"member_id": id, "position": position, "name": name, "class": "warrior", "display_name": name + " Display", "credit": credit,
		"credit_dec": dec, "turn": turn, "wins": wins, "qualified": qualified, "new": isNew,
	}
}

func sample(edit func(map[string]any)) []byte {
	reply := map[string]any{
		"schema": 1, "revision": revision, "generated_at": 1, "you": "m2", "season": map[string]any{"name": "Season 1"}, "prized_items": 3,
		"ledgers": map[string]any{
			"ordinary": []any{rowOf("m1", 1, "Brackenfoot", "+1/3", 0.33, 3, 0, true, false), rowOf("m2", 2, "Solwyn", "0", 0, 1, 1, true, false), rowOf("m3", 3, "Pipe || Name", "-3/4", -0.75, 4, 2, false, true)},
			"prized":   []any{rowOf("m1", 1, "Brackenfoot", "+1", 1, 2, 0, true, false), rowOf("m3", 2, "Pipe || Name", "0", 0, 3, 0, false, true)},
			"offspec":  []any{},
		},
		"awards": []any{map[string]any{
			"id": 4, "at": 1795651200, "raid": "Karazhan", "boss": "Prince \"Malchezaar\"", "item_id": 28_770, "item_name": "Gloves of the Fallen Champion", "quality": 4,
			"winner_id": "m1", "winner": "Brackenfoot", "winner_class": "warrior", "kind": "prized", "ledger": "prized", "group": "qualified main", "n": 2,
			"change": "-1/2", "change_dec": -0.5, "reason": "Wins: highest credit.",
			"claimants": []any{
				map[string]any{"member_id": "m1", "name": "Brackenfoot", "claim": "main", "in_group": true, "credit_before": "+1", "turn_before": 2, "reason": "Wins: highest credit."},
				map[string]any{"member_id": "m3", "name": "Pipe || Name", "claim": "main", "in_group": false, "reason": "Recruit: a qualified member claimed."},
			},
		}, map[string]any{
			"id": 3, "at": 1795564800, "raid": "Karazhan", "boss": "Moroes", "item_id": nil, "item_name": "Free Ring", "winner_id": nil, "winner": "", "kind": "free", "n": 0,
			"reason": "", "claimants": []any{},
		}},
		"awards_total": 2,
	}
	if edit != nil {
		edit(reply)
	}
	raw, _ := json.Marshal(reply)
	return raw
}

func TestRenderWritesEscapedLuaWithTheNamedFieldsOnly(t *testing.T) {
	got, file, err := Render(sample(func(reply map[string]any) {
		// A field that the contract does not name never reaches the game.
		row := reply["ledgers"].(map[string]any)["ordinary"].([]any)[0].(map[string]any)
		row["minutes"] = 77
		row["alts"] = []any{"Ash Grove"}
		reply["attendance"] = []any{"private"}
	}), time.Unix(1795651200, 0))
	if err != nil || got != revision {
		t.Fatalf("render: %q %v", got, err)
	}
	text := string(file)
	for _, want := range []string{
		"TigerQuartermasterLedgerData = {", `["generated_at"] = 1795651200`, `["schema"] = 1`, `["you"] = "m2"`, `["name"] = "Pipe || Name"`,
		`"Prince \"Malchezaar\""`, `["credit_dec"] = -0.75`, `["new"] = true`, `["change"] = "-1/2"`,
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("the file lacks %s:\n%s", want, text)
		}
	}
	for _, private := range []string{"Ash Grove", "minutes", "alts", "attendance", "private"} {
		if strings.Contains(text, private) {
			t.Fatalf("the file holds %q:\n%s", private, text)
		}
	}
	if FileRevision(file) != revision || !FileGeneratedAt(file).Equal(time.Unix(1795651200, 0)) {
		t.Fatalf("the file reads back as %q at %v", FileRevision(file), FileGeneratedAt(file))
	}
	if strings.Contains(text, "TigerQuartermasterData") {
		t.Fatal("the global of Data.lua turns raider mode off")
	}
}

func TestRenderKeepsAMissingYouAndASeasonOfNone(t *testing.T) {
	_, file, err := Render(sample(func(reply map[string]any) {
		delete(reply, "you")
		reply["season"] = nil
		reply["awards"] = []any{}
		reply["awards_total"] = 0
	}), time.Unix(1795651200, 0))
	if err != nil {
		t.Fatal(err)
	}
	text := string(file)
	if strings.Contains(text, `["you"]`) || strings.Contains(text, `["season"]`) || !strings.Contains(text, `["awards"] = {}`) {
		t.Fatalf("unexpected file:\n%s", text)
	}
}

func TestRenderRefusesAReplyThatTheAddonCouldNotTrust(t *testing.T) {
	long := strings.Repeat("a", 400)
	rows := func(reply map[string]any, ledger string) []any {
		return reply["ledgers"].(map[string]any)[ledger].([]any)
	}
	bad := map[string]func(map[string]any){
		"another schema":     func(r map[string]any) { r["schema"] = 2 },
		"no revision":        func(r map[string]any) { r["revision"] = "s1-" + strings.Repeat("0", 64) },
		"a single pipe":      func(r map[string]any) { rows(r, "ordinary")[0].(map[string]any)["name"] = "Bad |cffff0000Name" },
		"a pipe in an award": func(r map[string]any) { r["awards"].([]any)[0].(map[string]any)["item_name"] = "|Hitem:1|h" },
		"a long text":        func(r map[string]any) { rows(r, "ordinary")[0].(map[string]any)["name"] = long },
		"a missing ledger":   func(r map[string]any) { delete(r["ledgers"].(map[string]any), "offspec") },
		"an extra ledger":    func(r map[string]any) { r["ledgers"].(map[string]any)["bench"] = []any{} },
		"a null list":        func(r map[string]any) { r["ledgers"].(map[string]any)["offspec"] = nil },
		"a bad credit":       func(r map[string]any) { rows(r, "ordinary")[0].(map[string]any)["credit"] = "1.5" },
		"a bad kind":         func(r map[string]any) { r["awards"].([]any)[0].(map[string]any)["kind"] = "bank" },
		"a bad claim": func(r map[string]any) {
			r["awards"].([]any)[0].(map[string]any)["claimants"].([]any)[0].(map[string]any)["claim"] = "maybe"
		},
		"a position of zero":     func(r map[string]any) { rows(r, "ordinary")[0].(map[string]any)["position"] = 0 },
		"awards total too small": func(r map[string]any) { r["awards_total"] = 1 },
		"a season with no name":  func(r map[string]any) { r["season"] = map[string]any{"name": ""} },
		"too many awards": func(r map[string]any) {
			list := make([]any, 0, 601)
			for i := 0; i < 601; i++ {
				list = append(list, map[string]any{"id": i + 1, "at": 1, "raid": "R", "boss": "B", "item_name": "I", "winner": "", "kind": "free", "n": 0, "reason": "", "claimants": []any{}})
			}
			r["awards"] = list
			r["awards_total"] = 601
		},
	}
	for name, edit := range bad {
		if _, _, err := Render(sample(edit), time.Unix(1795651200, 0)); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	for _, raw := range []string{"", "[]", "{", `{"schema":1} {"schema":1}`} {
		if _, _, err := Render([]byte(raw), time.Unix(1795651200, 0)); err == nil {
			t.Errorf("%q was accepted", raw)
		}
	}
}

func TestRenderTurnsControlCharactersIntoSpaces(t *testing.T) {
	raw := sample(func(r map[string]any) {
		r["awards"].([]any)[0].(map[string]any)["raid"] = "Onyx\nKarazhan\x00"
		r["season"] = map[string]any{"name": "Season\t1"}
	})
	_, file, err := Render(raw, time.Unix(1795651200, 0))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(file), `["raid"] = "Onyx Karazhan "`) || !strings.Contains(string(file), `["name"] = "Season 1"`) {
		t.Fatalf("a control character was not turned into a space:\n%s", file)
	}
}

func TestFileReadersGiveNothingForAFileOfAnotherShape(t *testing.T) {
	if FileRevision([]byte("TigerQuartermasterLedgerData = {}\n")) != "" || !FileGeneratedAt([]byte("x")).IsZero() {
		t.Fatal("a file with no revision or time stamp read as one that has")
	}
}

// goldenReply is the reply that addon/test/fixtures/LedgerData.sample.lua comes from. The addon tests load that file, so
// the writer here and the pages of the addon stay in step. Set UPDATE_GOLDEN=1 to write the file again.
func TestTheSampleFileOfTheAddonTestsIsWhatTheWriterGives(t *testing.T) {
	_, file, err := Render(sample(nil), time.Unix(1795651200, 0))
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "..", "..", "addon", "test", "fixtures", "LedgerData.sample.lua")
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

func TestRenderShowsChainAndHistoricalAssignmentKinds(t *testing.T) {
	_, file, err := Render(sample(func(reply map[string]any) {
		awards := reply["awards"].([]any)
		awards[0].(map[string]any)["kind"] = "chain"
		awards[1].(map[string]any)["kind"] = "assigned"
	}), time.Unix(1795651200, 0))
	if err != nil {
		t.Fatal(err)
	}
	for _, kind := range []string{`["kind"] = "chain"`, `["kind"] = "assigned"`} {
		if !strings.Contains(string(file), kind) {
			t.Errorf("award kind is missing: %s", kind)
		}
	}
}
