package diagnostics

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/version"
)

const (
	goodKey    = "0.14.9|CHAT_MSG_SYSTEM@ClientAdapter.lua:1084"
	goodDetail = `{["schema"]=2,["category"]="nil_index",["site"]="craft_scan",["hits"]=3,["sessions"]=2,["trigger"]="OnClick",` +
		`["stack"]={"Crafts.lua:12","UI.lua:99"},["build"]=61000,["interface"]=120000,["combat"]=false,["synced"]=true,` +
		`["group"]="raid",["size"]=25,["role"]="officer",["lootMethod"]="master",["instance"]="raid",["panel"]="crafts",` +
		`["trail"]={{["event"]="GROUP_ROSTER_UPDATE",["ago"]=4},{["event"]="loot",["ago"]=0}},["span"]=0}`
	goodJSON = `{"schema":2,"category":"nil_index","site":"craft_scan","hits":3,"sessions":2,"trigger":"OnClick",` +
		`"stack":["Crafts.lua:12","UI.lua:99"],"build":61000,"interface":120000,"combat":false,"synced":true,` +
		`"group":"raid","size":25,"role":"officer","lootMethod":"master","instance":"raid","panel":"crafts",` +
		`"trail":[{"event":"GROUP_ROSTER_UPDATE","ago":4},{"event":"loot","ago":0}],"span":0}`
)

func details(pairs ...string) string {
	var b strings.Builder

	for i := 0; i < len(pairs); i += 2 {
		fmt.Fprintf(&b, `[%q]=%s,`, pairs[i], pairs[i+1])
	}

	return `["diagnostic_details"]={` + b.String() + `},`
}

func TestReadJoinsTheDetailByTheExactKeyAndMapsItToJSON(t *testing.T) {
	other := `{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="slash"},`
	got, err := Read(save(list(goodEntry, other) + details(goodKey, goodDetail, "0.14.9|minimap", goodDetail, "0.14.8|slash", goodDetail)))

	if err != nil || len(got) != 2 {
		t.Fatalf("reports %v err %v", got, err)
	}

	raw, _ := json.Marshal(got[0].Detail)

	if string(raw) != goodJSON {
		t.Fatalf("detail %s", raw)
	}

	if got[1].Detail != nil {
		t.Fatalf("a detail of another row was joined: %+v", got[1].Detail)
	}
}

func TestReadKeepsAnEmptyOptionalListOutOfTheDetail(t *testing.T) {
	minimal := `{["schema"]=2,["category"]="unknown",["site"]="other",["hits"]=1,["sessions"]=1,["stack"]={},["trail"]={}}`
	got, _ := Read(save(list(goodEntry) + details(goodKey, minimal)))
	raw, _ := json.Marshal(got[0].Detail)

	if want := `{"schema":2,"category":"unknown","site":"other","hits":1,"sessions":1}`; string(raw) != want {
		t.Fatalf("detail %s", raw)
	}
}

