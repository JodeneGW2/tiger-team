package syncer

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

const testArchiveState = `{"schema":2,"acked":{},"guild":"Tiger Team",
"raid":{"id":512,"title":"Wednesday raid","starts_at":1795651200,"ends_at":1795658400},
"records":{
  "incidents":[{"id":7,"kind":"wrong_delivery","raid_id":512,"item":"Helm","summary":"Helm: given to Birch Vale.","resolution":null}],
  "bench_marks":[{"kind":"bench","raid_id":512,"member":"Cedar Moss","from_minute":0,"to_minute":90}],
  "corrections":[{"id":3,"kind":"correction","raid_id":400,"item":"Ring","summary":"Ring: traded back.","resolution":null}]
}}`

func readArchive(t *testing.T, path string) []ArchiveLine {
	t.Helper()

	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}

	defer f.Close()

	var lines []ArchiveLine

	scanner := bufio.NewScanner(f)

	for scanner.Scan() {
		var line ArchiveLine

		if err := json.Unmarshal(scanner.Bytes(), &line); err != nil {
			t.Fatalf("line %q: %v", scanner.Text(), err)
		}

		lines = append(lines, line)
	}

	return lines
}

func keys(lines []ArchiveLine) []string {
	out := make([]string, len(lines))

	for i, line := range lines {
		out[i] = line.Key
	}

	return out
}

func TestSyncFileArchivesEachUploadedEventAndEachRecordOncePerRaid(t *testing.T) {
	srv := &fakeServer{state: testArchiveState}
	s, file, _ := newSyncer(t, srv)

	if err := os.WriteFile(file, []byte(savedVariables(0, 1, 2, 3)), 0o644); err != nil {
		t.Fatal(err)
	}

	for i := 0; i < 2; i++ {
		if _, err := s.SyncFile(context.Background(), file); err != nil {
			t.Fatal(err)
		}
	}

	dir := filepath.Join(s.Store.Dir, "archive")
	raid := readArchive(t, filepath.Join(dir, "raid-512.jsonl"))
	want := []string{"event:q8f3k2abcdefghij:1", "event:q8f3k2abcdefghij:2", "event:q8f3k2abcdefghij:3"}

	if got := keys(raid); len(got) != 5 || strings.Join(got[:3], ",") != strings.Join(want, ",") || !strings.HasPrefix(got[3], "record:bench_marks:") || !strings.HasPrefix(got[4], "record:incidents:") {
		t.Fatalf("raid 512 archive: %v", got)
	}

	var ev struct {
		Seq  int64  `json:"seq"`
		Kind string `json:"kind"`
	}

	if err := json.Unmarshal(raid[0].Data, &ev); err != nil || ev.Seq != 1 || ev.Kind != "roster" || raid[0].Type != "event" || raid[0].InstallID != "q8f3k2abcdefghij" {
		t.Fatalf("event line: %+v %v", raid[0], err)
	}

	if other := readArchive(t, filepath.Join(dir, "raid-400.jsonl")); len(other) != 1 || other[0].Category != "corrections" {
		t.Fatalf("a record goes to the file of its own raid: %+v", other)
	}
}

