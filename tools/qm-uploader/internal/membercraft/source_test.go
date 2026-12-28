package membercraft

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"testing"

	"tigerteam.gg/qm-uploader/internal/api"
)

const saved = `TigerQuartermasterDB = {
  ["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = { ["alder-forever"] = true } },
  ["crafts"] = {
    ["pending"] = { ["private"] = "PENDING SECRET" },
    ["guilds"] = {
      ["forever:tiger team"] = { ["alder-forever"] = {
        ["tailoring"] = {
          ["book"] = {
            ["character"] = "Alder-Forever", ["op"] = "book", ["profession"] = "tailoring",
            ["scanned_at"] = 1795651201, ["hash"] = "11111111", ["source"] = "self",
            ["payload_bytes"] = 123, ["recipes"] = { { ["recipe_name"] = "Bag & Cloth", ["item_id"] = 14046, ["private"] = "LOCAL" } },
          },
          ["rank"] = {
            ["character"] = "Alder-Forever", ["op"] = "rank", ["profession"] = "tailoring",
            ["scanned_at"] = 1795651200, ["hash"] = "22222222", ["source"] = "self",
            ["skill"] = 0, ["max_skill"] = 300,
          },
        },
        ["cooking"] = {
          ["book"] = {
            ["character"] = "Alder-Forever", ["op"] = "book", ["profession"] = "cooking",
            ["scanned_at"] = 1795651201, ["hash"] = "33333333", ["source"] = "self", ["recipes"] = {},
          },
        },
        ["alchemy"] = {
          ["rank"] = { ["character"] = "Alder-Elsewhere", ["source"] = "self", ["profession"] = "alchemy",
            ["op"] = "rank", ["scanned_at"] = 1795651201, ["hash"] = "44444444", ["skill"] = 1, ["max_skill"] = 2 },
        },
        ["mining"] = {
          ["rank"] = { ["character"] = "Alder-Forever", ["source"] = "download", ["profession"] = "mining",
            ["op"] = "rank", ["scanned_at"] = 1795651201, ["hash"] = "55555555", ["skill"] = 1, ["max_skill"] = 2 },
        },
      }, ["foreign-forever"] = { ["tailoring"] = "FOREIGN SECRET" } },
      ["elsewhere:tiger team"] = { ["alder-forever"] = {["tailoring"] = "WRONG REALM"} },
      ["forever:other guild"] = { ["alder-forever"] = {["tailoring"] = "WRONG GUILD"} },
    },
    ["own"] = { ["alder-forever"] = {
      ["scans"] = { ["alder-forever"] = { ["tailoring"] = "PRIVATE HISTORY" } },
      ["shared"] = {
        ["forever:tiger team"] = { ["cooking"] = 1795651201, ["tailoring"] = 1795651201,
          ["alchemy"] = 1795651201, ["mining"] = 1795651201 },
        ["elsewhere:tiger team"] = {["tailoring"] = 1795651260},
        ["forever:other guild"] = {["tailoring"] = 1795651260},
      },
      ["withdrawals"] = { ["forever:tiger team"] = { ["tailoring"] = {
        ["character"] = "Alder-Forever", ["op"] = "remove", ["profession"] = "tailoring",
        ["scanned_at"] = 1795651200, ["hash"] = "66666666",
      } } },
      ["share_crafts"] = true,
    } },
    ["v"] = 1,
  },
  ["outbox"] = { "RAID SECRET" },
  ["install_id"] = "member-test-install",
}`

func TestReadUsesOnlyAdmittedSharedSlots(t *testing.T) {
	source, err := Read([]byte(saved))
	if err != nil {
		t.Fatal(err)
	}
	wire := map[string]string{}
	for _, operation := range source.Observations {
		wire[operation.Profession+"/"+operation.Op] = string(operation.Raw)
	}
	want := map[string]string{
		"tailoring/remove": `{"op":"remove","character":"Alder","profession":"tailoring","scanned_at":1795651200,"hash":"66666666"}`,
		"tailoring/book":   `{"op":"book","character":"Alder","profession":"tailoring","scanned_at":1795651201,"hash":"11111111","recipes":[{"recipe_name":"Bag \u0026 Cloth","item_id":14046}]}`,
		"cooking/book":     `{"op":"book","character":"Alder","profession":"cooking","scanned_at":1795651201,"hash":"33333333","recipes":[]}`,
	}
	if len(wire) != len(want) || source.InstallID != "member-test-install" {
		t.Fatalf("unexpected observations: %v", wire)
	}
	for slot, expected := range want {
		if wire[slot] != expected {
			t.Errorf("%s sent %s, want %s", slot, wire[slot], expected)
		}
	}
}