func TestADetailThatIsNotExactlyTheSchemaIsDroppedAndTheReportStays(t *testing.T) {
	mutate := func(from, to string) string { return strings.Replace(goodDetail, from, to, 1) }
	bad := map[string]string{
		"unknown field":          mutate(`["span"]=0`, `["span"]=0,["error"]="raw"`),
		"schema 1":               mutate(`["schema"]=2`, `["schema"]=1`),
		"schema as text":         mutate(`["schema"]=2`, `["schema"]="2"`),
		"no schema":              mutate(`["schema"]=2,`, ``),
		"no category":            mutate(`["category"]="nil_index",`, ``),
		"no site":                mutate(`["site"]="craft_scan",`, ``),
		"no hits":                mutate(`["hits"]=3,`, ``),
		"no sessions":            mutate(`["sessions"]=2,`, ``),
		"unknown category":       mutate(`nil_index`, `secret`),
		"unknown site":           mutate(`craft_scan`, `Alder`),
		"zero hits":              mutate(`["hits"]=3`, `["hits"]=0`),
		"too many hits":          mutate(`["hits"]=3`, `["hits"]=1000001`),
		"fraction hits":          mutate(`["hits"]=3`, `["hits"]=3.5`),
		"negative hits":          mutate(`["hits"]=3`, `["hits"]=-3`),
		"exponent hits":          mutate(`["hits"]=3`, `["hits"]=3e0`),
		"zero sessions":          mutate(`["sessions"]=2`, `["sessions"]=0`),
		"unknown trigger":        mutate(`OnClick`, `OnWhatever`),
		"lower case trigger":     mutate(`OnClick`, `onclick`),
		"trigger as number":      mutate(`["trigger"]="OnClick"`, `["trigger"]=5`),
		"zero build":             mutate(`["build"]=61000`, `["build"]=0`),
		"huge interface":         mutate(`["interface"]=120000`, `["interface"]=100000000`),
		"flag as number":         mutate(`["combat"]=false`, `["combat"]=0`),
		"flag as text":           mutate(`["synced"]=true`, `["synced"]="true"`),
		"unknown group":          mutate(`raid"`, `guild"`),
		"size 20":                mutate(`["size"]=25`, `["size"]=20`),
		"size as text":           mutate(`["size"]=25`, `["size"]="25"`),
		"unknown role":           mutate(`officer`, `leader`),
		"unknown loot method":    mutate(`master`, `thief`),
		"unknown instance":       mutate(`["instance"]="raid"`, `["instance"]="dungeon"`),
		"unknown panel":          mutate(`crafts"`, `bank"`),
		"negative span":          mutate(`["span"]=0`, `["span"]=-1`),
		"huge span":              mutate(`["span"]=0`, `["span"]=31536001`),
		"stack as text":          mutate(`["stack"]={"Crafts.lua:12","UI.lua:99"}`, `["stack"]="Crafts.lua:12"`),
		"unknown stack file":     mutate(`Crafts.lua:12`, `Player.lua:12`),
		"stack path":             mutate(`Crafts.lua:12`, `C:\\Users\\Alder\\Crafts.lua:12`),
		"stack without line":     mutate(`Crafts.lua:12`, `Crafts.lua`),
		"stack line zero":        mutate(`Crafts.lua:12`, `Crafts.lua:0`),
		"stack line too long":    mutate(`Crafts.lua:12`, `Crafts.lua:100000`),
		"stack with a context":   mutate(`Crafts.lua:12`, `slash@Crafts.lua:12`),
		"seven stack entries":    mutate(`{"Crafts.lua:12","UI.lua:99"}`, `{"UI.lua:1","UI.lua:2","UI.lua:3","UI.lua:4","UI.lua:5","UI.lua:6","UI.lua:7"}`),
		"stack with a stray key": mutate(`{"Crafts.lua:12","UI.lua:99"}`, `{"Crafts.lua:12",["x"]="Alder"}`),
		"trail entry is text":    mutate(`{["event"]="loot",["ago"]=0}`, `"loot"`),
		"trail unknown event":    mutate(`["event"]="loot"`, `["event"]="Alder"`),
		"trail extra field":      mutate(`["ago"]=0}`, `["ago"]=0,["who"]="Alder"}`),
		"trail without ago":      mutate(`["event"]="loot",["ago"]=0`, `["event"]="loot"`),
		"trail ago too old":      mutate(`["ago"]=0}`, `["ago"]=3601}`),
		"trail ago negative":     mutate(`["ago"]=0}`, `["ago"]=-1}`),
		"nine trail entries":     mutate(`{["event"]="loot",["ago"]=0}`, strings.Repeat(`{["event"]="loot",["ago"]=0},`, 8)),
		"detail is text":         `"detail"`,
	}

	for name, detail := range bad {
		got, err := Read(save(list(goodEntry) + details(goodKey, detail)))

		if err != nil || len(got) != 1 || got[0].Detail != nil || got[0].Context != "CHAT_MSG_SYSTEM@ClientAdapter.lua:1084" {
			t.Errorf("%s: kept %+v err %v", name, got, err)
		}
	}

	// A bad detail leaves the valid detail of another row alone.
	other := `{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="slash"},`
	got, _ := Read(save(list(goodEntry, other) + details(goodKey, bad["unknown field"], "0.14.9|slash", goodDetail)))

	if len(got) != 2 || got[0].Detail != nil || got[1].Detail == nil {
		t.Fatalf("one bad detail changed another: %+v", got)
	}
}

