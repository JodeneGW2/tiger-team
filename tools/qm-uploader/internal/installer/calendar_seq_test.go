package installer

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const (
	calRevision2 = "k1-0000000000000000000000000000000000000000000000000000000000000002"
	calRevision3 = "k1-0000000000000000000000000000000000000000000000000000000000000003"
	luaMaxSafe   = int64(9007199254740991)
)

var (
	testSeqLine         = regexp.MustCompile(`(?m)^  \["seq"\] = (-?\d+),$`)
	testGeneratedAtLine = regexp.MustCompile(`(?m)^  \["generated_at"\] = (-?\d+),$`)
)

func calSnapshotAt(rev, title string) string {
	return strings.Replace(calSnapshot(title, "Ana"), calRevision, rev, 1)
}

func restartInstaller(i *Installer) (*Installer, *watcher) {
	restarted := *i
	restarted.Store = &config.Store{Dir: i.Store.Dir}
	return &restarted, setupWatcher()
}

func readCalendarInt(t *testing.T, text string, pattern *regexp.Regexp, field string) int64 {
	t.Helper()
	match := pattern.FindStringSubmatch(text)
	if match == nil {
		t.Fatalf("missing top-level %s in calendar file:\n%s", field, text)
	}
	value, err := strconv.ParseInt(match[1], 10, 64)
	if err != nil {
		t.Fatalf("invalid %s %q: %v", field, match[1], err)
	}
	return value
}

func requireSlotsMatchCalendar(t *testing.T, client string) string {
	t.Helper()
	files := calendarFiles(t, client)
	for n, slot := range files[1:] {
		if slot != files[0] {
			t.Fatalf("slot %d differs from CalendarData.lua", n+1)
		}
	}
	return files[0]
}

func TestCalendarSeqIncreasesAcrossRestartClockRollbackAndSameMillisecond(t *testing.T) {
	i, clients, script, w, now := calendarPC(t)
	step(t, i, w, now)
	first := requireSlotsMatchCalendar(t, clients[0])
	seq1 := readCalendarInt(t, first, testSeqLine, "seq")
	if seq1 != now.UnixMilli() {
		t.Fatalf("initial seq = %d, want %d", seq1, now.UnixMilli())
	}

	restarted, w2 := restartInstaller(i)
	earlier := now.Add(-5 * time.Minute)
	script.snapshot = func() (int, string) { return http.StatusOK, calSnapshotAt(calRevision2, "Stockade") }
	step(t, restarted, w2, earlier)
	second := requireSlotsMatchCalendar(t, clients[0])
	seq2 := readCalendarInt(t, second, testSeqLine, "seq")
	gen2 := readCalendarInt(t, second, testGeneratedAtLine, "generated_at")
	if seq2 <= seq1 {
		t.Fatalf("seq after restart and clock rollback did not increase: got %d, prev %d", seq2, seq1)
	}
	if gen2 != earlier.Unix() {
		t.Fatalf("generated_at = %d, want actual rolled-back clock %d", gen2, earlier.Unix())
	}

	w2.nextRefresh = time.Time{}
	script.snapshot = func() (int, string) { return http.StatusOK, calSnapshotAt(calRevision3, "Gnomeregan") }
	step(t, restarted, w2, earlier)
	third := requireSlotsMatchCalendar(t, clients[0])
	seq3 := readCalendarInt(t, third, testSeqLine, "seq")
	if seq3 <= seq2 {
		t.Fatalf("seq on same-millisecond changed export did not increase: got %d, prev %d", seq3, seq2)
	}

	beforeInfo, err := os.Stat(calendarFile(clients[0]))
	if err != nil {
		t.Fatal(err)
	}
	w2.nextRefresh = time.Time{}
	step(t, restarted, w2, earlier.Add(time.Minute))
	afterInfo, err := os.Stat(calendarFile(clients[0]))
	if err != nil {
		t.Fatal(err)
	}
	if !afterInfo.ModTime().Equal(beforeInfo.ModTime()) || readCalendarFile(t, clients[0]) != third {
		t.Fatal("unchanged export rewrote CalendarData.lua or changed its seq")
	}
}

