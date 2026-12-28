package calendar

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/lua"
)

const binding = "0123456789abcdef0123456789abcdef"

func save(queue ...string) []byte {
	return []byte(fmt.Sprintf(`TigerQuartermasterDB={["install_id"]="valid-install-owner",["calendar"]={["v"]=1,["binding_id"]=%q,["queue"]={%s}}}`, binding, strings.Join(queue, ",")))
}

func TestReadCommandsOfEveryOp(t *testing.T) {
	out, err := Read(save(
		`{["id"]="cmd-1-aaaaaa",["op"]="signup",["event_id"]="abcdef0123456789",["option"]="tank"}`,
		`{["id"]="cmd-2-aaaaaa",["op"]="withdraw",["event_id"]="abcdef0123456789"}`,
		`{["id"]="cmd-3-aaaaaa",["op"]="away",["from"]="2026-12-10",["to"]="2026-12-12",["reason"]="travel"}`,
		`{["id"]="cmd-4-aaaaaa",["op"]="away_remove",["notice_id"]="abc123"}`,
		`{["id"]="cmd-5-aaaaaa",["op"]="create",["kind"]="raid",["title"]="Karazhan",["date"]="2026-12-20",["time"]="19:30",["raid_size"]=10}`,
		`{["id"]="cmd-6-aaaaaa",["op"]="edit",["event_id"]="abcdef0123456789",["version"]=3,["title"]="New",["capacity"]=0}`,
		`{["id"]="cmd-7-aaaaaa",["op"]="reschedule",["event_id"]="abcdef0123456789",["version"]=3,["date"]="2026-12-20",["time"]="20:00"}`,
		`{["id"]="cmd-8-aaaaaa",["op"]="cancel",["event_id"]="abcdef0123456789",["version"]=3}`,
	))
	if err != nil || out.BindingID != binding || len(out.Commands) != 8 || len(out.IDs) != 8 {
		t.Fatalf("read: %+v %v", out, err)
	}
	subjects := []string{"abcdef0123456789", "abcdef0123456789", "2026-12-10:2026-12-12", "abc123", "raid:2026-12-20:19:30", "abcdef0123456789", "abcdef0123456789", "abcdef0123456789"}
	for index, command := range out.Commands {
		if command.Problem != "" || command.Subject() != subjects[index] || command.KnownOp() != string(command.Op) {
			t.Errorf("command %d: %+v subject %q", index, command, command.Subject())
		}
	}
	body, err := out.Commands[5].Body()
	if err != nil || string(body) != `{"capacity":null,"command_id":"cmd-6-aaaaaa","event_id":"abcdef0123456789","op":"edit","title":"New","version":3}` {
		t.Fatalf("a limit of 0 is no limit, and the body is stable: %s %v", body, err)
	}
	again, _ := out.Commands[5].Body()
	if string(again) != string(body) || out.Commands[5].Digest() == out.Commands[4].Digest() {
		t.Fatal("the same command must give the same bytes and its own digest")
	}
}

