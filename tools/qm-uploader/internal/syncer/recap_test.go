package syncer

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/combatlog"
	"tigerteam.gg/qm-uploader/internal/wow"
)

// fakeTail returns one scripted result for each Poll.
type fakeTail struct {
	results []fakeResult
	pulls   []combatlog.Pull
}

type fakeResult struct {
	pulls []combatlog.Pull
	err   error
}

func (f *fakeTail) Poll(string, time.Time) (int, error) {
	r := f.results[0]
	f.results = f.results[1:]
	f.pulls = append(f.pulls, r.pulls...)

	return len(r.pulls), r.err
}

func (f *fakeTail) Pulls() []combatlog.Pull { return f.pulls }

func recapClientDir(t *testing.T) string {
	t.Helper()

	client := filepath.Join(t.TempDir(), "_classic_[beta]_")

	for _, dir := range []string{wow.AddonDir(client), filepath.Join(client, "Logs")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	if err := os.WriteFile(filepath.Join(client, "Logs", "WoWCombatLog.txt"), []byte("x\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	return client
}

func TestRecapKeepsNewPullsWhenThePollAlsoFails(t *testing.T) {
	client := recapClientDir(t)
	target := filepath.Join(wow.AddonDir(client), RecapDataFile)
	tail := &fakeTail{results: []fakeResult{
		{pulls: []combatlog.Pull{{Boss: "First", StartedAt: 100}}},
		// The poll found a pull and then failed. The pull must still reach the file.
		{pulls: []combatlog.Pull{{Boss: "Second", StartedAt: 200}}, err: errors.New("read failed")},
		{},
	}}
	r := &Recap{newTail: func() logTail { return tail }}
	now := time.Unix(1000, 0)

	if err := r.Sync([]string{client}, now); err != nil {
		t.Fatal(err)
	}

	first, err := os.ReadFile(target)

	if err != nil || !strings.Contains(string(first), `"First"`) {
		t.Fatalf("first file: %v\n%s", err, first)
	}

	if err := r.Sync([]string{client}, now); err == nil || !strings.Contains(err.Error(), "read failed") {
		t.Fatalf("the failure was lost: %v", err)
	}

	// The next pass has no news and no error, and it writes the pull of the failed pass.
	if err := r.Sync([]string{client}, now); err != nil {
		t.Fatal(err)
	}

	second, _ := os.ReadFile(target)

	if !strings.Contains(string(second), `"Second"`) {
		t.Fatalf("a pull that came with an error was not written:\n%s", second)
	}
}

func TestRecapWorksInAFolderWithGlobCharacters(t *testing.T) {
	client := recapClientDir(t)

	log := "12/6/2026 20:00:00.000-5  ENCOUNTER_START,1,\"Boss\",9,10,533\n" +
		"12/6/2026 20:00:10.000-5  ENCOUNTER_END,1,\"Boss\",9,10,1,10000\n"

	if err := os.WriteFile(filepath.Join(client, "Logs", "WoWCombatLog.txt"), []byte(log), 0o644); err != nil {
		t.Fatal(err)
	}

	var r Recap

	if err := r.Sync([]string{client, ""}, time.Now()); err != nil {
		t.Fatal(err)
	}

	data, err := os.ReadFile(filepath.Join(wow.AddonDir(client), RecapDataFile))

	if err != nil || !strings.Contains(string(data), `"Boss"`) {
		t.Fatalf("%v\n%s", err, data)
	}
}

func TestRecapReadsEveryLogOfTheNight(t *testing.T) {
	client := recapClientDir(t)
	logs := filepath.Join(client, "Logs")
	line := func(boss string, minute int) string {
		return "12/6/2026 20:" + string(rune('0'+minute/10)) + string(rune('0'+minute%10)) + ":00.000-5  ENCOUNTER_START,1,\"" + boss + "\",9,10,533\n" +
			"12/6/2026 20:" + string(rune('0'+minute/10)) + string(rune('0'+minute%10)) + ":10.000-5  ENCOUNTER_END,1,\"" + boss + "\",9,10,1,10000\n"
	}
	first := filepath.Join(logs, "WoWCombatLog-120626_200000.txt")
	second := filepath.Join(logs, "WoWCombatLog-120626_203000.txt")

	if err := os.WriteFile(first, []byte(line("Early Boss", 5)), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(second, []byte(line("Late Boss", 35)), 0o644); err != nil {
		t.Fatal(err)
	}

	now := time.Now()

	if err := os.Chtimes(first, now.Add(-time.Hour), now.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}

	if err := os.Chtimes(second, now, now); err != nil {
		t.Fatal(err)
	}

	// The plain log of recapClientDir is old and holds no pull.
	old := now.Add(-48 * time.Hour)

	if err := os.Chtimes(filepath.Join(logs, "WoWCombatLog.txt"), old, old); err != nil {
		t.Fatal(err)
	}

	var r Recap

	if err := r.Sync([]string{client}, now); err != nil {
		t.Fatal(err)
	}

	data, err := os.ReadFile(filepath.Join(wow.AddonDir(client), RecapDataFile))

	if err != nil || !strings.Contains(string(data), `"Early Boss"`) || !strings.Contains(string(data), `"Late Boss"`) {
		t.Fatalf("a pull of the older log is missing: %v\n%s", err, data)
	}
}

func TestRecapWritesTheGoodLogsWhenAnOlderLogFails(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can read a file with no permissions")
	}

	client := recapClientDir(t)
	logs := filepath.Join(client, "Logs")
	broken := filepath.Join(logs, "WoWCombatLog-120626_200000.txt")
	newest := filepath.Join(logs, "WoWCombatLog-120626_203000.txt")
	pull := "12/6/2026 20:35:00.000-5  ENCOUNTER_START,1,\"Late Boss\",9,10,533\n" +
		"12/6/2026 20:35:10.000-5  ENCOUNTER_END,1,\"Late Boss\",9,10,1,10000\n"

	if err := os.WriteFile(broken, []byte("x\n"), 0o000); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(newest, []byte(pull), 0o644); err != nil {
		t.Fatal(err)
	}

	now := time.Now()
	old := now.Add(-48 * time.Hour)

	for path, at := range map[string]time.Time{broken: now.Add(-time.Hour), newest: now, filepath.Join(logs, "WoWCombatLog.txt"): old} {
		if err := os.Chtimes(path, at, at); err != nil {
			t.Fatal(err)
		}
	}

	var r Recap

	if err := r.Sync([]string{client}, now); err == nil {
		t.Fatal("the error of the broken log is lost")
	}

	data, err := os.ReadFile(filepath.Join(wow.AddonDir(client), RecapDataFile))

	if err != nil || !strings.Contains(string(data), `"Late Boss"`) {
		t.Fatalf("one broken log stopped the write of the others: %v\n%s", err, data)
	}
}