func TestCalendarSeqRecoversFloorFromExistingFileAndCourierSlotWithoutState(t *testing.T) {
	for _, deleteMain := range []bool{false, true} {
		name := "from CalendarData.lua"
		if deleteMain {
			name = "from courier slot"
		}
		t.Run(name, func(t *testing.T) {
			i, clients, script, w, _ := calendarPC(t)
			high := time.Unix(2500000000, 0)
			step(t, i, w, high)
			seqHigh := readCalendarInt(t, requireSlotsMatchCalendar(t, clients[0]), testSeqLine, "seq")

			if err := i.Store.DeleteCalendarState(); err != nil {
				t.Fatal(err)
			}
			if deleteMain {
				if err := os.Remove(calendarFile(clients[0])); err != nil {
					t.Fatal(err)
				}
			}

			restarted, w2 := restartInstaller(i)
			earlier := time.Unix(1795651000, 0)
			script.snapshot = func() (int, string) { return http.StatusOK, calSnapshotAt(calRevision2, "Stockade") }
			step(t, restarted, w2, earlier)
			next := requireSlotsMatchCalendar(t, clients[0])
			seqNext := readCalendarInt(t, next, testSeqLine, "seq")
			if seqNext != seqHigh+1 {
				t.Fatalf("seq = %d, want %d above persisted disk floor", seqNext, seqHigh+1)
			}
		})
	}
}

func TestCalendarSeqSurvivesKeyChangeAndBindingChangeAcrossRollback(t *testing.T) {
	i, clients, script, w, now := calendarPC(t, signupCommand(calSignup))
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	seq1 := readCalendarInt(t, requireSlotsMatchCalendar(t, clients[0]), testSeqLine, "seq")

	orders := orderState(t, i)
	orders.Binding = nil
	if err := i.Store.SaveOrdersState(orders); err != nil {
		t.Fatal(err)
	}
	c, err := i.NewClient(testKey)
	if err != nil {
		t.Fatal(err)
	}
	earlier := now.Add(-10 * time.Minute)
	if err := i.syncCalendar(context.Background(), c, w, &orders, testKey, earlier, false); err != nil {
		t.Fatal(err)
	}
	seq2 := readCalendarInt(t, requireSlotsMatchCalendar(t, clients[0]), testSeqLine, "seq")
	if seq2 <= seq1 {
		t.Fatalf("seq after binding change and rollback = %d, want > %d", seq2, seq1)
	}

	if err := i.keep(otherKey, clients); err != nil {
		t.Fatal(err)
	}
	requireCalendarFiles(t, clients[0], "Deadmines", false)
	restarted, w2 := restartInstaller(i)
	script.snapshot = func() (int, string) { return http.StatusOK, calSnapshotAt(calRevision2, "Stockade") }
	step(t, restarted, w2, earlier.Add(-time.Minute))
	seq3 := readCalendarInt(t, requireSlotsMatchCalendar(t, clients[0]), testSeqLine, "seq")
	if seq3 <= seq2 {
		t.Fatalf("seq after key change and rollback = %d, want > %d", seq3, seq2)
	}
}

func TestCalendarSeqStaysWithinSafeLuaIntegers(t *testing.T) {
	i, clients, script, w, _ := calendarPC(t)
	step(t, i, w, time.Unix(0, 0))
	seq1 := readCalendarInt(t, requireSlotsMatchCalendar(t, clients[0]), testSeqLine, "seq")
	if seq1 < 1 || seq1 > luaMaxSafe {
		t.Fatalf("seq at unix zero = %d, want in [1, %d]", seq1, luaMaxSafe)
	}

	w.nextRefresh = time.Time{}
	script.snapshot = func() (int, string) { return http.StatusOK, calSnapshotAt(calRevision2, "Stockade") }
	step(t, i, w, time.Unix(-60, 0))
	seq2 := readCalendarInt(t, requireSlotsMatchCalendar(t, clients[0]), testSeqLine, "seq")
	if seq2 <= seq1 || seq2 > luaMaxSafe {
		t.Fatalf("seq at negative unix time = %d, want in (%d, %d]", seq2, seq1, luaMaxSafe)
	}
	if gen2 := readCalendarInt(t, readCalendarFile(t, clients[0]), testGeneratedAtLine, "generated_at"); gen2 != -60 {
		t.Fatalf("generated_at = %d, want -60", gen2)
	}

	w.nextRefresh = time.Time{}
	farFuture := time.Date(9999, 12, 31, 23, 59, 59, 0, time.UTC)
	script.snapshot = func() (int, string) { return http.StatusOK, calSnapshotAt(calRevision3, "Gnomeregan") }
	step(t, i, w, farFuture)
	third := requireSlotsMatchCalendar(t, clients[0])
	seq3 := readCalendarInt(t, third, testSeqLine, "seq")
	if seq3 != farFuture.UnixMilli() || seq3 > luaMaxSafe {
		t.Fatalf("seq at year 9999 = %d, want %d <= %d", seq3, farFuture.UnixMilli(), luaMaxSafe)
	}

	w.nextRefresh = time.Time{}
	script.snapshot = func() (int, string) { return http.StatusOK, calSnapshot("Deadmines", "Ana") }
	step(t, i, w, time.Unix(1795651000, 0))
	fourth := requireSlotsMatchCalendar(t, clients[0])
	seq4 := readCalendarInt(t, fourth, testSeqLine, "seq")
	if seq4 != seq3+1 || seq4 > luaMaxSafe {
		t.Fatalf("seq after rollback from year 9999 = %d, want %d <= %d", seq4, seq3+1, luaMaxSafe)
	}

	w.nextRefresh = time.Time{}
	script.snapshot = func() (int, string) { return http.StatusOK, calSnapshotAt(calRevision2, "Stockade") }
	if err := watch(i, w, time.UnixMilli(luaMaxSafe+5000)); err == nil {
		t.Fatal("expected state save error for timestamp past RFC 3339 year 9999")
	}
	if readCalendarFile(t, clients[0]) != fourth {
		t.Fatal("unmarshalable future timestamp altered CalendarData.lua")
	}
}