func TestReadAllowsWithdrawalsWithoutLiteralConsent(t *testing.T) {
	for _, consent := range []string{`["share_crafts"] = false,`, `["share_crafts"] = "true",`, "", `["share_crafts"] = {},`} {
		source, err := Read([]byte(strings.Replace(saved, `["share_crafts"] = true,`, consent, 1)))
		if err != nil || len(source.Observations) != 1 || source.Observations[0].Op != "remove" {
			t.Fatalf("consent %q got %v, %v", consent, source.Observations, err)
		}
	}
}

func TestReadRejectsTornOrExecutableSave(t *testing.T) {
	for _, input := range []string{
		saved[:len(saved)-1],
		strings.Replace(saved, `"PRIVATE HISTORY"`, `open_private_file()`, 1),
		strings.Replace(saved, `["share_crafts"] = true,`, `["share_crafts"] = true, ["share_crafts"] = nil,`, 1),
	} {
		if _, err := Read([]byte(input)); err == nil {
			t.Fatal("accepted an invalid SavedVariables file")
		}
	}
}

func TestRenderChecksDownloadLimitsAndShape(t *testing.T) {
	for _, input := range []string{
		`{"v":1,"complete":true,"dictionary":null,"rows":[]}`,
		`{"v":1,"complete":true,"dictionary":[["x","",0,0,""]],"rows":[["A","cooking",0,0,0,"",1795651200,"11111111",0,"2"]]}`,
		`{"v":1,"complete":true,"dictionary":[],"rows":[["A","cooking",0,0,0,"",1795651200,"11111111",0,"-"]]}`,
		`{"v":1,"complete":true,"dictionary":[],"rows":[["A","cooking",1,10,1795651200,"11111111",0,"",0,"-"]]}`,
		`{"v":1,"complete":true,"dictionary":[],"rows":[],"private":"unexpected"}`,
		strings.Repeat(" ", 256<<10) + `{"v":1,"complete":true,"dictionary":[],"rows":[]}`,
	} {
		if _, err := Render(json.RawMessage(input)); err == nil {
			t.Fatal("accepted invalid craft download")
		}
	}
	text, err := Render(json.RawMessage(`{"v":1,"complete":true,"dictionary":[],"rows":[]}`))
	if err != nil || !strings.HasPrefix(string(text), "TigerQuartermasterCraftsData = {") || !strings.Contains(string(text), "Tiger Team") {
		t.Fatalf("empty snapshot: %s %v", text, err)
	}
}