func TestEveryEnumValueOfTheContractPasses(t *testing.T) {
	// base is the smallest valid detail. one replaces or adds a single field of it.
	one := func(field, value string) string {
		fields := map[string]string{"schema": "2", "category": `"unknown"`, "site": `"other"`, "hits": "1", "sessions": "1"}
		fields[field] = value

		var b strings.Builder

		for key, v := range fields {
			fmt.Fprintf(&b, `[%q]=%s,`, key, v)
		}

		return `{` + b.String() + `}`
	}

	for field, enum := range map[string][]string{
		"category":   categories,
		"site":       sites,
		"trigger":    triggers,
		"group":      groups,
		"role":       roles,
		"lootMethod": lootMethods,
		"instance":   instances,
		"panel":      panels,
	} {
		for _, value := range enum {
			if got, _ := Read(save(list(goodEntry) + details(goodKey, one(field, fmt.Sprintf("%q", value))))); len(got) != 1 || got[0].Detail == nil {
				t.Errorf("%s %s: refused", field, value)
			}
		}
	}

	for _, size := range sizes {
		if got, _ := Read(save(list(goodEntry) + details(goodKey, one("size", fmt.Sprint(size))))); got[0].Detail == nil {
			t.Errorf("size %d refused", size)
		}
	}

	for _, trigger := range []string{"PLAYER_TARGET_CHANGED", "UNIT_SPELLCAST_SENT", "READY_CHECK_FINISHED", "OnCheckButtonClicked", "OnEscapePressed", "claims", "GET_ITEM_INFO_RECEIVED", "CHAT_MSG_SYSTEM", "slash"} {
		if !slices.Contains(triggers, trigger) {
			t.Errorf("trigger %s is missing", trigger)
		}
	}
}

func TestAnOptOutSendsNoDetailEither(t *testing.T) {
	got, err := Read(save(`["diagnostics_disabled"]=true,` + list(goodEntry) + details(goodKey, goodDetail)))

	if err != nil || len(got) != 0 {
		t.Fatalf("reports %v err %v", got, err)
	}

	got, _ = Read(save(details(goodKey, goodDetail)))

	if len(got) != 0 {
		t.Fatalf("a detail with no retained report was sent: %v", got)
	}
}

func TestADetailTableThatIsNotATableChangesNothing(t *testing.T) {
	got, err := Read(save(list(goodEntry) + `["diagnostic_details"]="x",`))

	if err != nil || len(got) != 1 || got[0].Detail != nil {
		t.Fatalf("reports %+v err %v", got, err)
	}
}

func sendHits(t *testing.T, r *Reporter, c *fakeSender, path string, at time.Time, hits int, extra string) {
	t.Helper()

	detail := strings.Replace(goodDetail, `["hits"]=3`, fmt.Sprintf(`["hits"]=%d`, hits), 1)
	detail = strings.Replace(detail, `["ago"]=4`, fmt.Sprintf(`["ago"]=%d`, hits%3000), 1)
	detail = strings.Replace(detail, `["span"]=0`, fmt.Sprintf(`["span"]=%d`, hits), 1)
	detail = strings.Replace(detail, `["panel"]="crafts"`, `["panel"]="`+panels[hits%len(panels)]+`"`, 1)

	if extra != "" {
		detail = extra
	}

	write(t, path, save(list(goodEntry)+details(goodKey, detail)), at)

	if err := r.Send(context.Background(), c, []string{path}, at); err != nil {
		t.Fatal(err)
	}
}