func TestReadRefusesWhatTheServerWouldNotTake(t *testing.T) {
	cases := map[string]string{
		`{["id"]="short",["op"]="cancel",["event_id"]="abcdef0123456789",["version"]=1}`:                                                   "invalid_command_id",
		`{["id"]="cmd-1-aaaaaa",["op"]="nuke"}`:                                                                                            "unknown_command",
		`{["id"]="cmd-1-aaaaaa",["op"]="cancel",["event_id"]="ABCDEF0123456789",["version"]=1}`:                                            "invalid_event_id",
		`{["id"]="cmd-1-aaaaaa",["op"]="cancel",["event_id"]="abcdef0123456789"}`:                                                          "invalid_version",
		`{["id"]="cmd-1-aaaaaa",["op"]="cancel",["event_id"]="abcdef0123456789",["version"]="3"}`:                                          "invalid_version",
		`{["id"]="cmd-1-aaaaaa",["op"]="signup",["event_id"]="abcdef0123456789",["option"]=7}`:                                             "invalid_option",
		`{["id"]="cmd-1-aaaaaa",["op"]="signup",["event_id"]="abcdef0123456789",["option"]="a\nb"}`:                                        "invalid_option",
		`{["id"]="cmd-1-aaaaaa",["op"]="away",["from"]="2026-13-40",["to"]="2026-12-12",["reason"]="travel"}`:                              "invalid_from",
		`{["id"]="cmd-1-aaaaaa",["op"]="away",["from"]="2026-12-10",["to"]="2026-12-12",["reason"]="party"}`:                               "invalid_reason",
		`{["id"]="cmd-1-aaaaaa",["op"]="create",["kind"]="raid",["title"]="K",["date"]="2026-12-20",["time"]="25:00"}`:                     "invalid_time",
		`{["id"]="cmd-1-aaaaaa",["op"]="create",["kind"]="dungeon",["title"]="K",["date"]="2026-12-20",["time"]="19:00",["raid_size"]=10}`: "invalid_raid_size",
		`{["id"]="cmd-1-aaaaaa",["op"]="create",["kind"]="raid",["title"]="K",["date"]="2026-12-20",["time"]="19:00",["raid_size"]=15}`:    "invalid_raid_size",
		`{["id"]="cmd-1-aaaaaa",["op"]="create",["kind"]="raid",["title"]="K",["date"]="2026-12-20",["time"]="19:00",["capacity"]=5}`:      "invalid_capacity",
		`{["id"]="cmd-1-aaaaaa",["op"]="edit",["event_id"]="abcdef0123456789",["version"]=3}`:                                              "nothing_to_edit",
		`{["id"]="cmd-1-aaaaaa",["op"]="edit",["event_id"]="abcdef0123456789",["version"]=3,["capacity"]=501}`:                             "invalid_capacity",
		`{["id"]="cmd-1-aaaaaa",["op"]="edit",["event_id"]="abcdef0123456789",["version"]=3,["title"]=""}`:                                 "invalid_title",
	}
	for command, want := range cases {
		out, err := Read(save(command))
		if err != nil || len(out.Commands) != 1 || out.Commands[0].Problem != want {
			t.Errorf("%s: got %+v %v, want problem %q", command, out.Commands, err, want)
		}
		if _, err := out.Commands[0].Body(); err == nil {
			t.Errorf("%s: a command with a problem has no body", command)
		}
	}
}

func TestReadSendsNothingWithoutTheTableOrTheVersion(t *testing.T) {
	for _, src := range []string{
		`TigerQuartermasterDB={["install_id"]="valid-install-owner"}`,
		`TigerQuartermasterDB={["install_id"]="valid-install-owner",["calendar"]={["v"]=2,["binding_id"]="` + binding + `",["queue"]={{["id"]="cmd-1-aaaaaa",["op"]="cancel"}}}}`,
	} {
		out, err := Read([]byte(src))
		if err != nil || len(out.Commands) != 0 || out.BindingID != "" {
			t.Errorf("%s: %+v %v", src, out, err)
		}
	}
	if _, err := Read([]byte(`TigerQuartermasterDB=`)); err == nil {
		t.Error("a damaged save is an error")
	}
}

func TestReadMarksADuplicateIDAndBoundsTheQueue(t *testing.T) {
	one := `{["id"]="cmd-1-aaaaaa",["op"]="cancel",["event_id"]="abcdef0123456789",["version"]=1}`
	out, err := Read(save(one, one))
	if err != nil || out.Commands[0].Problem != "duplicate_command_id" || out.Commands[1].Problem != "duplicate_command_id" {
		t.Fatalf("duplicates: %+v %v", out.Commands, err)
	}
	many := make([]string, 0, 20)
	for n := range 20 {
		many = append(many, fmt.Sprintf(`{["id"]="cmd-%02d-aaaaaa",["op"]="cancel",["event_id"]="abcdef0123456789",["version"]=1}`, n))
	}
	out, err = Read(save(many...))
	if err != nil || len(out.Commands) != MaxQueue || len(out.IDs) != 20 {
		t.Fatalf("the window is %d commands and every id counts: %d %d %v", MaxQueue, len(out.Commands), len(out.IDs), err)
	}
	crowd := make([]string, 0, 70)
	for n := range 70 {
		crowd = append(crowd, fmt.Sprintf(`{["id"]="cmd-%02d-aaaaaa"}`, n))
	}
	if _, err := Read(save(crowd...)); err == nil {
		t.Fatal("a queue above its bound is not read")
	}
}