func TestRenderAcceptsNearLimitBookWithLongerCanonicalName(t *testing.T) {
	recipes := make([]recipe, 0, 750)
	dict := make([][]any, 0, 750)
	refs := make([]string, 0, 750)
	for i := 1; i <= 750; i++ {
		name := fmt.Sprintf("Recipe-%04d-%s", i, strings.Repeat("a", 85))
		r := recipe{Name: name, RecipeID: int64(i)}
		next := append(recipes, r)
		wire := operation{Op: "book", Character: "Alder", Profession: "tailoring", At: 1795651200, Hash: "00000000", Recipes: &next}
		body, err := json.Marshal(wire)
		if err != nil {
			t.Fatal(err)
		}
		if len(body) > api.MaxCraftOperation {
			break
		}
		recipes = next
		dict = append(dict, []any{r.Name, "", 0, r.RecipeID, ""})
		refs = append(refs, strconv.FormatInt(int64(len(dict)), 36))
	}
	hash := observationHash("book", "tailoring", "", recipes)
	payload, err := json.Marshal(map[string]any{
		"v":          1,
		"complete":   true,
		"dictionary": dict,
		"rows":       [][]any{{"Alder Stone Long Canonical Name", "tailoring", 0, 0, 0, "", 1795651200, hash, 0, strings.Join(refs, ",")}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Render(payload); err != nil {
		t.Fatalf("rejected valid near-96KiB book with longer canonical name: %v", err)
	}
}

func TestReadIncludesReplayedSelfRemovalNewerThanSharedTimestamp(t *testing.T) {
	hash := observationHash("remove", "tailoring", "", nil)
	replayed := fmt.Sprintf(`TigerQuartermasterDB = {
  `+validGuildSync+`
  ["install_id"] = "install-1234567890",
  ["crafts"] = {
    ["v"] = 1,
    ["own"] = {
      ["alder-forever"] = {
        ["share_crafts"] = true,
        ["shared"] = { ["forever:tiger team"] = { ["tailoring"] = 1795651200 } },
      },
    },
    ["guilds"] = {
      ["forever:tiger team"] = {
        ["alder-forever"] = {
          ["tailoring"] = {
            ["remove"] = {
              ["character"] = "Alder-Forever", ["op"] = "remove", ["profession"] = "tailoring",
              ["scanned_at"] = 1795651300, ["hash"] = %q, ["source"] = "self",
            },
          },
        },
      },
    },
  },
}`, hash)
	snap, err := Read([]byte(replayed))
	if err != nil {
		t.Fatal(err)
	}
	if len(snap.Observations) != 1 || snap.Observations[0].Op != "remove" || snap.Observations[0].At != 1795651300 {
		t.Fatalf("missed replayed self removal: %+v", snap.Observations)
	}
}

// The reagents of crafts.reagents ride along with each recipe of a shared book that has a recipe ID. Bad rows are left out.
func TestReadAddsRecipeReagentsToTheBook(t *testing.T) {
	withReagents := strings.Replace(saved, `["recipes"] = { { ["recipe_name"] = "Bag & Cloth", ["item_id"] = 14046, ["private"] = "LOCAL" } },`,
		`["recipes"] = { { ["recipe_name"] = "Bag & Cloth", ["item_id"] = 14046, ["recipe_id"] = 18405 }, { ["recipe_name"] = "Bolt", ["recipe_id"] = 3865 }, { ["recipe_name"] = "Shirt", ["recipe_id"] = 2385 } },`, 1)
	withReagents = strings.Replace(withReagents, `["pending"] = { ["private"] = "PENDING SECRET" },`, `["pending"] = { ["private"] = "PENDING SECRET" },
    ["reagents"] = {
      [18405] = { { ["item_id"] = 14048, ["name"] = "Bolt of Runecloth", ["count"] = 12 }, { ["name"] = "Rune Thread", ["count"] = 2, ["icon"] = 1 } },
      [3865] = { { ["name"] = "Too Many", ["count"] = 101 } },
      [2385] = { { ["name"] = "Bad|cName", ["count"] = 1 } },
    },`, 1)
	source, err := Read([]byte(withReagents))
	if err != nil {
		t.Fatal(err)
	}
	for _, operation := range source.Observations {
		if operation.Profession != "tailoring" || operation.Op != "book" {
			continue
		}
		want := `{"op":"book","character":"Alder","profession":"tailoring","scanned_at":1795651201,"hash":"11111111","recipes":[` +
			`{"recipe_name":"Bag \u0026 Cloth","item_id":14046,"recipe_id":18405,"reagents":[{"item_id":14048,"name":"Bolt of Runecloth","count":12},{"name":"Rune Thread","count":2}]},` +
			`{"recipe_name":"Bolt","recipe_id":3865},{"recipe_name":"Shirt","recipe_id":2385}]}`
		if string(operation.Raw) != want {
			t.Fatalf("book sent %s, want %s", operation.Raw, want)
		}
		return
	}
	t.Fatal("no tailoring book")
}

// A book that is too large with reagents is sent without them, so the 96 KiB operation limit stays.
func TestReadDropsReagentsWhenTheBookWouldPassTheLimit(t *testing.T) {
	var recipes, reagents strings.Builder
	long := strings.Repeat("r", 110)
	for i := 1; i <= 600; i++ {
		fmt.Fprintf(&recipes, `{ ["recipe_name"] = "Recipe %d %s", ["recipe_id"] = %d }, `, i, strings.Repeat("x", 60), i)
		fmt.Fprintf(&reagents, `[%d] = { { ["name"] = "%s 1", ["count"] = 5 }, { ["name"] = "%s 2", ["count"] = 5 } }, `, i, long, long)
	}
	big := strings.Replace(saved, `["recipes"] = { { ["recipe_name"] = "Bag & Cloth", ["item_id"] = 14046, ["private"] = "LOCAL" } },`, `["recipes"] = { `+recipes.String()+`},`, 1)
	big = strings.Replace(big, `["pending"] = { ["private"] = "PENDING SECRET" },`, `["pending"] = { ["private"] = "PENDING SECRET" }, ["reagents"] = { `+reagents.String()+`},`, 1)
	source, err := Read([]byte(big))
	if err != nil {
		t.Fatal(err)
	}
	for _, operation := range source.Observations {
		if operation.Profession == "tailoring" && operation.Op == "book" {
			if operation.Problem != "" || len(operation.Raw) > api.MaxCraftOperation || strings.Contains(string(operation.Raw), "reagents") {
				t.Fatalf("problem %q, %d bytes, reagents kept: %v", operation.Problem, len(operation.Raw), strings.Contains(string(operation.Raw), "reagents"))
			}
			return
		}
	}
	t.Fatal("no tailoring book")
}
