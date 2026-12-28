package ledgerdata

import (
	"bytes"
	"encoding/json"
	"math/big"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

var reviewStamp = time.Unix(1795651200, 0)

func checkLedgerInLua(t *testing.T, raw []byte, checks string, args ...string) {
	t.Helper()
	lua, err := exec.LookPath("lua")
	if err != nil {
		t.Skip("Lua is available in the project Nix shell")
	}
	_, file, err := Render(raw, reviewStamp)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	data := filepath.Join(dir, File)
	if err := os.WriteFile(data, file, 0o600); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(dir, "check.lua")
	harness := `
local Ledger = dofile(arg[1])
dofile(arg[2])
local raw = TigerQuartermasterLedgerData
local model = Ledger.load(raw)
`
	if err := os.WriteFile(script, []byte(harness+checks), 0o600); err != nil {
		t.Fatal(err)
	}
	// The addon files load each other by a path from the repository root.
	command := exec.Command(lua, append([]string{script, "addon/TigerQuartermaster/Ledger.lua", data}, args...)...)
	command.Dir = filepath.Join("..", "..", "..", "..")
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("Lua check failed: %v\n%s", err, output)
	}
}

func TestReviewLedgerRoundTrip(t *testing.T) {
	rng := rand.New(rand.NewSource(1795651200))
	alphabet := []rune("Aé界🙂\"\\]]|z")
	var fixture []any
	const firstID = int64(123456789012345678)
	var names []string
	for i := 1; i <= 32; i++ {
		name := "A"
		for j := 0; j < 10; j++ {
			name += string(alphabet[rng.Intn(len(alphabet))])
		}
		name = strings.ReplaceAll(name, "|", "||")
		names = append(names, name)
		id := strconv.FormatInt(firstID+int64(i-1), 10)
		row := rowOf(id, i, name, "+1/3", 0.33, 33-i, i-1, i%2 == 0, i%2 != 0)
		if i%2 != 0 {
			row["class"] = nil
		}
		fixture = append(fixture, row)
	}
	raw := sample(func(r map[string]any) {
		r["you"] = "123456789012345678"
		for _, name := range []string{"ordinary", "prized", "offspec"} {
			r["ledgers"].(map[string]any)[name] = fixture
		}
		awards := r["awards"].([]any)
		free := awards[1].(map[string]any)
		free["winner"] = "Solwyn"
		first := awards[0].(map[string]any)
		first["winner_id"] = r["you"]
		first["claimants"].([]any)[0].(map[string]any)["member_id"] = r["you"]
	})
	checkLedgerInLua(t, raw, `
assert(raw.schema == 1 and model.state == "ready")
assert(model.generated_at == 1795651200 and model.prized_items == 3)
assert(model.season.name == "Season 1" and model.you == "123456789012345678")
for _, name in ipairs({"ordinary", "prized", "offspec"}) do
    local rows = model.ledgers[name].rows
    assert(#rows == 32)
    assert(model.own[name].name == arg[3])
    for rank, row in ipairs(rows) do
        local i = rank
        if name == "prized" then
            if rank <= 16 then i = rank * 2 else i = (rank - 16) * 2 - 1 end
        end
        assert(row.name == arg[i + 2], name .. " name at position " .. i)
        assert(row.display_name == arg[i + 2] .. " Display")
        assert(row.member_id == raw.ledgers[name][i].member_id and row.position == i and row.rank == rank)
        assert(row.credit == "+1/3" and row.credit_dec == 0.33)
        assert(row.turn == 33 - i and row.wins == i - 1)
        assert(row.qualified == (i % 2 == 0) and row.new == (i % 2 ~= 0))
        if i % 2 == 0 then assert(row.class == "WARRIOR") else assert(row.class == nil) end
    end
end
assert(#model.awards == 2 and model.awards_total == 2)
local award = model.awards[1]
assert(award.id == "4" and award.at == 1795651200 and award.raid == "Karazhan")
assert(award.boss == 'Prince "Malchezaar"' and award.item_id == 28770 and award.quality == 4)
assert(award.item_name == "Gloves of the Fallen Champion")
assert(award.winner_id == model.you and award.winner == "Brackenfoot" and award.winner_class == "WARRIOR")
assert(award.kind == "prized" and award.ledger == "prized" and award.group == "qualified main")
assert(award.n == 2 and award.change == "-1/2" and award.change_dec == -0.5)
assert(award.reason == "Wins: highest credit.")
assert(#award.claimants == 2)
local first, second = award.claimants[1], award.claimants[2]
assert(first.member_id == model.you and first.name == "Brackenfoot" and first.claim == "main" and first.in_group)
assert(first.credit_before == "+1" and first.turn_before == 2 and first.reason == award.reason)
assert(second.member_id == "m3" and second.name == "Pipe || Name" and second.claim == "main" and not second.in_group)
assert(second.credit_before == nil and second.turn_before == nil and second.reason == "Recruit: a qualified member claimed.")
local free = model.awards[2]
assert(free.id == "3" and free.item_id == nil and free.winner_id == nil and free.ledger == nil)
assert(free.group == nil and free.change == nil and free.change_dec == nil and #free.claimants == 0)
`, names...)
}

