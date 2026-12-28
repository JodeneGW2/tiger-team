package installer

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

func TestReviewInstallerReplacesDifferentVersionAndKeepsGeneratedFiles(t *testing.T) {
	s := newSite(t, "ready")
	r := newRig(t, s, nil)
	addon := wow.AddonDir(r.client)
	writeTestFile(t, filepath.Join(addon, wow.AddonName+".toc"), "## Version: 99.0.0-local\n")
	files := []string{"Data.lua", "CraftsData.lua", "StrategyData.lua", "CalendarData.lua", "RecapData.lua", "LedgerData.lua"}
	for index, name := range files {
		writeTestFile(t, filepath.Join(addon, name), "Fixture = "+strconv.Itoa(index))
	}
	c, err := fastClient(s, testKey)
	if err != nil {
		t.Fatal(err)
	}
	clients := []string{r.client}
	if result, err := r.installer.apply(context.Background(), c, clients); err != nil || !result.Changed || r.installedVersion() != s.version {
		t.Fatalf("the released addon did not replace the local version: %+v, %v", result, err)
	}
	for index, name := range files {
		got, err := os.ReadFile(filepath.Join(addon, name))
		if err != nil || string(got) != "Fixture = "+strconv.Itoa(index) {
			t.Errorf("%s was not kept: %v", name, err)
		}
	}
	if result, err := r.installer.apply(context.Background(), c, clients); err != nil || result.Changed || s.downloads.Load() != 1 {
		t.Fatalf("the installer downloaded the same version again: %+v, %v", result, err)
	}
}

func TestReviewInstallerRecoversInterruptedFolderReplace(t *testing.T) {
	s := newSite(t, "ready")
	r := newRig(t, s, nil)
	addon := wow.AddonDir(r.client)
	writeTestFile(t, filepath.Join(addon, wow.AddonName+".toc"), "## Version: "+s.version+"\n")
	const snapshot = "TigerQuartermasterLedgerData = { schema = 1 }\n"
	writeTestFile(t, filepath.Join(addon, "LedgerData.lua"), snapshot)
	interfaceDir := filepath.Join(r.client, "Interface")
	backup := filepath.Join(interfaceDir, update.InstallerSwap.Backup)
	if err := os.Rename(addon, backup); err != nil {
		t.Fatal(err)
	}
	staged := filepath.Join(interfaceDir, update.InstallerSwap.Staged)
	writeTestFile(t, filepath.Join(staged, wow.AddonName+".toc"), "## Version:")
	c, err := fastClient(s, testKey)
	if err != nil {
		t.Fatal(err)
	}
	result, err := r.installer.apply(context.Background(), c, []string{r.client})
	if err != nil || result.Changed || s.downloads.Load() != 0 || r.installedVersion() != s.version {
		t.Fatalf("the interrupted replace did not restore the original addon: %+v, %v", result, err)
	}
	got, err := os.ReadFile(filepath.Join(addon, "LedgerData.lua"))
	if err != nil || string(got) != snapshot {
		t.Fatalf("the restored addon lost the ledger snapshot: %v", err)
	}
}

func TestReviewInstallerRefusesZIPWithDifferentVersion(t *testing.T) {
	s := newSite(t, "ready")
	s.zip = addonZip(t, "0.3.0")
	r := newRig(t, s, nil)
	old := r.installedVersion()
	c, err := fastClient(s, testKey)
	if err != nil {
		t.Fatal(err)
	}
	result, err := r.installer.apply(context.Background(), c, []string{r.client})
	if err == nil || result.Changed || r.installedVersion() != old {
		t.Fatalf("manifest %s, ZIP %s, prior install %s: changed=%t, error=%v", s.version, r.installedVersion(), old, result.Changed, err)
	}
}

func TestReviewCalendarDoesNotCopyATruncatedFileToSlots(t *testing.T) {
	i, clients, w, now := calendarWithSlots(t)
	client := clients[0]
	full := readCalendarFile(t, client)
	cut := strings.LastIndexByte(full, '}')
	if cut < 0 {
		t.Fatal("the fixture has no final brace")
	}
	writeTestFile(t, filepath.Join(wow.AddonDir(client), calendarDataFile), full[:cut])
	w.nextRefresh = now
	step(t, i, w, now.Add(2*sampleEvery))
	for index, file := range calendarFiles(t, client) {
		if !strings.HasSuffix(file, "}\n") {
			t.Errorf("file %d holds incomplete calendar data", index)
		}
	}
}

func TestReviewStrategiesRepairTruncatedFileAtSameRevision(t *testing.T) {
	_, w, c, clients := newStrategyFixture(t, strategyBody(strategyRevision, "Kael"))
	now := time.Unix(1795651200, 0)
	if err := w.syncStrategies(context.Background(), c, now); err != nil {
		t.Fatal(err)
	}
	path := strategyFile(clients[0])
	full, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	cut := strings.LastIndexByte(string(full), '}')
	if cut < 0 {
		t.Fatal("the fixture has no final brace")
	}
	writeTestFile(t, path, string(full[:cut]))
	if err := w.syncStrategies(context.Background(), c, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(path)
	if err != nil || !strings.HasSuffix(string(got), "}\n") {
		t.Fatalf("the unchanged revision did not repair the file: %v", err)
	}
}

func TestReviewOrdersRetriesAnInterruptedSnapshotWithCachedLists(t *testing.T) {
	var phase atomic.Int32
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		list := strings.TrimPrefix(r.URL.Path, "/api/addon/orders/")
		switch list {
		case "available", "mine", "requested":
		default:
			http.NotFound(w, r)
			return
		}
		tag := `"` + list + `"`
		if list == "mine" && phase.Load() == 0 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		if list == "available" && phase.Load() != 0 {
			if r.Header.Get("If-None-Match") != tag {
				t.Error("retry did not send the ETag from the first list")
			}
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", tag)
		_, _ = w.Write([]byte(`{"orders":[]}`))
	}))
	defer s.Close()
	c, err := api.New(s.URL, "fixture-key", "test")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1795651200, 0)
	if got, err := readOrderSnapshot(context.Background(), c, now); got != nil || err == nil {
		t.Fatalf("a partial list became a snapshot: %+v, %v", got, err)
	}
	phase.Store(1)
	got, err := readOrderSnapshot(context.Background(), c, now.Add(time.Second))
	if err != nil || got == nil || got.Available == nil || got.Mine == nil || got.Requested == nil {
		t.Fatalf("retry did not complete all three lists: %+v, %v", got, err)
	}
}
