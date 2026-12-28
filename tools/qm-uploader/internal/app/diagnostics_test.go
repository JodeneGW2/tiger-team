package app

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/diagnostics"
	"tigerteam.gg/qm-uploader/internal/version"
)

const diagEntry = `{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="CHAT_MSG_SYSTEM@ClientAdapter.lua:1084"},`

// diagServer answers the diagnostics route and hands every other route to the fake site.
type diagServer struct {
	mu     sync.Mutex
	bodies []string
	status int
	onCall func() // runs when a report arrives
}

func (d *diagServer) seen() []string {
	d.mu.Lock()
	defer d.mu.Unlock()

	return append([]string(nil), d.bodies...)
}

func diagRig(t *testing.T) (*rig, *diagServer) {
	t.Helper()

	site := &fakeSite{addonVersion: "0.3.0", addonZip: zipBytes(t, "0.3.0"), uploaderVersion: "0.1.0", binary: []byte("b")}
	r := newRig(t, site)
	d := &diagServer{status: 200}
	inner := site.handler(t)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path != "/api/addon/diagnostics" {
			inner.ServeHTTP(w, req)

			return
		}

		raw, _ := io.ReadAll(req.Body)

		d.mu.Lock()
		d.bodies = append(d.bodies, string(raw))
		status, onCall := d.status, d.onCall
		d.mu.Unlock()

		if onCall != nil {
			onCall()
		}

		if req.Header.Get("Authorization") != "Bearer "+testToken {
			status = 401
		}

		w.WriteHeader(status)

		if status == 200 {
			_, _ = w.Write([]byte(`{"ok":true}`))
		}
	}))
	t.Cleanup(srv.Close)

	r.cfg.APIBase = srv.URL

	if err := r.app.Store.SaveConfig(r.cfg); err != nil {
		t.Fatal(err)
	}

	return r, d
}

func writeDiagSV(t *testing.T, r *rig, extra string) {
	t.Helper()

	path := filepath.Join(r.client, "WTF", "Account", "ACC", "SavedVariables", "TigerQuartermaster.lua")

	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}

	src := `TigerQuartermasterDB = {["install_id"]="q8f3k2abcdefghij",["acked_seq"]=0,["outbox"]={},` + extra + `}`

	if err := os.WriteFile(path, []byte(src), 0o644); err != nil {
		t.Fatal(err)
	}
}

func fullTick(t *testing.T, r *rig, rs *runState, now time.Time) {
	t.Helper()

	r.app.Now = func() time.Time { return now }
	rs.nextFull = now

	if err := r.app.tick(context.Background(), rs, time.Hour); err != nil {
		t.Fatal(err)
	}
}

func TestTickSendsTheDiagnosticReportsOnceWithTheDeviceToken(t *testing.T) {
	r, d := diagRig(t)
	writeDiagSV(t, r, `["diagnostics"]={`+diagEntry+`},["ui"]={["x"]=1},`)

	rs := &runState{prev: map[string]fileSig{}, synced: map[string]fileSig{}}
	now := time.Now()

	fullTick(t, r, rs, now)
	fullTick(t, r, rs, now.Add(time.Hour))

	want := `{"reports":[{"version":"0.14.9","code":"addon_action_failed","context":"CHAT_MSG_SYSTEM@ClientAdapter.lua:1084"}]}`

	if got := d.seen(); len(got) != 1 || got[0] != want {
		t.Fatalf("bodies %v", got)
	}

	if st := r.app.Store.LoadState(); st.LastError != "" || st.LastSync.IsZero() {
		t.Fatalf("the sync state: %+v", st)
	}
}

func TestTickSendsNothingWhenTheOwnerOptedOut(t *testing.T) {
	r, d := diagRig(t)
	writeDiagSV(t, r, `["diagnostics_disabled"]=true,["diagnostics"]={`+diagEntry+`},`)

	fullTick(t, r, &runState{prev: map[string]fileSig{}, synced: map[string]fileSig{}}, time.Now())

	if got := d.seen(); len(got) != 0 {
		t.Fatalf("an opt-out sent %v", got)
	}

	if r.site.stateCalls.Load()+r.site.syncCalls.Load() == 0 {
		t.Fatal("the normal sync did not run")
	}
}

func TestADiagnosticsFailureNeverHoldsBackTheSync(t *testing.T) {
	r, d := diagRig(t)
	d.status = 503
	writeDiagSV(t, r, `["diagnostics"]={`+diagEntry+`},`)

	rs := &runState{prev: map[string]fileSig{}, synced: map[string]fileSig{}}
	now := time.Now()

	fullTick(t, r, rs, now)

	st := r.app.Store.LoadState()

	if st.LastError != "" || st.LastSync.IsZero() || !rs.retryAt.IsZero() || rs.failures != 0 {
		t.Fatalf("the report failure reached the sync state: %+v retryAt %v failures %d", st, rs.retryAt, rs.failures)
	}

	if log, _ := os.ReadFile(filepath.Join(r.app.Store.Dir, "uploader.log")); !strings.Contains(string(log), "diagnostics:") {
		t.Fatalf("the failure is not in the log: %s", log)
	}

	// Later passes try again at most twice more, and then stop.
	for i := 1; i <= 6; i++ {
		fullTick(t, r, rs, now.Add(time.Duration(i)*10*time.Minute))
	}

	if got := len(d.seen()); got != 3 {
		t.Fatalf("%d tries, want 3", got)
	}
}

