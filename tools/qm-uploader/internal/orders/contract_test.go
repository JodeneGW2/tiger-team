package orders

import (
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

// contract is the fixture that the Lua addon, the Go installer and the Worker
// read, each through its own real parser.
type contract struct {
	States       []string       `json:"states"`
	BadStates    []string       `json:"bad_states"`
	Materials    []string       `json:"materials"`
	BadMaterials []string       `json:"bad_materials"`
	Ops          []string       `json:"ops"`
	BadOps       []string       `json:"bad_ops"`
	Limits       map[string]int `json:"limits"`
	CreateSpecs  []struct {
		Name  string         `json:"name"`
		Spec  map[string]any `json:"spec"`
		Valid bool           `json:"valid"`
	} `json:"create_specs"`
	Commands []struct {
		Name    string         `json:"name"`
		Entry   map[string]any `json:"entry"`
		Problem string         `json:"problem"`
	} `json:"commands"`
}

const contractPath = "../../../../addon/test/fixtures/work-orders-contract.json"

func loadContract(t *testing.T) contract {
	t.Helper()
	raw, err := os.ReadFile(contractPath)
	if err != nil {
		t.Fatal(err)
	}
	var c contract
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	return c
}

// luaValue writes one JSON value as the Lua of a SavedVariables file. A null is
// not written: the field is absent.
func luaValue(value any) string {
	switch v := value.(type) {
	case string:
		return strconv.Quote(v)
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	case bool:
		return strconv.FormatBool(v)
	case map[string]any:
		keys := make([]string, 0, len(v))
		for key := range v {
			keys = append(keys, key)
		}
		sort.Strings(keys)
		var fields []string
		for _, key := range keys {
			if v[key] != nil {
				fields = append(fields, "["+strconv.Quote(key)+"]="+luaValue(v[key]))
			}
		}
		return "{" + strings.Join(fields, ",") + "}"
	}
	panic(fmt.Sprintf("a fixture value of type %T", value))
}

func TestContractLimitsAreTheLimitsOfTheInstaller(t *testing.T) {
	c := loadContract(t)
	for name, pair := range map[string][2]int{
		"quantity_max":  {c.Limits["quantity_max"], MaxQuantity},
		"note_bytes":    {c.Limits["note_bytes"], MaxNote},
		"recipe_bytes":  {c.Limits["recipe_bytes"], MaxRecipe},
		"name_bytes":    {c.Limits["name_bytes"], MaxName},
		"read_max":      {c.Limits["read_max"], MaxRead},
		"queue_window":  {c.Limits["queue_window"], MaxQueue},
		"queue_scanned": {c.Limits["queue_scanned"], maxScanned},
	} {
		if pair[0] != pair[1] {
			t.Errorf("%s: the contract says %d, the installer has %d", name, pair[0], pair[1])
		}
	}
}

func TestContractStatesAndMaterialsAreTheOnesTheInstallerAccepts(t *testing.T) {
	c := loadContract(t)
	at := time.Unix(1795651200, 0).UTC().Format(time.RFC3339)
	good := Order{
		ID: "wo_0123456789abcdef0123456789abcdef", State: "open", RequesterID: "123456789012345678",
		Profession: "alchemy", RecipeKey: "12345", RecipeName: "Flask", Quantity: 1, Materials: "have",
		CreatedAt: at, UpdatedAt: at, ExpiresAt: at,
	}
	for _, state := range c.States {
		order := good
		order.State = state
		if err := order.Validate(); err != nil {
			t.Errorf("state %q: %v", state, err)
		}
	}
	for _, state := range c.BadStates {
		order := good
		order.State = state
		if order.Validate() == nil {
			t.Errorf("state %q was accepted", state)
		}
	}
	for _, kind := range c.Materials {
		order := good
		order.Materials = kind
		if err := order.Validate(); err != nil {
			t.Errorf("materials %q: %v", kind, err)
		}
	}
	for _, kind := range c.BadMaterials {
		order := good
		order.Materials = kind
		if order.Validate() == nil {
			t.Errorf("materials %q was accepted", kind)
		}
	}
	if len(c.States) != len(states) {
		t.Errorf("the contract lists %d states, the installer knows %d", len(c.States), len(states))
	}
}

func TestContractOpsAreTheOnesTheInstallerSends(t *testing.T) {
	c := loadContract(t)
	for _, op := range c.Ops {
		entry := map[string]any{"id": "cmd-contract-0001", "op": op, "order_id": "wo_0123456789abcdef0123456789abcdef"}
		out, err := Read(save(luaValue(entry)))
		if err != nil || len(out.Commands) != 1 || out.Commands[0].Problem != "" || out.Commands[0].Op != Op(op) {
			t.Errorf("op %q: %+v %v", op, out.Commands, err)
		}
	}
	for _, op := range c.BadOps {
		entry := map[string]any{"id": "cmd-contract-0001", "op": op, "order_id": "wo_0123456789abcdef0123456789abcdef"}
		out, err := Read(save(luaValue(entry)))
		if err != nil || out.Commands[0].Problem != "unknown_command" {
			t.Errorf("op %q: %+v %v", op, out.Commands, err)
		}
	}
}

func TestContractCommandsReadAsTheContractSays(t *testing.T) {
	for _, tc := range loadContract(t).Commands {
		out, err := Read(save(luaValue(tc.Entry)))
		if err != nil || len(out.Commands) != 1 {
			t.Errorf("%s: %v %v", tc.Name, out.Commands, err)
			continue
		}
		if got := out.Commands[0].Problem; got != tc.Problem {
			t.Errorf("%s: problem %q, want %q", tc.Name, got, tc.Problem)
		}
		if _, ok := out.Commands[0].CreateBody(); ok && tc.Problem != "" {
			t.Errorf("%s: a command with a problem produced a request body", tc.Name)
		}
	}
}

func TestContractCreateSpecsAreValidOrNotAsTheContractSays(t *testing.T) {
	for _, tc := range loadContract(t).CreateSpecs {
		entry := map[string]any{"id": "cmd-contract-0001", "op": "create", "request_key": "rq-contract-0001"}
		for key, value := range tc.Spec {
			entry[key] = value
		}
		if fill, ok := entry["recipe_fill"].(float64); ok {
			delete(entry, "recipe_fill")
			entry["recipe"] = strings.Repeat("r", int(fill))
		}
		if fill, ok := entry["note_fill"].(float64); ok {
			delete(entry, "note_fill")
			entry["note"] = strings.Repeat("n", int(fill))
		}
		out, err := Read(save(luaValue(entry)))
		if err != nil || len(out.Commands) != 1 {
			t.Errorf("%s: %v %v", tc.Name, out.Commands, err)
			continue
		}
		if valid := out.Commands[0].Problem == ""; valid != tc.Valid {
			t.Errorf("%s: valid %t (problem %q), want %t", tc.Name, valid, out.Commands[0].Problem, tc.Valid)
		}
	}
}
