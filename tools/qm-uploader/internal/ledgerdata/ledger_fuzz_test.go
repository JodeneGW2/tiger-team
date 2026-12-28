package ledgerdata_test

import (
	"bytes"
	"context"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/ledgerdata"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/syncer"
	"tigerteam.gg/qm-uploader/internal/wow"
)

var fuzzRevision = "l1-" + strings.Repeat("a", 64)

func fuzzRow(id, name string) map[string]any {
	return map[string]any{"member_id": id, "position": 1, "name": name, "class": nil, "display_name": name, "credit": "+1/3", "credit_dec": 0.33, "turn": 1, "wins": 0, "qualified": true, "new": false}
}

func fuzzAward(id, at, item any, name, boss string) map[string]any {
	return map[string]any{
		"id": id, "at": at, "raid": "Karazhan\nPhase 1", "boss": boss, "item_id": item, "item_name": name, "quality": nil, "winner_id": "m1", "winner": name,
		"winner_class": nil, "kind": "need", "ledger": "ordinary", "group": nil, "n": 1, "change": nil, "change_dec": nil, "reason": `He said "no" \ and left.`,
		"claimants": []any{map[string]any{"member_id": "m1", "name": name, "claim": "main", "in_group": true, "credit_before": nil, "turn_before": nil, "reason": "||"}},
	}
}

func fuzzReply(names []string, awards []any, season any) []byte {
	rows := []any{}
	for i, name := range names {
		rows = append(rows, fuzzRow("m"+string(rune('1'+i)), name))
	}
	raw, _ := json.Marshal(map[string]any{
		"schema": 1, "revision": fuzzRevision, "you": nil, "season": season, "prized_items": 0,
		"ledgers": map[string]any{"ordinary": rows, "prized": []any{}, "offspec": []any{}}, "awards": awards, "awards_total": len(awards),
	})
	return raw
}

func fuzzSeeds() [][]byte {
	season := map[string]any{"name": "Season 日本語"}
	seeds := [][]byte{
		fuzzReply([]string{"Brackenfoot"}, []any{fuzzAward(1, 1795651200, 28770, "Gloves", "Moroes")}, season),
		fuzzReply([]string{"Zoë Müller", "日本語の名前", "Emoji 😀 Name", "é combining", "Pipe || Name"}, []any{}, season),
		fuzzReply([]string{`Quote "q" and back\slash`, "Line\nbreak\ttab"}, []any{fuzzAward(2, 1, nil, `Ring of "Doom"`, "Prince \\ Malchezaar")}, nil),
		fuzzReply([]string{}, []any{}, nil),
		fuzzReply([]string{"A"}, []any{fuzzAward(9007199254740991, 9007199254740991, 9007199254740991, "Max exact", "B")}, season),
		fuzzReply([]string{"A"}, []any{fuzzAward(9007199254740992, 9007199254740992, 9007199254740992, "Edge", "B")}, season),
		fuzzReply([]string{"A"}, []any{fuzzAward(9007199254740993, 1, 1, "One past 2^53", "B")}, season),
		fuzzReply([]string{"A"}, []any{fuzzAward(1, 9007199254740993, 1, "Late time", "B")}, season),
		fuzzReply([]string{"A"}, []any{fuzzAward(1, 1, 9007199254740993, "Late item", "B")}, season),
		fuzzReply([]string{"A"}, []any{fuzzAward(9223372036854775807, 1, 1, "Max int64", "B")}, season),
		fuzzReply([]string{"A"}, []any{fuzzAward(-1, 1, 1, "Negative", "B")}, season),
		fuzzReply([]string{"Bad |cffff0000Name"}, []any{}, season),
		fuzzReply([]string{"Bad |Hitem:1|h"}, []any{}, season),
		[]byte(`{"schema":1,"revision":"` + fuzzRevision + `","ledgers":{"ordinary":[{"member_id":"m1","position":1,"name":"N","display_name":"N","credit":"0","credit_dec":1e999,"turn":1,"wins":0,"qualified":true,"new":false}],"prized":[],"offspec":[]},"awards":[],"awards_total":0}`),
		[]byte(`{"schema":1,"revision":"` + fuzzRevision + `","ledgers":{"ordinary":null,"prized":[],"offspec":[]},"awards":[],"awards_total":0}`),
		[]byte("{\"schema\":1,\"revision\":\"" + fuzzRevision + "\",\"season\":{\"name\":\"bad \xff utf8\"}"),
		[]byte(`{"schema":1`),
		[]byte(`null`),
		[]byte(``),
	}
	return seeds
}

// exact is the number that a JSON text holds, as a whole number. ok is false when it is not whole.
func exact(n json.Number) (*big.Int, bool) {
	v, ok := new(big.Int).SetString(n.String(), 10)
	return v, ok
}

func clean(text string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, text)
}

