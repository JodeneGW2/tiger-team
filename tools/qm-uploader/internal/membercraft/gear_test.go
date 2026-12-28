package membercraft

import (
	"fmt"
	"strings"
	"testing"
)

const gearSave = `TigerQuartermasterDB = {
  ["install_id"] = "member-test-install",
  ["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = { ["alder-forever"] = true, ["blair-forever"] = true } },
  ["gear"] = { ["v"] = 1, ["own"] = {
    ["alder-forever"] = { ["character"] = "Alder-Forever", ["scanned_at"] = 1795651200, ["rows"] = {
      { ["slot"] = 1, ["item_id"] = 100, ["item_name"] = "Helm of Light", ["quality"] = 4, ["enchant_id"] = 0, ["can_enchant"] = true, ["missing_enchant"] = true },
      { ["slot"] = 2, ["item_id"] = 101, ["item_name"] = "Amulet", ["quality"] = 3, ["enchant_id"] = 0, ["can_enchant"] = false, ["missing_enchant"] = false },
      { ["slot"] = 5, ["item_id"] = 102, ["item_name"] = "Chestplate", ["quality"] = 4, ["enchant_id"] = 1891, ["enchant_name"] = "Greater Stats +4", ["can_enchant"] = true, ["missing_enchant"] = false },
    } },
    ["blair-forever"] = { ["character"] = "Blair-Forever", ["scanned_at"] = 1795651201, ["rows"] = {} },
  } },
}`

func gearRows(t *testing.T, src string) map[string]Observation {
	t.Helper()
	source, err := Read([]byte(src))
	if err != nil {
		t.Fatal(err)
	}
	rows := map[string]Observation{}
	for _, ob := range source.Observations {
		if ob.Op != "gear" {
			t.Fatalf("unexpected observation %v", ob.Slot)
		}
		rows[ob.Owner] = ob
	}
	return rows
}

func TestReadGivesOneGearRowForEachCharacter(t *testing.T) {
	rows := gearRows(t, gearSave)
	if len(rows) != 2 {
		t.Fatalf("expected two rows, got %v", rows)
	}
	alder := rows["alder-forever"]
	want := `{"character":"Alder","scanned_at":1795651200,"rows":[` +
		`{"slot":1,"item_id":100,"item_name":"Helm of Light","quality":4,"enchant_id":0,"enchant_name":null,"can_enchant":true,"missing_enchant":true},` +
		`{"slot":2,"item_id":101,"item_name":"Amulet","quality":3,"enchant_id":0,"enchant_name":null,"can_enchant":false,"missing_enchant":false},` +
		`{"slot":5,"item_id":102,"item_name":"Chestplate","quality":4,"enchant_id":1891,"enchant_name":"Greater Stats +4","can_enchant":true,"missing_enchant":false}]}`
	if string(alder.Raw) != want || alder.At != 1795651200 || len(alder.Hash) != 8 || alder.Problem != "" || alder.Op != "gear" {
		t.Fatalf("unexpected row: %+v\n%s", alder, alder.Raw)
	}
	if blair := rows["blair-forever"]; blair.Problem != "" || string(blair.Raw) != `{"character":"Blair","scanned_at":1795651201,"rows":[]}` {
		t.Fatalf("a character with no gear is a complete scan with no rows: %+v %s", blair, blair.Raw)
	}
	again := gearRows(t, gearSave)["alder-forever"]
	changed := gearRows(t, strings.Replace(gearSave, `["enchant_id"] = 1891`, `["enchant_id"] = 1892`, 1))["alder-forever"]
	if again.Hash != alder.Hash || changed.Hash == alder.Hash {
		t.Fatal("the hash must follow the content")
	}
}

func TestReadPassesTheEquipLocationAndRefusesABadOne(t *testing.T) {
	with := strings.Replace(gearSave, `["slot"] = 2, `, `["slot"] = 2, ["equip_loc"] = "INVTYPE_SHIELD", `, 1)
	row := gearRows(t, with)["alder-forever"]
	if row.Problem != "" || !strings.Contains(string(row.Raw), `"can_enchant":false,"missing_enchant":false,"equip_loc":"INVTYPE_SHIELD"}`) {
		t.Fatalf("the equip location was lost: %s", row.Raw)
	}
	if strings.Contains(string(gearRows(t, gearSave)["alder-forever"].Raw), "equip_loc") {
		t.Fatal("an old row without an equip location must stay as it was")
	}
	for name, bad := range map[string]string{"lower case": "invtype_shield", "no prefix": "SHIELD", "empty": "", "long": "INVTYPE_" + strings.Repeat("X", 40), "bytes": `INVTYPE_A\n`} {
		src := strings.Replace(gearSave, `["slot"] = 2, `, `["slot"] = 2, ["equip_loc"] = "`+bad+`", `, 1)
		if row := gearRows(t, src)["alder-forever"]; row.Problem != "invalid_content" {
			t.Fatalf("%s: the row was not refused: %+v", name, row)
		}
	}
	number := strings.Replace(gearSave, `["slot"] = 2, `, `["slot"] = 2, ["equip_loc"] = 5, `, 1)
	if row := gearRows(t, number)["alder-forever"]; row.Problem != "invalid_content" {
		t.Fatalf("a number is not an equip location: %+v", row)
	}
}