func TestVolatileDetailAndCountsDoNotSendAgainUntilAMilestoneOrANewShape(t *testing.T) {
	path := filepath.Join(t.TempDir(), "TigerQuartermaster.lua")
	now := time.Unix(1_800_000_000, 0)
	c := &fakeSender{}
	r := &Reporter{File: InstallerSentFile}

	// The call count after each save, with the hits of the save.
	for _, step := range []struct{ hits, calls int }{
		{1, 1}, {2, 1}, {3, 1}, {4, 1}, {5, 2}, {6, 2}, {24, 2}, {25, 3}, {26, 3}, {99, 3}, {100, 4}, {101, 4}, {5000, 4}, {1_000_000, 4},
	} {
		now = now.Add(time.Minute)
		sendHits(t, r, c, path, now, step.hits, "")

		if len(c.calls) != step.calls {
			t.Fatalf("hits %d: %d calls, want %d", step.hits, len(c.calls), step.calls)
		}
	}

	last := c.calls[len(c.calls)-1][0].Detail

	if last.Hits != 100 {
		t.Fatalf("the last send is the one at the milestone: hits %d", last.Hits)
	}

	for name, change := range map[string][2]string{
		"combat":   {`["combat"]=false`, `["combat"]=true`},
		"build":    {`["build"]=61000`, `["build"]=61001`},
		"category": {`"nil_index"`, `"nil_call"`},
		"site":     {`"craft_scan"`, `"strategy_load"`},
		"trigger":  {`"OnClick"`, `"OnShow"`},
		"stack":    {`"UI.lua:99"`, `"UI.lua:100"`},
	} {
		before := len(c.calls)
		now = now.Add(time.Minute)
		sendHits(t, r, c, path, now, 100, strings.Replace(strings.Replace(goodDetail, `["hits"]=3`, `["hits"]=100`, 1), change[0], change[1], 1))

		if len(c.calls) != before+1 {
			t.Errorf("a new %s was not sent", name)
		}

		sendHits(t, r, c, path, now.Add(time.Second), 100, strings.Replace(strings.Replace(goodDetail, `["hits"]=3`, `["hits"]=100`, 1), change[0], change[1], 1))
	}

	// A new addon version is a new report.
	before := len(c.calls)
	now = now.Add(time.Minute)
	write(t, path, save(list(strings.Replace(goodEntry, "0.14.9", "0.14.10", 1))), now)
	_ = r.Send(context.Background(), c, []string{path}, now)

	if len(c.calls) != before+1 {
		t.Fatal("a new version was not sent")
	}
}

func TestTheListOrderOfReportsDoesNotSendThemAgain(t *testing.T) {
	path := filepath.Join(t.TempDir(), "TigerQuartermaster.lua")
	now := time.Unix(1_800_000_000, 0)
	c := &fakeSender{}
	r := &Reporter{}
	other := `{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="slash"},`

	write(t, path, save(list(goodEntry, other)), now)
	_ = r.Send(context.Background(), c, []string{path}, now)
	write(t, path, save(list(other, goodEntry)), now.Add(time.Minute))
	_ = r.Send(context.Background(), c, []string{path}, now.Add(time.Minute))

	if len(c.calls) != 1 {
		t.Fatalf("%d calls", len(c.calls))
	}
}