func TestParseReplyAcceptsOnlyTheContract(t *testing.T) {
	good := `{"outcome":"applied","reason":"","message":"You are in the group as Tank.","event_id":"abcdef0123456789","result":"confirmed"}`
	if reply, err := ParseReply([]byte(good)); err != nil || reply.Result != "confirmed" {
		t.Fatalf("good reply: %+v %v", reply, err)
	}
	for _, bad := range []string{
		`{"outcome":"maybe","reason":"","message":"","event_id":"","result":""}`,
		`{"outcome":"refused","reason":"","message":"x","event_id":"","result":""}`,
		`{"outcome":"refused","reason":"Not Allowed","message":"x","event_id":"","result":""}`,
		`{"outcome":"applied","reason":"","message":"a | b","event_id":"","result":""}`,
		`{"outcome":"applied","reason":"","message":"a\u0007b","event_id":"","result":""}`,
		`{"outcome":"applied","reason":"","message":"","event_id":"short","result":""}`,
		`{"outcome":"applied","reason":"","message":"","event_id":"","result":"","extra":1}`,
		`{"outcome":"applied"} {}`,
		`not json`,
	} {
		if _, err := ParseReply([]byte(bad)); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
	if _, err := ParseReply([]byte(`{"outcome":"applied","reason":"","message":"a || b","event_id":"","result":""}`)); err != nil {
		t.Errorf("a doubled sign is text: %v", err)
	}
}

const revision = "k1-0000000000000000000000000000000000000000000000000000000000000001"

func snapshotJSON(title, name string) string {
	return fmt.Sprintf(`{"schema":1,"revision":%q,"viewer":{"can_manage":false,"can_create":["dungeon","battleground"]},
		"away":[{"id":"tok1","from":"2026-12-10","to":"2026-12-11","reason":"work"}],
		"covers_from":"2026-11-01","covers_to":"2027-01-25","more":false,
		"events":[{"id":"abcdef0123456789","version":3,"kind":"dungeon","title":%q,"notes":"","starts_at":1795651200,"ends_at":1795658400,
		"signup_closes_at":1795651200,"day":"2026-11-24","local_date":"2026-11-24","local_time":"18:00","time_zone":"America/Chicago","status":"published","held":false,"capacity":5,
		"mine_organizer":false,"can_edit":false,"can_cancel":false,"mine":{"option":"tank","status":"confirmed"},
		"options":[{"id":"tank","label":"Tank","capacity":1,"allowed":true,"confirmed_count":1,"waiting_count":1,"confirmed":[%q],"waiting":["Bo"],
		"confirmed_rows":[{"name":%q,"seq":1,"class":"warrior","seat":"melee"}],"waiting_rows":[{"name":"Bo","seq":2,"class":"","seat":""}]}]}]}`, revision, title, name, name)
}

func TestRenderWritesTheSnapshotAndTheReceiptsWithTheSafeWriter(t *testing.T) {
	receipts := []Export{{CommandID: "cmd-1-aaaaaa", Receipt: Receipt{Op: "signup", Subject: "abcdef0123456789", Outcome: Applied, Result: "confirmed", Message: "You are in the group as Tank.", EventID: "abcdef0123456789", At: time.Unix(1795651300, 0)}}}
	rev, receiptsRev, file, err := Render([]byte(snapshotJSON("Deadmines", "Ana||bel")), receipts, time.Unix(1795651400, 0), 1795651400000)
	if err != nil || rev != revision || len(receiptsRev) != 16 {
		t.Fatalf("render: %s %s %v", rev, receiptsRev, err)
	}
	gotRevision, gotReceipts := FileRevisions(file)
	if gotRevision != revision || gotReceipts != receiptsRev {
		t.Fatalf("file revisions %q %q", gotRevision, gotReceipts)
	}
	parsed, err := lua.Parse(file)
	if err != nil {
		t.Fatalf("the file is not valid Lua data: %v", err)
	}
	table, ok := parsed[Assignment].(*lua.Table)
	if !ok {
		t.Fatalf("no %s in the file", Assignment)
	}
	json, err := lua.ToJSON(table)
	if err != nil {
		t.Fatal(err)
	}
	root := json.(map[string]any)
	if fmt.Sprint(root["generated_at"]) != "1795651400" || fmt.Sprint(root["seq"]) != "1795651400000" || len(root["receipts"].([]any)) != 1 {
		t.Fatalf("file content: %+v", root)
	}
	if _, _, again, _ := Render([]byte(snapshotJSON("Deadmines", "Ana||bel")), receipts, time.Unix(1795651400, 0), 1795651400000); string(again) != string(file) {
		t.Fatal("the same input must give the same file")
	}
	_, other, _, _ := Render([]byte(snapshotJSON("Deadmines", "Ana||bel")), nil, time.Unix(1795651400, 0), 1795651400000)
	if other == receiptsRev {
		t.Fatal("other receipts must give another receipts revision")
	}
}

func TestRenderKeepsTheGroupAndTheCharacterOfARow(t *testing.T) {
	raw := strings.Replace(snapshotJSON("Deadmines", "Ana"), `"seat":"melee"}`, `"seat":"melee","group":3,"character":"Ana X"}`, 1)
	_, _, file, err := Render([]byte(raw), nil, time.Unix(1795651400, 0), 1)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := lua.Parse(file)
	if err != nil {
		t.Fatal(err)
	}
	table, _ := parsed[Assignment].(*lua.Table)
	tree, err := lua.ToJSON(table)
	if err != nil {
		t.Fatal(err)
	}
	options := tree.(map[string]any)["events"].([]any)[0].(map[string]any)["options"].([]any)[0].(map[string]any)
	confirmed := options["confirmed_rows"].([]any)[0].(map[string]any)
	if fmt.Sprint(confirmed["group"]) != "3" || confirmed["character"] != "Ana X" {
		t.Fatalf("the row lost its group or its character: %+v", confirmed)
	}
	waiting := options["waiting_rows"].([]any)[0].(map[string]any)
	if _, has := waiting["group"]; has {
		t.Fatalf("a row with no group must have no group key: %+v", waiting)
	}
	if _, has := waiting["character"]; has {
		t.Fatalf("a row with no character must have no character key: %+v", waiting)
	}
	for name, bad := range map[string]string{
		"a group of 0":                   `"group":0`,
		"a group of 9":                   `"group":9`,
		"a character with a single pipe": `"character":"Ana|r X"`,
		"a character that is too long":   `"character":"` + strings.Repeat("a", maxName+1) + `"`,
	} {
		raw := strings.Replace(snapshotJSON("Deadmines", "Ana"), `"seat":"melee"}`, `"seat":"melee",`+bad+`}`, 1)
		if _, _, _, err := Render([]byte(raw), nil, time.Unix(1795651400, 0), 1); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	doubled := strings.Replace(snapshotJSON("Deadmines", "Ana"), `"seat":"melee"}`, `"seat":"melee","character":"Ana||r X"}`, 1)
	if _, _, _, err := Render([]byte(doubled), nil, time.Unix(1795651400, 0), 1); err != nil {
		t.Errorf("a doubled pipe in a character name must pass: %v", err)
	}
}

func TestRenderRefusesAReplyThatCouldHurtTheGame(t *testing.T) {
	for name, raw := range map[string]string{
		"a single pipe in a title":  snapshotJSON("Dead|cffff0000mines", "Ana"),
		"a single pipe in a name":   snapshotJSON("Deadmines", "Ana|r"),
		"a control character":       snapshotJSON("Dead\x07mines", "Ana"),
		"another schema":            strings.Replace(snapshotJSON("D", "A"), `"schema":1`, `"schema":2`, 1),
		"a bad revision":            strings.Replace(snapshotJSON("D", "A"), revision, "k1-short", 1),
		"an unknown kind":           strings.Replace(snapshotJSON("D", "A"), `"kind":"dungeon"`, `"kind":"party"`, 1),
		"more names than the count": strings.Replace(snapshotJSON("D", "A"), `"confirmed_count":1`, `"confirmed_count":0`, 1),
		"two documents":             snapshotJSON("D", "A") + " {}",
		"no events list":            strings.Replace(snapshotJSON("D", "A"), `"events":[`, `"events":null,"x":[`, 1),
		"rows with another name":    strings.Replace(snapshotJSON("D", "A"), `{"name":"Bo",`, `{"name":"Cy",`, 1),
		"rows that are missing":     strings.Replace(snapshotJSON("D", "A"), `"waiting_rows":[{"name":"Bo","seq":2,"class":"","seat":""}]`, `"waiting_rows":[]`, 1),
		"rows of null":              strings.Replace(snapshotJSON("D", "A"), `"waiting_rows":[{"name":"Bo","seq":2,"class":"","seat":""}]`, `"waiting_rows":null`, 1),
		"a class with a capital":    strings.Replace(snapshotJSON("D", "A"), `"class":"warrior"`, `"class":"Warrior"`, 1),
		"a class that is too long":  strings.Replace(snapshotJSON("D", "A"), `"class":"warrior"`, `"class":"`+strings.Repeat("a", 21)+`"`, 1),
		"an unknown seat":           strings.Replace(snapshotJSON("D", "A"), `"seat":"melee"`, `"seat":"tank"`, 1),
		"a signup number of zero":   strings.Replace(snapshotJSON("D", "A"), `"seq":1`, `"seq":0`, 1),
		"no local date":             strings.Replace(snapshotJSON("D", "A"), `"local_date":"2026-11-24"`, `"local_date":""`, 1),
		"a local time of 24:00":     strings.Replace(snapshotJSON("D", "A"), `"local_time":"18:00"`, `"local_time":"24:00"`, 1),
		"covers that run backwards": strings.Replace(snapshotJSON("D", "A"), `"covers_to":"2027-01-25"`, `"covers_to":"2026-10-01"`, 1),
		"no covers":                 strings.Replace(snapshotJSON("D", "A"), `"covers_from":"2026-11-01",`, ``, 1),
	} {
		if _, _, _, err := Render([]byte(raw), nil, time.Unix(1795651400, 0), 1); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	bad := []Export{{CommandID: "cmd-1-aaaaaa", Receipt: Receipt{Message: "a | b"}}}
	if _, _, _, err := Render([]byte(snapshotJSON("D", "A")), bad, time.Unix(1, 0), 1); err == nil {
		t.Error("a receipt message with a single pipe was accepted")
	}
}

func TestRenderKeepsTheOptionalMarkOfAnOfficialRaid(t *testing.T) {
	raw := strings.Replace(snapshotJSON("Barrow Dens", "Ana"), `"kind":"dungeon"`, `"kind":"raid","optional":true`, 1)
	_, _, file, err := Render([]byte(raw), nil, time.Unix(1795651400, 0), 1)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(file), `["optional"] = true,`) {
		t.Errorf("the file does not mark the optional raid:\n%s", file)
	}
}

func TestReadTakesTheOptionalFlagOfARaidAndAnEdit(t *testing.T) {
	out, err := Read(save(
		`{["id"]="cmd-1-aaaaaa",["op"]="create",["kind"]="raid",["title"]="Barrow Dens",["date"]="2026-12-20",["time"]="19:30",["raid_size"]=10,["optional"]=true}`,
		`{["id"]="cmd-2-aaaaaa",["op"]="edit",["event_id"]="abcdef0123456789",["version"]=3,["optional"]=false}`,
		`{["id"]="cmd-3-aaaaaa",["op"]="create",["kind"]="dungeon",["title"]="K",["date"]="2026-12-20",["time"]="19:00",["optional"]=true}`,
		`{["id"]="cmd-4-aaaaaa",["op"]="create",["kind"]="raid",["title"]="K",["date"]="2026-12-20",["time"]="19:00",["optional"]="yes"}`,
	))
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"", "", "invalid_optional", "invalid_optional"}
	for index, command := range out.Commands {
		if command.Problem != want[index] {
			t.Errorf("command %d: problem %q, want %q", index, command.Problem, want[index])
		}
	}
	body, err := out.Commands[0].Body()
	if err != nil || !strings.Contains(string(body), `"optional":true`) {
		t.Errorf("the body of an optional raid lacks the flag: %s %v", body, err)
	}
	body, err = out.Commands[1].Body()
	if err != nil || !strings.Contains(string(body), `"optional":false`) {
		t.Errorf("an edit that makes a raid normal again lacks the flag: %s %v", body, err)
	}
}

func TestRenderKeepsTheUnofficialMarkOfAMemberRaidGroup(t *testing.T) {
	raw := strings.Replace(snapshotJSON("Member group", "Ana"), `"kind":"dungeon"`, `"kind":"raid","unofficial":true`, 1)
	_, _, file, err := Render([]byte(raw), nil, time.Unix(1795651400, 0), 1)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(file), `["unofficial"] = true,`) {
		t.Errorf("the file does not mark the member raid group:\n%s", file)
	}
}

