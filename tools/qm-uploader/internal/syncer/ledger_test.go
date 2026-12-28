package syncer

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/ledgerdata"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const ledgerRevision = "l1-0000000000000000000000000000000000000000000000000000000000000001"

func ledgerBody(revision, season string) string {
	return `{"schema":1,"revision":"` + revision + `","you":"m1","season":{"name":"` + season + `"},"prized_items":0,` +
		`"ledgers":{"ordinary":[],"prized":[],"offspec":[]},"awards":[],"awards_total":0}`
}

// ledgerServer serves one reply with its ETag, and counts how often it answered 200, 304 and an error.
type ledgerServer struct {
	body   string
	fail   int
	full   int
	cached int
	key    string
}

func (s *ledgerServer) start(t *testing.T) *api.Client {
	t.Helper()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.key = r.Header.Get("Authorization")

		if r.URL.Path != "/api/addon/ledger" || r.Method != http.MethodGet {
			http.NotFound(w, r)

			return
		}

		if s.fail != 0 {
			w.WriteHeader(s.fail)

			return
		}

		etag := `"` + ledgerRevision + `"`

		if r.Header.Get("If-None-Match") == etag && strings.Contains(s.body, ledgerRevision) {
			s.cached++
			w.Header().Set("ETag", etag)
			w.WriteHeader(http.StatusNotModified)

			return
		}

		s.full++
		w.Header().Set("ETag", etag)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(s.body))
	}))

	t.Cleanup(srv.Close)

	c, err := api.New(srv.URL, strings.Repeat("a", 64), "test")

	if err != nil {
		t.Fatal(err)
	}

	return c
}

func ledgerClient(t *testing.T) (client, file string) {
	t.Helper()

	client = filepath.Join(t.TempDir(), "_classic_[beta]_")

	if err := os.MkdirAll(wow.AddonDir(client), 0o755); err != nil {
		t.Fatal(err)
	}

	return client, filepath.Join(wow.AddonDir(client), ledgerdata.File)
}

func TestSyncLedgerWritesTheFileAndKeepsItWhileTheListsAndTheStampAreFresh(t *testing.T) {
	server := &ledgerServer{body: ledgerBody(ledgerRevision, "Season 1")}
	c := server.start(t)
	client, file := ledgerClient(t)
	start := time.Unix(1795651200, 0)

	if err := SyncLedger(context.Background(), c, []string{client}, start); err != nil {
		t.Fatal(err)
	}

	first, err := os.ReadFile(file)

	if err != nil || !strings.Contains(string(first), `["name"] = "Season 1"`) || !strings.Contains(string(first), "TigerQuartermasterLedgerData = {") {
		t.Fatalf("file: %v\n%s", err, first)
	}

	if server.key != "Bearer "+strings.Repeat("a", 64) {
		t.Fatalf("the credential of the client was not sent: %q", server.key)
	}

	// 29 minutes later: the server answers 304, and the file keeps its bytes and its stamp.
	if err := SyncLedger(context.Background(), c, []string{client}, start.Add(29*time.Minute)); err != nil {
		t.Fatal(err)
	}

	same, _ := os.ReadFile(file)

	if string(same) != string(first) || server.cached != 1 {
		t.Fatalf("a fresh file was written again (cached %d)", server.cached)
	}

	// 31 minutes later: the lists did not change, and the stamp is renewed.
	if err := SyncLedger(context.Background(), c, []string{client}, start.Add(31*time.Minute)); err != nil {
		t.Fatal(err)
	}

	renewed, _ := os.ReadFile(file)

	if ledgerdata.FileRevision(renewed) != ledgerRevision || !ledgerdata.FileGeneratedAt(renewed).Equal(start.Add(31*time.Minute)) {
		t.Fatalf("the stamp was not renewed:\n%s", renewed)
	}
}

func TestSyncLedgerKeepsTheOldFileWhenTheServerFailsOrSendsABadReply(t *testing.T) {
	server := &ledgerServer{body: ledgerBody(ledgerRevision, "Season 1")}
	c := server.start(t)
	client, file := ledgerClient(t)
	start := time.Unix(1795651200, 0)

	if err := SyncLedger(context.Background(), c, []string{client}, start); err != nil {
		t.Fatal(err)
	}

	before, _ := os.ReadFile(file)

	server.fail = http.StatusServiceUnavailable
	c.Attempts = 1

	if err := SyncLedger(context.Background(), c, []string{client}, start.Add(time.Hour)); err == nil {
		t.Fatal("a 503 was not reported")
	}

	server.fail = 0
	server.body = ledgerBody("l1-"+strings.Repeat("0", 63)+"2", "Bad |cffff0000Season")

	if err := SyncLedger(context.Background(), c, []string{client}, start.Add(time.Hour)); err == nil {
		t.Fatal("a reply with a single | was accepted")
	}

	after, _ := os.ReadFile(file)

	if string(after) != string(before) {
		t.Fatalf("the old file changed:\n%s", after)
	}
}

func TestSyncLedgerLeavesAClientWithNoAddonFolderAlone(t *testing.T) {
	server := &ledgerServer{body: ledgerBody(ledgerRevision, "Season 1")}
	c := server.start(t)
	client := filepath.Join(t.TempDir(), "_classic_[beta]_")

	if err := os.MkdirAll(filepath.Join(client, "Interface", "AddOns"), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := SyncLedger(context.Background(), c, []string{client}, time.Unix(1795651200, 0)); err != nil {
		t.Fatalf("a client with no addon is not an error: %v", err)
	}

	if _, err := os.Stat(filepath.Join(wow.AddonDir(client), ledgerdata.File)); err == nil {
		t.Fatal("a file was made in a folder with no addon")
	}

	if err := SyncLedger(context.Background(), c, nil, time.Unix(1795651200, 0)); err != nil || server.full != 1 {
		t.Fatalf("no client asks nothing: %v (%d)", err, server.full)
	}
}