func TestTickSendsTheDiagnosticReportsAfterTheSyncStateIsSaved(t *testing.T) {
	r, d := diagRig(t)
	writeDiagSV(t, r, `["diagnostics"]={`+diagEntry+`},`)

	var saved atomic.Bool

	d.onCall = func() { saved.Store(!r.app.Store.LoadState().LastSync.IsZero()) }

	fullTick(t, r, &runState{prev: map[string]fileSig{}, synced: map[string]fileSig{}}, time.Now())

	if len(d.seen()) != 1 || !saved.Load() {
		t.Fatalf("the reports went out before the sync state was saved (%d bodies)", len(d.seen()))
	}
}

func TestUninstallForgetRemovesTheOfficerCacheOnly(t *testing.T) {
	r, _ := diagRig(t)
	officer, installer := filepath.Join(r.app.Store.Dir, diagnostics.SentFile), filepath.Join(r.app.Store.Dir, diagnostics.InstallerSentFile)

	for _, path := range []string{officer, installer} {
		if err := os.WriteFile(path, []byte("{}"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	watcher, ok := Control("127.0.0.1:0").Acquire(0)
	if !ok {
		t.Fatal("could not start the test uploader")
	}
	defer watcher.Release()
	if err := r.app.uninstall(true, Control(watcher.ln.Addr().String())); err != nil {
		t.Fatal(err)
	}
	select {
	case <-watcher.Quit:
	case <-time.After(time.Second):
		t.Fatal("uninstall did not stop the test uploader")
	}

	if _, err := os.Stat(officer); !os.IsNotExist(err) {
		t.Fatalf("the officer cache stayed: %v", err)
	}

	if _, err := os.Stat(installer); err != nil {
		t.Fatalf("the installer cache went too: %v", err)
	}
}

const diagDetail = `{["schema"]=2,["category"]="nil_index",["site"]="craft_scan",["hits"]=3,["sessions"]=2,["trigger"]="OnClick",["stack"]={"Crafts.lua:12"},["group"]="raid",["span"]=0}`
const diagDetailJSON = `{"schema":2,"category":"nil_index","site":"craft_scan","hits":3,"sessions":2,"trigger":"OnClick","stack":["Crafts.lua:12"],"group":"raid","span":0}`

func eightDiagEntries() string {
	var b strings.Builder

	for line := 1; line <= 8; line++ {
		fmt.Fprintf(&b, `{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="slash@Main.lua:%d"},`, line)
	}

	return b.String()
}

func TestTickSendsTheDetailOfEightReportsWithTheOfficerEnvelope(t *testing.T) {
	old := version.Version
	version.Version = "0.8.6"

	defer func() { version.Version = old }()

	r, d := diagRig(t)
	writeDiagSV(t, r, `["diagnostics"]={`+eightDiagEntries()+`},["diagnostic_details"]={["0.14.9|slash@Main.lua:1"]=`+diagDetail+`,`+
		`["0.14.9|slash@Main.lua:2"]={["schema"]=2,["category"]="nil_index",["site"]="craft_scan",["hits"]=1,["sessions"]=1,["error"]="raw"},`+
		`["0.14.9|slash@Main.lua:99"]=`+diagDetail+`},`)

	fullTick(t, r, &runState{prev: map[string]fileSig{}, synced: map[string]fileSig{}, diag: diagnostics.Reporter{File: diagnostics.SentFile}}, time.Now())

	var got struct {
		Reports  []map[string]any  `json:"reports"`
		Uploader map[string]string `json:"uploader"`
	}

	seen := d.seen()

	if len(seen) != 1 || len(seen[0]) > 16384 || json.Unmarshal([]byte(seen[0]), &got) != nil {
		t.Fatalf("bodies %v", seen)
	}

	if len(got.Reports) != 8 || got.Uploader["kind"] != "officer" || got.Uploader["version"] != "0.8.6" || len(got.Uploader) != 2 {
		t.Fatalf("body %s", seen[0])
	}

	withDetail := 0

	for _, report := range got.Reports {
		if _, has := report["detail"]; has {
			withDetail++
		}
	}

	if withDetail != 1 || !strings.Contains(seen[0], `"context":"slash@Main.lua:1","detail":`+diagDetailJSON+`}`) {
		t.Fatalf("details %d in %s", withDetail, seen[0])
	}
}