func TestCalendarSeqFailureRecoveryAndUnsafeFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX directory permissions required")
	}
	i, clients, script, w, now := calendarPC(t)
	step(t, i, w, now)
	first := requireSlotsMatchCalendar(t, clients[0])
	seq1 := readCalendarInt(t, first, testSeqLine, "seq")

	t.Run("state save failure leaves CalendarData.lua untouched", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root bypasses directory permissions")
		}
		if err := os.Chmod(i.Store.Dir, 0o500); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Chmod(i.Store.Dir, 0o700) }()
		w.nextRefresh = time.Time{}
		script.snapshot = func() (int, string) { return http.StatusOK, calSnapshotAt(calRevision2, "Stockade") }
		if err := watch(i, w, now.Add(-time.Minute)); err == nil {
			t.Fatal("expected error when calendar state directory is read-only")
		}
		if got := readCalendarFile(t, clients[0]); got != first {
			t.Fatal("CalendarData.lua changed despite calendar state save failure")
		}
		if err := os.Chmod(i.Store.Dir, 0o700); err != nil {
			t.Fatal(err)
		}
		w.nextRefresh = time.Time{}
		step(t, i, w, now.Add(-time.Minute))
		seq2 := readCalendarInt(t, requireSlotsMatchCalendar(t, clients[0]), testSeqLine, "seq")
		if seq2 <= seq1 {
			t.Fatalf("seq after recovery = %d, want > %d", seq2, seq1)
		}
	})

	t.Run("symlinked CalendarData.lua is refused without following", func(t *testing.T) {
		outside := filepath.Join(t.TempDir(), "outside.lua")
		writeTestFile(t, outside, "TigerQuartermasterCalendar = {\n  [\"seq\"] = 9007199254740991,\n}\n")
		target := filepath.Join(wow.AddonDir(clients[0]), calendarDataFile)
		if err := os.Remove(target); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, target); err != nil {
			t.Skip("symlinks are not available")
		}
		w.nextRefresh = time.Time{}
		script.snapshot = func() (int, string) { return http.StatusOK, calSnapshotAt(calRevision3, "Gnomeregan") }
		err := watch(i, w, now.Add(-2*time.Minute))
		if !errors.Is(err, update.ErrUnsafeInbox) {
			t.Fatalf("expected ErrUnsafeInbox for symlinked CalendarData.lua, got %v", err)
		}
		state := calendarState(t, i)
		rawState, _ := json.Marshal(state)
		if strings.Contains(string(rawState), "9007199254740991") {
			t.Fatal("symlink target poisoned persisted seq floor")
		}
	})

	t.Run("slot failure retry keeps seq and addon dir write failure recovers", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root bypasses directory permissions")
		}
		j, clients2, script2, w2, base := calendarPC(t)
		step(t, j, w2, base)
		s1 := readCalendarInt(t, requireSlotsMatchCalendar(t, clients2[0]), testSeqLine, "seq")

		slot3 := filepath.Dir(slotFile(clients2[0], 3))
		if err := os.RemoveAll(slot3); err != nil {
			t.Fatal(err)
		}
		writeTestFile(t, slot3, "not a folder")
		w2.nextRefresh = time.Time{}
		script2.snapshot = func() (int, string) { return http.StatusOK, calSnapshotAt(calRevision2, "Stockade") }
		if err := watch(j, w2, base.Add(-time.Minute)); !errors.Is(err, update.ErrUnsafeInbox) {
			t.Fatalf("expected ErrUnsafeInbox for blocked slot, got %v", err)
		}
		mainAfterFail := readCalendarFile(t, clients2[0])
		s2 := readCalendarInt(t, mainAfterFail, testSeqLine, "seq")
		if s2 != s1+1 {
			t.Fatalf("seq on changed export with failed slot = %d, want %d", s2, s1+1)
		}
		if err := os.Remove(slot3); err != nil {
			t.Fatal(err)
		}
		step(t, j, w2, base.Add(-2*time.Minute))
		if got := requireSlotsMatchCalendar(t, clients2[0]); got != mainAfterFail {
			t.Fatal("slot retry changed CalendarData.lua instead of copying the existing bytes and seq")
		}

		addonDir := wow.AddonDir(clients2[0])
		if err := os.Chmod(addonDir, 0o555); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.Chmod(addonDir, 0o755) }()
		w2.nextRefresh = time.Time{}
		script2.snapshot = func() (int, string) { return http.StatusOK, calSnapshotAt(calRevision3, "Gnomeregan") }
		if err := watch(j, w2, base.Add(-3*time.Minute)); err == nil {
			t.Fatal("expected error when addon folder is read-only")
		}
		if readCalendarFile(t, clients2[0]) != mainAfterFail {
			t.Fatal("failed addon write altered CalendarData.lua")
		}
		if err := os.Chmod(addonDir, 0o755); err != nil {
			t.Fatal(err)
		}
		step(t, j, w2, base.Add(-4*time.Minute))
		s3 := readCalendarInt(t, requireSlotsMatchCalendar(t, clients2[0]), testSeqLine, "seq")
		if s3 <= s2 {
			t.Fatalf("seq after addon write recovery = %d, want > %d", s3, s2)
		}
	})
}