// FuzzLedgerReplyToLua sends each input as the server reply through the real writer. The seeds run in every `go test`.
// A reply that the writer rejects leaves the old file as it was. A reply that it accepts gives Lua that the loader of
// the uploader reads back, with the same text (a control character is a space) and the same ids.
func FuzzLedgerReplyToLua(f *testing.F) {
	var mu sync.Mutex
	var body []byte

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(body)
	}))
	f.Cleanup(srv.Close)

	for _, seed := range fuzzSeeds() {
		f.Add(seed)
	}

	old := []byte("TigerQuartermasterLedgerData = {\n  [\"generated_at\"] = 1,\n  [\"revision\"] = \"l1-" + strings.Repeat("0", 64) + "\",\n}\n")
	now := time.Unix(1795651200, 0)

	f.Fuzz(func(t *testing.T, raw []byte) {
		mu.Lock()
		body = raw
		mu.Unlock()

		client := filepath.Join(t.TempDir(), "_classic_[beta]_")
		file := filepath.Join(wow.AddonDir(client), ledgerdata.File)

		if err := os.MkdirAll(wow.AddonDir(client), 0o755); err != nil {
			t.Fatal(err)
		}

		if err := os.WriteFile(file, old, 0o644); err != nil {
			t.Fatal(err)
		}

		c, err := api.New(srv.URL, strings.Repeat("a", 64), "test")
		if err != nil {
			t.Fatal(err)
		}

		syncErr := syncer.SyncLedger(context.Background(), c, []string{client}, now)
		got, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}

		if syncErr != nil {
			if !bytes.Equal(got, old) {
				t.Fatalf("a rejected reply (%v) changed the old file:\n%s", syncErr, got)
			}

			return
		}

		if !lua.Whole(got) || !utf8.Valid(got) || ledgerdata.FileRevision(got) != fuzzRevision {
			t.Fatalf("the file is not whole:\n%s", got)
		}

		for _, b := range got {
			if b < 0x20 && b != '\n' {
				t.Fatalf("the file holds the control byte %#x", b)
			}
		}

		parsed, err := lua.Parse(got)
		if err != nil {
			t.Fatalf("the loader cannot read the file: %v\n%s", err, got)
		}

		value, err := lua.ToJSON(parsed[ledgerdata.Assignment])
		if err != nil {
			t.Fatal(err)
		}

		var in map[string]any
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()

		if err := decoder.Decode(&in); err != nil {
			t.Fatalf("the writer accepted what JSON refuses: %v", err)
		}

		checkLedgerFile(t, in, value.(map[string]any))
	})
}

func checkLedgerFile(t *testing.T, in, out map[string]any) {
	t.Helper()

	same := func(path, want, got any) {
		t.Helper()

		switch w := want.(type) {
		case string:
			if got != clean(w) {
				t.Fatalf("%s: text %q came back as %q", path, w, got)
			}
		case json.Number:
			n, ok := exact(w)
			g, gok := got.(json.Number)
			gn, gnok := exact(g)

			if !ok || !gok || !gnok || n.Cmp(gn) != 0 || n.CmpAbs(big.NewInt(1<<53)) > 0 {
				t.Fatalf("%s: number %v came back as %v", path, want, got)
			}
		}
	}

	ledgers, _ := in["ledgers"].(map[string]any)
	outLedgers, _ := out["ledgers"].(map[string]any)

	for name, list := range ledgers {
		rows, _ := list.([]any)
		outRows, _ := outLedgers[name].([]any)

		if len(rows) != len(outRows) {
			t.Fatalf("ledger %s has %d rows, the file has %d", name, len(rows), len(outRows))
		}

		for i := range rows {
			row, _ := rows[i].(map[string]any)
			outRow, _ := outRows[i].(map[string]any)

			for _, key := range []string{"member_id", "name", "display_name"} {
				if _, found := row[key]; found {
					same(name+"."+key, row[key], outRow[key])
				}
			}
		}
	}

	awards, _ := in["awards"].([]any)
	outAwards, _ := out["awards"].([]any)

	if len(awards) != len(outAwards) {
		t.Fatalf("%d awards became %d", len(awards), len(outAwards))
	}

	for i := range awards {
		award, _ := awards[i].(map[string]any)
		outAward, _ := outAwards[i].(map[string]any)

		for _, key := range []string{"id", "at", "item_id", "raid", "boss", "item_name", "winner", "winner_id", "reason"} {
			if value, found := award[key]; found && value != nil {
				same("award."+key, value, outAward[key])
			}
		}

		claimants, _ := award["claimants"].([]any)
		outClaimants, _ := outAward["claimants"].([]any)

		if len(claimants) != len(outClaimants) {
			t.Fatalf("%d claimants became %d", len(claimants), len(outClaimants))
		}

		for j := range claimants {
			k, _ := claimants[j].(map[string]any)
			outK, _ := outClaimants[j].(map[string]any)

			for _, key := range []string{"member_id", "name", "reason"} {
				if value, found := k[key]; found {
					same("claimant."+key, value, outK[key])
				}
			}
		}
	}

	if season, ok := in["season"].(map[string]any); ok {
		outSeason, _ := out["season"].(map[string]any)
		same("season.name", season["name"], outSeason["name"])
	}
}

// The seeds must hold both kinds of input, or the fuzz test above would check nothing.
func TestLedgerFuzzSeedsHoldAcceptedAndRejectedInput(t *testing.T) {
	accepted := map[int]bool{0: true, 1: true, 2: true, 3: true, 4: true, 5: true}

	for i, seed := range fuzzSeeds() {
		_, _, err := ledgerdata.Render(seed, time.Unix(1795651200, 0))

		if accepted[i] != (err == nil) {
			t.Errorf("seed %d: accepted %v, error %v", i, accepted[i], err)
		}
	}
}