func TestReviewLedgerFractionFromNormalContests(t *testing.T) {
	sum := new(big.Rat)
	sizes := []int64{7, 11, 13, 17, 19, 23, 29, 31}
	for i, size := range sizes {
		sum.Add(sum, big.NewRat(1, size))
		if i%3 == 2 {
			sum.Sub(sum, big.NewRat(1, 1))
		}
	}
	exact := sum.RatString()
	decimal := -1.47
	raw := sample(func(r map[string]any) {
		row := r["ledgers"].(map[string]any)["ordinary"].([]any)[0].(map[string]any)
		row["credit"], row["credit_dec"] = exact, decimal
	})
	if _, _, err := Render(raw, reviewStamp); err != nil {
		t.Fatalf("the whole snapshot rejected credit %s from contest sizes %v: %v", exact, sizes, err)
	}
}

func TestReviewLedgerHandlesFullAwardPage(t *testing.T) {
	for _, count := range []int{25, 40} {
		t.Run(strconv.Itoa(count)+" claimants", func(t *testing.T) {
			raw := sample(func(r map[string]any) {
				claimants := make([]any, count)
				for i := range claimants {
					claimants[i] = map[string]any{
						"member_id": strconv.FormatInt(123456789012345678+int64(i), 10), "name": "Fixture Raider",
						"claim": "main", "in_group": true, "credit_before": "+1/3", "turn_before": i + 1,
						"reason": "Equal credit, later turn.",
					}
				}
				awards := make([]any, 500)
				for i := range awards {
					awards[i] = map[string]any{
						"id": 500 - i, "at": 1795651200, "raid": "Onyx Raid", "boss": "Fixture Boss",
						"item_id": 28770, "item_name": "Gloves of the Fallen Champion", "quality": 4,
						"winner_id": "123456789012345678", "winner": "Fixture Raider", "winner_class": "warrior",
						"kind": "need", "ledger": "ordinary", "group": "main", "n": count,
						"change": "-24/25", "change_dec": -0.96, "reason": "Wins: equal credit, earlier turn.", "claimants": claimants,
					}
				}
				r["awards"], r["awards_total"] = awards, len(awards)
			})
			if _, _, err := Render(raw, reviewStamp); err != nil {
				t.Fatalf("500 awards with %d claimants each, %d JSON bytes: %v", count, len(raw), err)
			}
		})
	}
}

func TestReviewLedgerWireTypes(t *testing.T) {
	base := sample(nil)
	cases := []struct{ name, old, value string }{
		{"decimal as text", `"credit_dec":0.33`, `"credit_dec":"0.33"`},
		{"null decimal", `"credit_dec":0.33`, `"credit_dec":null`},
		{"missing qualification", `,"qualified":true`, ""},
		{"overflow", `"credit_dec":0.33`, `"credit_dec":1e9999`},
		{"invalid UTF-8", "Brackenfoot", "Bracken\xfffoot"},
		{"incomplete JSON", `"schema":1`, `"schema":`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			input := bytes.Replace(base, []byte(tc.old), []byte(tc.value), 1)
			if bytes.Equal(input, base) {
				t.Fatal("test did not change the reply")
			}
			if _, _, err := Render(input, reviewStamp); err == nil {
				t.Fatal("the writer accepted an invalid reply")
			}
		})
	}
}

