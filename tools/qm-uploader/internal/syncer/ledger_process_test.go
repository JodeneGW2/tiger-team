package syncer

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/ledgerdata"
)

// forgetOrder gives the next sync the memory of a program that just started: it has not seen any write of another program.
func forgetOrder() {
	ledgerMu.Lock()
	ledgerStarted, ledgerWritten = 0, 0
	ledgerMu.Unlock()
}

func processClient(t *testing.T, base string) *api.Client {
	t.Helper()

	c, err := api.New(base, strings.Repeat("a", 64), "test")

	if err != nil {
		t.Fatal(err)
	}

	return c
}

func delayedLedger(earlier, later string) (http.HandlerFunc, <-chan struct{}, chan<- struct{}) {
	held, release := make(chan struct{}), make(chan struct{})
	var requests atomic.Int32
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if requests.Add(1) == 1 {
			close(held)
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
			w.Header().Set("ETag", `"first"`)
			_, _ = w.Write([]byte(earlier))
			return
		}
		w.Header().Set("ETag", `"second"`)
		_, _ = w.Write([]byte(later))
	}, held, release
}

// The member installer and the officer uploader run on one WoW folder. Each keeps its own order in memory, so the order
// check cannot see the other program. The first reply is held until the second program writes the new season. The file
// must stay the new season.
func TestLedgerLateReplyAcrossProcesses(t *testing.T) {
	oldRevision := "l1-" + strings.Repeat("1", 64)
	newRevision := "l1-" + strings.Repeat("2", 64)
	serve, held, release := delayedLedger(ledgerBody(oldRevision, "Season 1"), ledgerBody(newRevision, "Season 2"))
	srv := httptest.NewServer(serve)
	t.Cleanup(srv.Close)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	client, file := ledgerClient(t)
	start := time.Unix(1795651200, 0)
	late := make(chan error, 1)

	go func() { late <- SyncLedger(ctx, processClient(t, srv.URL), []string{client}, start) }()

	select {
	case <-held:
	case <-ctx.Done():
		t.Fatal("the first request never reached the server")
	}

	if err := SyncLedger(ctx, processClient(t, srv.URL), []string{client}, start.Add(5*time.Second)); err != nil {
		t.Fatal(err)
	}

	if got := ledgerdata.FileRevision(readReviewLedger(t, file)); got != newRevision {
		t.Fatalf("the second program did not write: %s", got)
	}

	// The first program is another process: it never saw the second write.
	forgetOrder()
	close(release)

	if err := <-late; err != nil {
		t.Fatal(err)
	}

	got := readReviewLedger(t, file)

	if ledgerdata.FileRevision(got) != newRevision || !strings.Contains(string(got), `["name"] = "Season 2"`) || strings.Contains(string(got), "Season 1") {
		t.Fatalf("a late reply of another program replaced the new season:\n%s", got)
	}
}

// A PC clock that was moved back must not freeze the file: a stamp far ahead is not a newer file.
func TestLedgerFileFromAClockThatWasSetBackDoesNotFreezeTheLists(t *testing.T) {
	server := &ledgerServer{body: ledgerBody(ledgerRevision, "Season 1")}
	c := server.start(t)
	client, file := ledgerClient(t)
	now := time.Unix(1795651200, 0)

	if err := SyncLedger(context.Background(), c, []string{client}, now.Add(3*time.Hour)); err != nil {
		t.Fatal(err)
	}

	forgetOrder()

	if err := SyncLedger(context.Background(), c, []string{client}, now); err != nil {
		t.Fatal(err)
	}

	if got := ledgerdata.FileGeneratedAt(readReviewLedger(t, file)); !got.Equal(now) {
		t.Fatalf("the stamp is %v, want %v", got, now)
	}
}

func TestLedgerNewerFileOfTheSameSecondOrAnOlderOneIsReplaced(t *testing.T) {
	server := &ledgerServer{body: ledgerBody(ledgerRevision, "Season 1")}
	c := server.start(t)
	client, file := ledgerClient(t)
	now := time.Unix(1795651200, 0)

	old := []byte("TigerQuartermasterLedgerData = {\n  [\"generated_at\"] = 1795651199,\n  [\"revision\"] = \"l1-" + strings.Repeat("9", 64) + "\",\n}\n")

	if err := os.WriteFile(file, old, 0o644); err != nil {
		t.Fatal(err)
	}

	if err := SyncLedger(context.Background(), c, []string{client}, now); err != nil {
		t.Fatal(err)
	}

	if got := ledgerdata.FileRevision(readReviewLedger(t, file)); got != ledgerRevision {
		t.Fatalf("an older file was kept: %s", got)
	}
}