func TestArchiveOnlyGrows(t *testing.T) {
	a := Archive{Dir: filepath.Join(t.TempDir(), "archive")}
	now := time.Date(2026, 11, 20, 0, 0, 0, 0, time.UTC)

	if err := a.Records(json.RawMessage(testArchiveState), now); err != nil {
		t.Fatal(err)
	}

	path := filepath.Join(a.Dir, "raid-512.jsonl")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	// The incident gets its resolution: a new line; the old line stays as it was.
	resolved := strings.Replace(testArchiveState, `"summary":"Helm: given to Birch Vale.","resolution":null`, `"summary":"Helm: given to Birch Vale.","resolution":"Traded back."`, 1)

	if err := a.Records(json.RawMessage(resolved), now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}

	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	if !strings.HasPrefix(string(after), string(before)) || len(readArchive(t, path)) != 3 {
		t.Fatalf("the archive must keep every old line and add the new one:\n%s", after)
	}

	// A cut last line stays, and the next line starts on its own line.
	if err := os.WriteFile(path, append(after, []byte(`{"key":"cut`)...), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := a.Events("install-x", []Event{{Seq: 9, Raw: json.RawMessage(`{"seq":9,"kind":"roster","at":1795651300}`)}}, json.RawMessage(testArchiveState), now); err != nil {
		t.Fatal(err)
	}

	text, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(string(text), "{\"key\":\"cut\n{\"key\":\"event:install-x:9\"") {
		t.Fatalf("the cut line must stay and the event must follow it on a new line:\n%s", text)
	}
}

func TestEventsOutsideTheRaidWindowGoToNoRaid(t *testing.T) {
	a := Archive{Dir: filepath.Join(t.TempDir(), "archive")}

	if err := a.Events("install-x", []Event{{Seq: 1, Raw: json.RawMessage(`{"seq":1,"kind":"roster","at":1700000000}`)}}, json.RawMessage(testArchiveState), time.Now()); err != nil {
		t.Fatal(err)
	}

	if got := keys(readArchive(t, filepath.Join(a.Dir, "no-raid.jsonl"))); len(got) != 1 || got[0] != "event:install-x:1" {
		t.Fatalf("%v", got)
	}

	if _, err := os.Stat(filepath.Join(a.Dir, "raid-512.jsonl")); !os.IsNotExist(err) {
		t.Fatalf("no raid file expected: %v", err)
	}
}

func TestArchiveFilesAnEventByItsOwnRaidWhenTwoRaidsRunTogether(t *testing.T) {
	dir := t.TempDir()
	a := Archive{Dir: dir}
	state := json.RawMessage(testArchiveState)
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	events := []Event{
		{Seq: 1, Raw: json.RawMessage(`{"seq":1,"kind":"roster","at":1795651800,"raid_id":513,"package_id":"p513-3"}`)},
		{Seq: 2, Raw: json.RawMessage(`{"seq":2,"kind":"roster","at":1795651800,"raid_id":512,"package_id":"p512-3"}`)},
		{Seq: 3, Raw: json.RawMessage(`{"seq":3,"kind":"roster","at":1795651800}`)},
	}

	if err := a.Events("install-one-0123456789", events, state, now); err != nil {
		t.Fatal(err)
	}

	other := readArchive(t, filepath.Join(dir, "raid-513.jsonl"))
	own := readArchive(t, filepath.Join(dir, "raid-512.jsonl"))

	if got := strings.Join(keys(other), ","); got != "event:install-one-0123456789:1" {
		t.Fatalf("raid 513 file has %s", got)
	}

	if got := strings.Join(keys(own), ","); got != "event:install-one-0123456789:2,event:install-one-0123456789:3" {
		t.Fatalf("raid 512 file has %s", got)
	}
}

func TestTheRaidWindowIsHalfAnHourBeforeAndSixHoursAfter(t *testing.T) {
	const start, end = 1795651200, 1795658400

	for name, tc := range map[string]struct {
		at   int64
		file string
	}{
		"45 minutes before": {start - 45*60, "no-raid.jsonl"},
		"20 minutes before": {start - 20*60, "raid-512.jsonl"},
		"5h59m after end":   {end + 5*3600 + 59*60, "raid-512.jsonl"},
		"6h01m after end":   {end + 6*3600 + 60, "no-raid.jsonl"},
	} {
		t.Run(name, func(t *testing.T) {
			a := Archive{Dir: filepath.Join(t.TempDir(), "archive")}
			raw := json.RawMessage(`{"seq":1,"kind":"roster","at":` + strconv.FormatInt(tc.at, 10) + `}`)

			if err := a.Events("install-x", []Event{{Seq: 1, Raw: raw}}, json.RawMessage(testArchiveState), time.Now()); err != nil {
				t.Fatal(err)
			}

			if _, err := os.Stat(filepath.Join(a.Dir, tc.file)); err != nil {
				t.Fatalf("want the event in %s: %v", tc.file, err)
			}
		})
	}
}