func TestReviewLedgerTextAndListLimits(t *testing.T) {
	t.Run("empty season", func(t *testing.T) {
		raw := sample(func(r map[string]any) {
			r["you"], r["season"], r["awards"], r["awards_total"] = nil, nil, []any{}, 0
			r["ledgers"] = map[string]any{"ordinary": []any{}, "prized": []any{}, "offspec": []any{}}
		})
		checkLedgerInLua(t, raw, `
assert(raw.you == nil and raw.season == nil)
assert(#raw.ledgers.ordinary == 0 and #raw.ledgers.prized == 0 and #raw.ledgers.offspec == 0)
assert(model.state == "no_season" and #model.awards == 0 and model.awards_total == 0)
`)
	})
	for _, value := range []string{"A|B", strings.Repeat("界", 1_000)} {
		t.Run("invalid season text", func(t *testing.T) {
			raw := sample(func(r map[string]any) { r["season"] = map[string]any{"name": value} })
			if _, _, err := Render(raw, reviewStamp); err == nil {
				t.Fatal("the writer accepted invalid season text")
			}
		})
	}
	t.Run("row limit", func(t *testing.T) {
		for _, count := range []int{500, 501} {
			raw := sample(func(r map[string]any) {
				list := make([]any, count)
				for i := range list {
					list[i] = rowOf("member", 1, "Name", "0", 0, 1, 0, true, false)
				}
				r["ledgers"].(map[string]any)["ordinary"] = list
			})
			if _, _, err := Render(raw, reviewStamp); (err == nil) != (count == 500) {
				t.Errorf("%d rows: %v", count, err)
			}
		}
	})
}

func TestReviewLedgerHistoryFields(t *testing.T) {
	t.Run("winner class", func(t *testing.T) {
		checkLedgerInLua(t, sample(nil), `
local award = model.awards[1]
assert(award.winner_class == "WARRIOR")
local winner = Ledger.drawer(award).rows[1]
assert(winner.winner and winner.class == award.winner_class, "winner class lost in drawer")
`)
	})
	t.Run("item quality", func(t *testing.T) {
		f := sample(func(r map[string]any) { r["awards"].([]any)[0].(map[string]any)["quality"] = 6 })
		checkLedgerInLua(t, f, `
assert(raw.awards[1].quality == 6)
assert(model.awards[1].quality == 6, "quality changed to " .. model.awards[1].quality)
`)
	})
	t.Run("season name", func(t *testing.T) {
		name := strings.Repeat("界", 17)
		f := sample(func(r map[string]any) { r["season"] = map[string]any{"name": name} })
		checkLedgerInLua(t, f, `
assert(raw.season.name == arg[3])
assert(model.season.name == arg[3], "season name lost its last character")
`, name)
	})
	t.Run("missing winner name", func(t *testing.T) {
		f := sample(func(r map[string]any) {
			r["awards"].([]any)[0].(map[string]any)["winner"] = ""
		})
		checkLedgerInLua(t, f, `
assert(raw.awards[1].winner_id == "m1")
assert(#model.awards == 1, "a named item with a winner ID disappeared from History")
`)
	})
}

func TestReviewLedgerKeepsAwardFromMultilineRaidTitle(t *testing.T) {
	raw := sample(func(r map[string]any) {
		r["awards"].([]any)[0].(map[string]any)["raid"] = "Onyx\nKarazhan"
	})
	checkLedgerInLua(t, raw, `
assert(model.awards[1].id == "4")
`)
}

func TestReviewLedgerDoesNotRejectEquivalentJSONWhitespace(t *testing.T) {
	raw := sample(nil)
	var body bytes.Buffer
	if err := json.Indent(&body, raw, "", "  "); err != nil {
		t.Fatal(err)
	}
	_, original, err := Render(raw, reviewStamp)
	if err != nil {
		t.Fatal(err)
	}
	_, formatted, err := Render(body.Bytes(), reviewStamp)
	if err != nil || !bytes.Equal(original, formatted) {
		t.Fatalf("formatting changed the file: %v", err)
	}
}