func TestCalendarSeqExhaustionAndUnchangedUpgradePersistence(t *testing.T) {
	i, clients, script, w, now := calendarPC(t)
	step(t, i, w, now)
	initial := requireSlotsMatchCalendar(t, clients[0])
	initialSeq := readCalendarInt(t, initial, testSeqLine, "seq")

	state := calendarState(t, i)
	state.Seq = 0
	if err := i.Store.SaveCalendarState(state); err != nil {
		t.Fatal(err)
	}
	restarted, w2 := restartInstaller(i)
	step(t, restarted, w2, now.Add(-time.Minute))
	if readCalendarFile(t, clients[0]) != initial {
		t.Fatal("unchanged upgrade pass rewrote CalendarData.lua")
	}
	if got := calendarState(t, restarted).Seq; got != initialSeq {
		t.Fatalf("persisted seq after unchanged upgrade pass = %d, want %d", got, initialSeq)
	}

	state = calendarState(t, restarted)
	state.Seq = calendar.MaxSeq
	if err := restarted.Store.SaveCalendarState(state); err != nil {
		t.Fatal(err)
	}
	w2.nextRefresh = time.Time{}
	step(t, restarted, w2, now.Add(-2*time.Minute))
	if readCalendarFile(t, clients[0]) != initial {
		t.Fatal("unchanged export at MaxSeq changed CalendarData.lua")
	}
	w2.nextRefresh = time.Time{}
	script.snapshot = func() (int, string) { return http.StatusOK, calSnapshotAt(calRevision2, "Stockade") }
	if err := watch(restarted, w2, now.Add(-3*time.Minute)); !errors.Is(err, calendar.ErrSeqExhausted) {
		t.Fatalf("changed export at MaxSeq = %v, want ErrSeqExhausted", err)
	}
	if readCalendarFile(t, clients[0]) != initial {
		t.Fatal("exhausted export overwrote CalendarData.lua")
	}
}

