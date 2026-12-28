package membercraft

import (
	"strings"
	"testing"
)

const talentSave = `TigerQuartermasterDB = {
  ["install_id"] = "member-test-install",
  ["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = { ["alder-forever"] = true, ["blair-forever"] = true } },
  ["talents"] = { ["v"] = 2, ["own"] = {
    ["alder-forever"] = { ["character"] = "Alder-Forever", ["class"] = "paladin", ["scanned_at"] = 1795651200, ["active_group"] = 2,
      ["groups"] = {
        { ["group"] = 1, ["trees"] = { { ["name"] = "Holy", ["points"] = 31 }, { ["name"] = "Protection", ["points"] = 0 }, { ["name"] = "Retribution", ["points"] = 20 } } },
        { ["group"] = 2, ["trees"] = { { ["name"] = "Holy", ["points"] = 0 }, { ["name"] = "Protection", ["points"] = 11 }, { ["name"] = "Retribution", ["points"] = 40 } } },
      } },
    ["blair-forever"] = { ["character"] = "Blair-Forever", ["class"] = "mage", ["scanned_at"] = 1795651201, ["active_group"] = 1,
      ["groups"] = { { ["group"] = 1, ["trees"] = { { ["name"] = "Arcane", ["points"] = 0 } } } } },
  } },
}`

func talentRows(t *testing.T, src string) map[string]Observation {
	t.Helper()
	source, err := Read([]byte(src))
	if err != nil {
		t.Fatal(err)
	}
	rows := map[string]Observation{}
	for _, ob := range source.Observations {
		if ob.Op != "talents" {
			t.Fatalf("unexpected observation %v", ob.Slot)
		}
		rows[ob.Owner] = ob
	}
	return rows
}

func TestReadGivesOneTalentRowForEachCharacter(t *testing.T) {
	rows := talentRows(t, talentSave)
	if len(rows) != 2 {
		t.Fatalf("expected two rows, got %v", rows)
	}
	alder := rows["alder-forever"]
	want := `{"character":"Alder","class":"paladin","scanned_at":1795651200,"active_group":2,"groups":[` +
		`{"group":1,"trees":[{"name":"Holy","points":31},{"name":"Protection","points":0},{"name":"Retribution","points":20}]},` +
		`{"group":2,"trees":[{"name":"Holy","points":0},{"name":"Protection","points":11},{"name":"Retribution","points":40}]}]}`
	if string(alder.Raw) != want || alder.At != 1795651200 || len(alder.Hash) != 8 || alder.Problem != "" {
		t.Fatalf("unexpected row: %+v\n%s", alder, alder.Raw)
	}
	if rows["blair-forever"].Problem != "" || strings.Contains(string(rows["blair-forever"].Raw), `"group":2`) {
		t.Fatal("a client with one group gives one group")
	}
	// A row that does not change keeps its identity. A changed row does not.
	again := talentRows(t, talentSave)["alder-forever"]
	changed := talentRows(t, strings.Replace(talentSave, `["points"] = 31`, `["points"] = 30`, 1))["alder-forever"]
	if again.Hash != alder.Hash || changed.Hash == alder.Hash {
		t.Fatal("the hash must follow the content")
	}
}

func TestReadKeepsABadTalentRowOutOfTheRequest(t *testing.T) {
	cases := map[string]string{
		"class":       strings.Replace(talentSave, `"paladin"`, `"deathknight"`, 1),
		"owner":       strings.Replace(talentSave, `["character"] = "Alder-Forever"`, `["character"] = "Other-Forever"`, 1),
		"points":      strings.Replace(talentSave, `["points"] = 31`, `["points"] = 71`, 1),
		"active":      strings.Replace(talentSave, `["active_group"] = 2`, `["active_group"] = 3`, 1),
		"tree name":   strings.Replace(talentSave, `"Holy", ["points"] = 31`, `"Holy|cff00ff00", ["points"] = 31`, 1),
		"same name":   strings.Replace(talentSave, `"Protection", ["points"] = 0`, `"Holy", ["points"] = 0`, 1),
		"time":        strings.Replace(talentSave, `1795651200`, `12`, 1),
		"group order": strings.Replace(talentSave, `["group"] = 2`, `["group"] = 3`, 1),
	}
	for name, src := range cases {
		row := talentRows(t, src)["alder-forever"]
		if row.Problem != "invalid_content" || row.Raw != nil {
			t.Fatalf("%s: row was not refused: %+v", name, row)
		}
		if talentRows(t, src)["blair-forever"].Problem != "" {
			t.Fatalf("%s: a bad row must not spoil the next one", name)
		}
	}
	for name, src := range map[string]string{
		"version": strings.Replace(talentSave, `["v"] = 2, ["own"]`, `["v"] = 1, ["own"]`, 1),
		"realm":   strings.Replace(talentSave, `["alder-forever"] = {`, `["alder"] = {`, 1),
		"case":    strings.Replace(talentSave, `["alder-forever"] = {`, `["Alder-Forever"] = {`, 1),
	} {
		if rows := talentRows(t, src); name == "version" && len(rows) != 0 || name != "version" && len(rows) != 1 {
			t.Fatalf("%s: unexpected rows %v", name, rows)
		}
	}
}

func TestReadAcceptsLocalizedTreeNames(t *testing.T) {
	src := strings.Replace(talentSave, `"Holy", ["points"] = 31`, `"Heilig", ["points"] = 31`, 1)
	src = strings.Replace(src, `"Retribution", ["points"] = 20`, `"Vergeltung", ["points"] = 20`, 1)
	if row := talentRows(t, src)["alder-forever"]; row.Problem != "" {
		t.Fatalf("a localized name was refused: %+v", row)
	}
	src = strings.Replace(talentSave, `"Holy", ["points"] = 31`, `"Рядовой", ["points"] = 31`, 1)
	if row := talentRows(t, src)["alder-forever"]; row.Problem != "" {
		t.Fatalf("a letter name was refused: %+v", row)
	}
}
