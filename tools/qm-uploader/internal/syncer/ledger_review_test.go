package syncer

import (
	"bytes"
	"compress/gzip"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/ledgerdata"
)

func reviewLedgerAPI(t *testing.T, serve http.HandlerFunc) *api.Client {
	t.Helper()
	server := httptest.NewServer(serve)
	t.Cleanup(server.Close)
	client, err := api.New(server.URL, "fixture-key", "test")
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func readReviewLedger(t *testing.T, path string) []byte {
	t.Helper()
	file, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return file
}

func TestReviewLedgerGzipConditionalAndFailedReads(t *testing.T) {
	const tag = `"fixture"`
	var phase atomic.Int32
	var compressed bytes.Buffer
	zip := gzip.NewWriter(&compressed)
	if _, err := zip.Write([]byte(ledgerBody(ledgerRevision, "Season 1"))); err != nil {
		t.Fatal(err)
	}
	if err := zip.Close(); err != nil {
		t.Fatal(err)
	}
	payload := compressed.Bytes()
	c := reviewLedgerAPI(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/addon/ledger" || r.Method != http.MethodGet {
			http.NotFound(w, r)
			return
		}
		step := phase.Load()
		wantTag := tag
		if step == 0 {
			wantTag = ""
		}
		if r.Header.Get("If-None-Match") != wantTag {
			t.Errorf("step %d sent the wrong ETag", step)
		}
		switch step {
		case 0:
			w.Header().Set("ETag", tag)
			w.Header().Set("Content-Encoding", "gzip")
			_, _ = w.Write(payload)
		case 1:
			w.Header().Set("ETag", tag)
			w.WriteHeader(http.StatusNotModified)
		case 2:
			w.Header().Set("ETag", `"truncated"`)
			w.Header().Set("Content-Encoding", "gzip")
			_, _ = w.Write(payload[:len(payload)-4])
		case 3:
			_, _ = w.Write([]byte(`{"schema":1`))
		case 4:
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	})
	client, file := ledgerClient(t)
	start := time.Unix(1795651200, 0)
	for run, name := range []string{"gzip", "304", "truncated gzip", "truncated JSON", "503"} {
		t.Run(name, func(t *testing.T) {
			phase.Store(int32(run))
			now := start.Add(time.Duration(run) * time.Hour)
			var old []byte
			if run != 0 {
				old = readReviewLedger(t, file)
			}
			err := SyncLedger(context.Background(), c, []string{client}, now)
			got := readReviewLedger(t, file)
			if run <= 1 {
				if err != nil || ledgerdata.FileRevision(got) != ledgerRevision || !ledgerdata.FileGeneratedAt(got).Equal(now) {
					t.Fatalf("the snapshot was not renewed: %v", err)
				}
			} else if err == nil || !bytes.Equal(old, got) {
				t.Fatalf("the failed read did not preserve the prior snapshot: %v", err)
			}
		})
	}
}

func TestReviewLedgerDelayedSyncDoesNotReplaceNewerSnapshot(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	newRevision := "l1-" + strings.Repeat("2", 64)
	serve, first, release := delayedLedger(ledgerBody(ledgerRevision, "Earlier"), ledgerBody(newRevision, "Later"))
	c := reviewLedgerAPI(t, serve)
	client, file := ledgerClient(t)
	start := time.Unix(1795651200, 0)
	delayed := make(chan error, 1)
	go func() { delayed <- SyncLedger(ctx, c, []string{client}, start) }()
	select {
	case <-first:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	err := SyncLedger(ctx, c, []string{client}, start)
	close(release)
	if err != nil {
		t.Fatal(err)
	}
	if err := <-delayed; err != nil {
		t.Fatal(err)
	}
	if got := ledgerdata.FileRevision(readReviewLedger(t, file)); got != newRevision {
		t.Fatalf("the delayed sync replaced the newer revision with %s", got)
	}
}

func TestReviewLedgerRewritesTruncatedCurrentSnapshot(t *testing.T) {
	c := (&ledgerServer{body: ledgerBody(ledgerRevision, "Season 1")}).start(t)
	client, file := ledgerClient(t)
	start := time.Unix(1795651200, 0)
	if err := SyncLedger(context.Background(), c, []string{client}, start); err != nil {
		t.Fatal(err)
	}
	complete := readReviewLedger(t, file)
	cut := bytes.LastIndexByte(complete, '}')
	if cut < 0 {
		t.Fatal("the fixture has no final brace")
	}
	if err := os.WriteFile(file, complete[:cut], 0o600); err != nil {
		t.Fatal(err)
	}
	if err := SyncLedger(context.Background(), c, []string{client}, start.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if got := readReviewLedger(t, file); len(got) <= cut || !bytes.HasSuffix(got, []byte("}\n")) {
		t.Fatal("a successful sync left an incomplete Lua file")
	}
}

func TestReviewLedgerContinuesAfterOneFileReplaceFails(t *testing.T) {
	c := (&ledgerServer{body: ledgerBody(ledgerRevision, "Season 1")}).start(t)
	blocked, target := ledgerClient(t)
	good, file := ledgerClient(t)
	if err := os.Mkdir(target, 0o755); err != nil {
		t.Fatal(err)
	}
	partial := filepath.Join(filepath.Dir(file), ".LedgerData.lua.tmp-stopped")
	if err := os.WriteFile(partial, []byte("TigerQuartermasterLedgerData = {"), 0o600); err != nil {
		t.Fatal(err)
	}
	start := time.Unix(1795651200, 0)
	err := SyncLedger(context.Background(), c, []string{blocked, good}, start)
	if err == nil {
		t.Fatal("the write failure was lost")
	}
	got := readReviewLedger(t, file)
	if ledgerdata.FileRevision(got) != ledgerRevision || !bytes.HasSuffix(got, []byte("}\n")) {
		t.Fatal("the other client did not get a complete file")
	}
	leftovers, err := filepath.Glob(filepath.Join(filepath.Dir(target), ".LedgerData.lua.tmp-*"))
	if err != nil || len(leftovers) != 0 {
		t.Fatalf("the failed replace left temporary files: %v, %v", leftovers, err)
	}
}