func TestTheUploaderGoesOnlyWithDetail(t *testing.T) {
	old := version.Version

	defer func() { version.Version = old }()

	now := time.Unix(1_800_000_000, 0)
	save := func(name string, src []byte) string {
		path := filepath.Join(t.TempDir(), name)
		write(t, path, src, now)

		return path
	}
	plain := save("plain.lua", []byte(`TigerQuartermasterDB = {`+list(goodEntry)+`}`))
	detailed := save("detail.lua", []byte(`TigerQuartermasterDB = {`+list(goodEntry)+details(goodKey, goodDetail)+`}`))

	version.Version = "0.8.6"
	c := &fakeSender{}
	_ = (&Reporter{File: SentFile}).Send(context.Background(), c, []string{plain, detailed}, now)
	_ = (&Reporter{File: InstallerSentFile}).Send(context.Background(), c, []string{detailed}, now)
	_ = (&Reporter{}).Send(context.Background(), c, []string{detailed}, now)

	if len(c.calls) != 4 || c.uploaders[0] != nil {
		t.Fatalf("a plain batch carries no uploader: %v", c.uploaders)
	}

	if u := c.uploaders[1]; u == nil || *u != (api.DiagnosticUploader{Kind: "officer", Version: "0.8.6"}) {
		t.Fatalf("uploader %+v", u)
	}

	if u := c.uploaders[2]; u == nil || u.Kind != "member" {
		t.Fatalf("uploader %+v", u)
	}

	if c.uploaders[3] != nil {
		t.Fatalf("a reporter with no kind named itself: %+v", c.uploaders[3])
	}

	version.Version = "dev"
	c = &fakeSender{}
	_ = (&Reporter{File: SentFile}).Send(context.Background(), c, []string{detailed}, now)

	if len(c.calls) != 1 || c.uploaders[0] != nil {
		t.Fatalf("a dev build has no release version to send: %+v", c.uploaders)
	}
}

const (
	goodQA = `{["seconds"]=600,["frames"]=36000,["stalls"]=2,["frame_max_ms"]=95,["events"]=1200,["slow_events"]=3,["slow_max_ms"]=40,` +
		`["restricted"]=0,["messages_in"]=10,["messages_out"]=100000000,["memory_high_kb"]=51200}`
	goodQAJSON = `{"seconds":600,"frames":36000,"stalls":2,"frame_max_ms":95,"events":1200,"slow_events":3,"slow_max_ms":40,` +
		`"restricted":0,"messages_in":10,"messages_out":100000000,"memory_high_kb":51200}`
)

func qaTable(pairs ...string) string {
	return strings.Replace(details(pairs...), "diagnostic_details", "diagnostic_qa", 1)
}

func TestReadJoinsTheQAOfAValidDetailByTheExactKey(t *testing.T) {
	got, err := Read(save(list(goodEntry) + details(goodKey, goodDetail) + qaTable(goodKey, goodQA)))

	if err != nil || len(got) != 1 || got[0].Detail == nil {
		t.Fatalf("reports %v err %v", got, err)
	}

	raw, _ := json.Marshal(got[0].Detail.QA)

	if string(raw) != goodQAJSON {
		t.Fatalf("qa %s", raw)
	}

	out, _ := json.Marshal(got[0].Detail)

	if !strings.HasSuffix(string(out), `,"qa":`+goodQAJSON+`}`) {
		t.Fatalf("detail %s", out)
	}

	got, _ = Read(save(list(goodEntry) + details(goodKey, goodDetail) + qaTable("0.14.9|slash", goodQA, "0.14.8|CHAT_MSG_SYSTEM@ClientAdapter.lua:1084", goodQA)))

	if got[0].Detail == nil || got[0].Detail.QA != nil {
		t.Fatalf("a QA of another row was joined: %+v", got[0].Detail)
	}
}