func TestCalendarSeqSurvivesRevokedKeyAndClockRollback(t *testing.T) {
	i, clients, script, w, now := calendarPC(t)
	step(t, i, w, now)
	seq1 := readCalendarInt(t, requireSlotsMatchCalendar(t, clients[0]), testSeqLine, "seq")

	script.snapshot = func() (int, string) { return http.StatusUnauthorized, `{"error":"unauthorized"}` }
	w.nextRefresh = time.Time{}
	_ = watch(i, w, now.Add(-time.Minute))
	requireCalendarFiles(t, clients[0], "Deadmines", false)

	if err := i.keep(otherKey, clients); err != nil {
		t.Fatal(err)
	}
	script.snapshot = func() (int, string) { return http.StatusOK, calSnapshotAt(calRevision2, "Stockade") }
	restarted, w2 := restartInstaller(i)
	step(t, restarted, w2, now.Add(-2*time.Minute))
	seq2 := readCalendarInt(t, requireSlotsMatchCalendar(t, clients[0]), testSeqLine, "seq")
	if seq2 != seq1+1 {
		t.Fatalf("seq after 401 revocation, re-key and rollback = %d, want %d", seq2, seq1+1)
	}
}

func TestCalendarSeqUpgradeBeforeFirstSync(t *testing.T) {
	for _, revoke := range []bool{false, true} {
		t.Run("revoke="+strconv.FormatBool(revoke), func(t *testing.T) {
			i, clients, script, w, now := calendarPC(t)
			step(t, i, w, now)
			previous := readCalendarInt(t, requireSlotsMatchCalendar(t, clients[0]), testSeqLine, "seq")
			legacy := calendarState(t, i)
			legacy.Seq = 0
			if revoke {
				writeTestFile(t, calendarFile(clients[0]), calendarPlaceholder)
			}
			if err := i.Store.SaveCalendarState(legacy); err != nil {
				t.Fatal(err)
			}
			if revoke {
				if _, err := i.withdrawOrders(clients, now); err != nil {
					t.Fatal(err)
				}
				requireCalendarFiles(t, clients[0], "Deadmines", false)
			}
			if err := i.keep(otherKey, clients); err != nil {
				t.Fatal(err)
			}
			requireCalendarFiles(t, clients[0], "Deadmines", false)
			script.snapshot = func() (int, string) { return http.StatusOK, calSnapshotAt(calRevision2, "Stockade") }
			restarted, next := restartInstaller(i)
			step(t, restarted, next, now.Add(-time.Minute))
			if got := readCalendarInt(t, requireSlotsMatchCalendar(t, clients[0]), testSeqLine, "seq"); got != previous+1 {
				t.Fatalf("new sequence = %d, want %d", got, previous+1)
			}
		})
	}
}

func TestCalendarSeqUnchangedRecoversHigherSlot(t *testing.T) {
	i, clients, _, w, now := calendarPC(t)
	step(t, i, w, now)
	initial := requireSlotsMatchCalendar(t, clients[0])
	high := calendarState(t, i).Seq + 50
	slot := filepath.Join(clients[0], "Interface", "AddOns", update.SlotName(1), "Data.lua")
	writeTestFile(t, slot, testSeqLine.ReplaceAllString(initial, `  ["seq"] = `+strconv.FormatInt(high, 10)+","))
	// A regular file cannot hold the private state. The slot must survive the failed save.
	unwritable := *i
	unwritable.Store = &config.Store{Dir: calendarFile(clients[0])}
	state := calendarState(t, i)
	if _, err := unwritable.refreshCalendar(context.Background(), nil, w, &state, now, false); err == nil {
		t.Fatal("expected a state save error")
	}
	if got := calendar.FileSeq([]byte(calendarFiles(t, clients[0])[1])); got != high {
		t.Fatalf("failed save replaced the higher slot with %d", got)
	}
	restarted, next := restartInstaller(i)
	step(t, restarted, next, now.Add(-time.Minute))
	if got := calendarState(t, restarted).Seq; got != high {
		t.Fatalf("saved sequence = %d, want higher slot sequence %d", got, high)
	}
	if requireSlotsMatchCalendar(t, clients[0]) != initial {
		t.Fatal("unchanged calendar was rewritten")
	}
}

func TestCalendarSeqReplacesOversizedRegularFile(t *testing.T) {
	i, clients, _, w, now := calendarPC(t)
	step(t, i, w, now)
	before := calendarState(t, i).Seq
	writeTestFile(t, calendarFile(clients[0]), strings.Repeat("x", calendar.MaxFile+1))
	w.nextRefresh = time.Time{}
	step(t, i, w, now.Add(-time.Minute))
	if got := calendar.FileSeq([]byte(requireSlotsMatchCalendar(t, clients[0]))); got != before+1 {
		t.Fatalf("replacement sequence = %d, want %d", got, before+1)
	}
}