// The Go writer and addon/test/calendar.test.lua share this file, so a change of the writer or of the Lua check that
// breaks the other fails a test. Run with QM_UPDATE_GOLDEN=1 to write it again.
func TestRenderMatchesTheFileThatTheAddonTestReads(t *testing.T) {
	receipts := []Export{
		{CommandID: "cmd-signup-0001", Receipt: Receipt{Op: "signup", Subject: "abcdef0123456789", Outcome: Applied, Result: "waiting", Message: "That role is full. You are on the waiting list as Tank.", EventID: "abcdef0123456789", At: time.Unix(1795651300, 0)}},
		{CommandID: "cmd-cancel-0001", Receipt: Receipt{Op: "cancel", Subject: "abcdef0123456789", Outcome: Refused, Reason: "not_allowed", Message: "Only the run organizer or a current officer can change this run.", EventID: "abcdef0123456789", At: time.Unix(1795651301, 0)}},
	}
	_, _, file, err := Render([]byte(snapshotJSON("Deadmines", "Ana||bel")), receipts, time.Unix(1795651400, 0), 1795651400000)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "..", "..", "addon", "test", "fixtures", "CalendarData.sample.lua")
	if os.Getenv("QM_UPDATE_GOLDEN") == "1" {
		if err := os.WriteFile(path, file, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(want) != string(file) {
		t.Fatalf("addon/test/fixtures/CalendarData.sample.lua is not what the writer gives. Run the test with QM_UPDATE_GOLDEN=1.")
	}
}

// event80 is one event of a large snapshot. Its texts have the longest size that the checker takes.
func event80(index, names int) string {
	long := func(n int) string { return strings.Repeat("a", n) }
	list := func(prefix string, count int) (string, string) {
		var plain, rows []string
		for i := 0; i < count; i++ {
			name := fmt.Sprintf("%s%s", prefix, long(127))[:128]
			plain = append(plain, fmt.Sprintf("%q", name))
			rows = append(rows, fmt.Sprintf(`{"name":%q,"seq":%d,"class":"%s","seat":"ranged"}`, name, i+1, long(20)))
		}
		return strings.Join(plain, ","), strings.Join(rows, ",")
	}
	var options []string
	for o := 0; o < 4; o++ {
		confirmed, confirmedRows := list("c", names)
		options = append(options, fmt.Sprintf(`{"id":"opt%d","label":%q,"capacity":50,"allowed":true,"confirmed_count":%d,"waiting_count":0,"confirmed":[%s],"waiting":[],"confirmed_rows":[%s],"waiting_rows":[]}`,
			o, long(240), names, confirmed, confirmedRows))
	}
	return fmt.Sprintf(`{"id":"%016x","version":3,"kind":"raid","title":%q,"notes":%q,"starts_at":%d,"ends_at":%d,"signup_closes_at":0,"day":"2026-11-24",
		"local_date":"2026-11-24","local_time":"18:00","time_zone":%q,"status":"published","held":false,"capacity":null,"mine_organizer":false,"can_edit":false,"can_cancel":false,
		"mine":null,"options":[%s]}`, index+1, long(480), long(1200), 1795651200+index*60, 1795651300+index*60, long(64), strings.Join(options, ","))
}

func snapshotOf(events, names int) string {
	var list []string
	for i := 0; i < events; i++ {
		list = append(list, event80(i, names))
	}
	return fmt.Sprintf(`{"schema":1,"revision":%q,"viewer":{"can_manage":true,"can_create":["dungeon","battleground","raid","general"]},"away":[],
		"covers_from":"2026-12-01","covers_to":"2027-02-01","more":true,"events":[%s]}`, revision, strings.Join(list, ","))
}

func TestRenderTakesEightyEventsAndRefusesEightyOne(t *testing.T) {
	// 80 events with the longest texts and as many names as the string limit allows. Each name is two texts (the list and the row),
	// so 5 names in each of 4 roles use 80 * (7 + 40) = 3760 of the 5500 texts. A row with a character name uses one more text.
	_, _, file, err := Render([]byte(snapshotOf(MaxEvents, 5)), nil, time.Unix(1795651400, 0), 1)
	if err != nil {
		t.Fatalf("80 events: %v", err)
	}
	t.Logf("80 events, the longest texts, 1600 names of 128 bytes in two lists: %d bytes (limit %d)", len(file), MaxFile)
	if len(file) > MaxFile {
		t.Fatalf("the file is larger than the limit: %d", len(file))
	}
	if _, _, _, err := Render([]byte(snapshotOf(MaxEvents+1, 1)), nil, time.Unix(1795651400, 0), 1); err == nil {
		t.Fatal("81 events were accepted")
	}
	if _, _, _, err := Render([]byte(snapshotOf(MaxEvents, 8)), nil, time.Unix(1795651400, 0), 1); err == nil {
		t.Fatal("a reply with more texts than the string limit was accepted")
	}
}

func TestNextSeqAndFileSeqEnforceSafeLuaIntegers(t *testing.T) {
	cases := []struct {
		name  string
		floor int64
		now   time.Time
		want  int64
		err   error
	}{
		{"uses clock when higher", 0, time.Unix(1795651400, 0), 1795651400000, nil},
		{"sub-second positive epoch", 0, time.Unix(0, 500_000_000), 500, nil},
		{"same millisecond increments", 1795651400000, time.Unix(1795651400, 0), 1795651400001, nil},
		{"rollback increments floor", 1795651400000, time.Unix(1795651300, 0), 1795651400001, nil},
		{"zero clock starts at one", 0, time.Unix(0, 0), 1, nil},
		{"negative clock increments floor", 5, time.Unix(-10, 0), 6, nil},
		{"clock equal to MaxSeq allowed", 5, time.UnixMilli(MaxSeq), MaxSeq, nil},
		{"clock past MaxSeq ignored", 5, time.UnixMilli(MaxSeq + 1), 6, nil},
		{"far future clock ignored without overflow", 5, time.Date(400000000, 1, 1, 0, 0, 0, 0, time.UTC), 6, nil},
		{"one below MaxSeq reaches MaxSeq", MaxSeq - 1, time.Unix(1, 0), MaxSeq, nil},
		{"floor at MaxSeq is exhausted", MaxSeq, time.Unix(1, 0), 0, ErrSeqExhausted},
		{"negative floor rejected", -1, time.Unix(1, 0), 0, errInvalidSeq},
		{"floor above MaxSeq rejected", MaxSeq + 1, time.Unix(1, 0), 0, errInvalidSeq},
	}
	for _, tc := range cases {
		got, err := NextSeq(tc.floor, tc.now)
		if !errors.Is(err, tc.err) || got != tc.want {
			t.Errorf("%s: got (%d, %v), want (%d, %v)", tc.name, got, err, tc.want, tc.err)
		}
	}

	raw := []byte(snapshotJSON("Deadmines", "Ana"))
	for _, badSeq := range []int64{-1, 0, MaxSeq + 1} {
		if _, _, _, err := Render(raw, nil, time.Unix(1795651400, 0), badSeq); err == nil {
			t.Errorf("Render accepted invalid seq %d", badSeq)
		}
	}
	if _, err := (Prepared{}).Marshal(1); err == nil {
		t.Error("zero-value Prepared.Marshal must fail")
	}

	_, _, file, err := Render(raw, nil, time.Unix(1795651000, 0), 1795651400001)
	if err != nil {
		t.Fatal(err)
	}
	if got := FileSeq(file); got != 1795651400001 {
		t.Fatalf("FileSeq = %d, want 1795651400001", got)
	}
	if !strings.Contains(string(file), `["generated_at"] = 1795651000,`) {
		t.Fatalf("generated_at was altered by seq:\n%s", file)
	}
	if got := FileSeq(file[:len(file)-2]); got != 0 {
		t.Fatalf("truncated file returned seq %d, want 0", got)
	}
	for _, bad := range []string{
		"-- placeholder\n",
		"TigerQuartermasterCalendar = {\n  [\"seq\"] = 0,\n}\n",
		"TigerQuartermasterCalendar = {\n  [\"seq\"] = 9007199254740992,\n}\n",
		"TigerQuartermasterCalendar = {\n  [\"seq\"] = 99999999999999999,\n}\n",
		"TigerQuartermasterCalendar = {\n  [\"events\"] = {\n    [\"seq\"] = 42,\n  },\n}\n",
	} {
		if got := FileSeq([]byte(bad)); got != 0 {
			t.Errorf("FileSeq(%q) = %d, want 0", bad, got)
		}
	}
}