func TestAQAThatIsNotExactlyTheElevenCountersIsDroppedAndTheDetailStays(t *testing.T) {
	mutate := func(from, to string) string { return strings.Replace(goodQA, from, to, 1) }
	bad := map[string]string{
		"unknown field":   mutate(`["restricted"]=0`, `["restricted"]=0,["name"]=1`),
		"missing field":   mutate(`["restricted"]=0,`, ``),
		"missing first":   mutate(`["seconds"]=600,`, ``),
		"empty":           `{}`,
		"negative":        mutate(`["frames"]=36000`, `["frames"]=-1`),
		"too big":         mutate(`["messages_out"]=100000000`, `["messages_out"]=100000001`),
		"ten digits":      mutate(`["frames"]=36000`, `["frames"]=1000000000`),
		"fraction":        mutate(`["frames"]=36000`, `["frames"]=1.5`),
		"exponent":        mutate(`["frames"]=36000`, `["frames"]=1e3`),
		"text number":     mutate(`["frames"]=36000`, `["frames"]="36000"`),
		"boolean":         mutate(`["stalls"]=2`, `["stalls"]=true`),
		"nested table":    mutate(`["stalls"]=2`, `["stalls"]={}`),
		"list entry":      mutate(`["stalls"]=2,`, `["stalls"]=2,5,`),
		"number key":      mutate(`["stalls"]=2,`, `["stalls"]=2,[7]=1,`),
		"camel case name": mutate(`frame_max_ms`, `frameMaxMs`),
		"qa is text":      `"qa"`,
	}

	for name, qa := range bad {
		got, err := Read(save(list(goodEntry) + details(goodKey, goodDetail) + qaTable(goodKey, qa)))

		if err != nil || len(got) != 1 || got[0].Detail == nil || got[0].Detail.QA != nil {
			t.Errorf("%s: kept %+v err %v", name, got, err)
			continue
		}

		raw, _ := json.Marshal(got[0].Detail)

		if string(raw) != goodJSON {
			t.Errorf("%s: the detail changed: %s", name, raw)
		}
	}
}

func TestTheQAEdgesPass(t *testing.T) {
	for _, value := range []string{"0", "100000000"} {
		var b strings.Builder

		for _, key := range qaFields {
			fmt.Fprintf(&b, `[%q]=%s,`, key, value)
		}

		got, _ := Read(save(list(goodEntry) + details(goodKey, goodDetail) + qaTable(goodKey, `{`+b.String()+`}`)))

		if got[0].Detail == nil || got[0].Detail.QA == nil {
			t.Errorf("%s: refused", value)
		}
	}
}

func TestAQAWithoutAValidDetailOrWithAnOptOutIsNeverSent(t *testing.T) {
	badDetail := strings.Replace(goodDetail, `["span"]=0`, `["span"]=0,["error"]="raw"`, 1)

	for name, src := range map[string][]byte{
		"no detail":      save(list(goodEntry) + qaTable(goodKey, goodQA)),
		"invalid detail": save(list(goodEntry) + details(goodKey, badDetail) + qaTable(goodKey, goodQA)),
		"qa table text":  save(list(goodEntry) + details(goodKey, goodDetail) + `["diagnostic_qa"]="x",`),
	} {
		got, err := Read(src)

		if err != nil || len(got) != 1 || (got[0].Detail != nil && (name != "qa table text" || got[0].Detail.QA != nil)) {
			t.Errorf("%s: %+v err %v", name, got, err)
		}
	}

	got, err := Read(save(`["diagnostics_disabled"]=true,` + list(goodEntry) + details(goodKey, goodDetail) + qaTable(goodKey, goodQA)))

	if err != nil || len(got) != 0 {
		t.Fatalf("an opt-out sent %v err %v", got, err)
	}
}

func TestTheQAIsVolatileAndDoesNotSendAgain(t *testing.T) {
	read := func(qa string) []api.DiagnosticReport {
		got, _ := Read(save(list(goodEntry) + details(goodKey, goodDetail) + qaTable(goodKey, qa)))

		return got
	}

	if fingerprint(read(goodQA)) != fingerprint(read(strings.Replace(goodQA, `["frames"]=36000`, `["frames"]=1`, 1))) {
		t.Fatal("a changed counter made another batch")
	}
}