func TestReadKeepsABadGearRowOutOfTheRequest(t *testing.T) {
	cases := map[string]string{
		"owner": strings.Replace(gearSave, `["character"] = "Alder-Forever"`, `["character"] = "Other-Forever"`, 1),
		"time":  strings.Replace(gearSave, `1795651200`, `12`, 1),
		"no rows": strings.Replace(gearSave, `["rows"] = {
      { ["slot"] = 1`, `["rowz"] = {
      { ["slot"] = 1`, 1),
		"slot":         strings.Replace(gearSave, `["slot"] = 5`, `["slot"] = 19`, 1),
		"slot order":   strings.Replace(gearSave, `["slot"] = 5`, `["slot"] = 1`, 1),
		"quality":      strings.Replace(gearSave, `["quality"] = 3`, `["quality"] = 8`, 1),
		"item id":      strings.Replace(gearSave, `["item_id"] = 101`, `["item_id"] = 0`, 1),
		"item name":    strings.Replace(gearSave, `"Amulet"`, `"Amulet|cffff0000"`, 1),
		"empty name":   strings.Replace(gearSave, `"Amulet"`, `""`, 1),
		"enchant name": strings.Replace(gearSave, `["enchant_id"] = 1891`, `["enchant_id"] = 0`, 1),
		"flag":         strings.Replace(gearSave, `["can_enchant"] = false, ["missing_enchant"] = false`, `["can_enchant"] = false, ["missing_enchant"] = true`, 1),
		"missing":      strings.Replace(gearSave, `["can_enchant"] = true, ["missing_enchant"] = true`, `["can_enchant"] = true, ["missing_enchant"] = false`, 1),
		"not a bool":   strings.Replace(gearSave, `["can_enchant"] = false`, `["can_enchant"] = 0`, 1),
		"rows false": strings.Replace(gearSave, `["rows"] = {
      { ["slot"] = 1`, `["rows"] = false, ["spare"] = {
      { ["slot"] = 1`, 1),
		"rows number": strings.Replace(gearSave, `["rows"] = {
      { ["slot"] = 1`, `["rows"] = 7, ["spare"] = {
      { ["slot"] = 1`, 1),
		"rows string": strings.Replace(gearSave, `["rows"] = {
      { ["slot"] = 1`, `["rows"] = "none", ["spare"] = {
      { ["slot"] = 1`, 1),
	}
	for name, src := range cases {
		row := gearRows(t, src)["alder-forever"]
		if row.Problem != "invalid_content" || row.Raw != nil {
			t.Fatalf("%s: row was not refused: %+v", name, row)
		}
		if gearRows(t, src)["blair-forever"].Problem != "" {
			t.Fatalf("%s: a bad row must not spoil the next one", name)
		}
	}
	for name, src := range map[string]string{
		"version": strings.Replace(gearSave, `["v"] = 1, ["own"]`, `["v"] = 2, ["own"]`, 1),
		"realm":   strings.Replace(gearSave, `["alder-forever"] = {`, `["alder"] = {`, 1),
		"case":    strings.Replace(gearSave, `["alder-forever"] = {`, `["Alder-Forever"] = {`, 1),
	} {
		if rows := gearRows(t, src); name == "version" && len(rows) != 0 || name != "version" && len(rows) != 1 {
			t.Fatalf("%s: unexpected rows %v", name, rows)
		}
	}
}

func TestReadRefusesMoreRowsThanSlots(t *testing.T) {
	var rows string
	for slot := 1; slot <= 19; slot++ {
		rows += fmt.Sprintf(`{ ["slot"] = %d, ["item_id"] = 1, ["item_name"] = "A", ["quality"] = 1, ["enchant_id"] = 0, ["can_enchant"] = false, ["missing_enchant"] = false },`, slot)
		if slot < 18 {
			continue
		}
		src := strings.Replace(gearSave, `["rows"] = {}`, `["rows"] = {`+rows+`}`, 1)
		ob := gearRows(t, src)["blair-forever"]
		if slot == 18 && (ob.Problem != "" || strings.Count(string(ob.Raw), `"slot":`) != 18) || slot == 19 && ob.Problem != "invalid_content" {
			t.Fatalf("%d slots: %+v", slot, ob)
		}
	}
}

func TestReadGivesNoGearRowForACharacterOutsideTheGuild(t *testing.T) {
	rows := gearRows(t, strings.Replace(gearSave, `["blair-forever"] = true`, `["other-forever"] = true`, 1))
	if _, found := rows["blair-forever"]; found || len(rows) != 1 {
		t.Fatalf("a character that is not a confirmed member was read: %v", rows)
	}
}
