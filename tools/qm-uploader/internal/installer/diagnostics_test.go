package installer

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/diagnostics"
	"tigerteam.gg/qm-uploader/internal/version"
)

const watcherDiagEntry = `{["version"]="0.14.9",["code"]="addon_action_failed",["context"]="GROUP_ROSTER_UPDATE@Main.lua:77"},`

type diagCapture struct {
	mu     sync.Mutex
	bodies []string
	auth   []string
	status int
	onCall func()   // runs when a report arrives
	paths  []string // every request of the front, in order
}

func (d *diagCapture) seen() []string {
	d.mu.Lock()
	defer d.mu.Unlock()

	return append([]string(nil), d.bodies...)
}

// diagPC puts a server in front of the craft server that answers the diagnostics route.
func diagPC(t *testing.T) (*Installer, []string, *diagCapture) {
	t.Helper()

	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	d := &diagCapture{status: 200}
	target, _ := url.Parse(s.url)
	proxy := httputil.NewSingleHostReverseProxy(target)

	front := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		d.mu.Lock()
		d.paths = append(d.paths, r.URL.Path)
		d.mu.Unlock()

		if r.URL.Path == "/api/addon/install/forget" {
			_, _ = w.Write([]byte(`{"ok":true}`))

			return
		}

		if r.URL.Path != "/api/addon/diagnostics" {
			proxy.ServeHTTP(w, r)

			return
		}

		raw, _ := io.ReadAll(r.Body)

		d.mu.Lock()
		d.bodies, d.auth = append(d.bodies, string(raw)), append(d.auth, r.Header.Get("Authorization"))
		status, onCall := d.status, d.onCall
		d.mu.Unlock()

		if onCall != nil {
			onCall()
		}

		w.WriteHeader(status)

		if status == 200 {
			_, _ = w.Write([]byte(`{"ok":true}`))
		}
	}))
	t.Cleanup(front.Close)

	i.NewClient = func(token string) (*api.Client, error) { return api.New(front.URL, token, "test") }

	return i, clients, d
}

func withDiagnostics(save, extra string) string {
	return strings.Replace(save, "TigerQuartermasterDB={", "TigerQuartermasterDB={"+extra, 1)
}

func TestWatcherSendsDiagnosticsOnceFromEveryAccountAndHonoursTheOptOut(t *testing.T) {
	i, clients, d := diagPC(t)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)

	writeTestFile(t, savedFile(clients[0], "one"), withDiagnostics(sourceFor("Alder", "one", true, false), `["diagnostics"]={`+watcherDiagEntry+`},`))
	writeTestFile(t, savedFile(clients[0], "two"), withDiagnostics(sourceFor("Cedar", "two", true, false), `["diagnostics_disabled"]=true,["diagnostics"]={`+watcherDiagEntry+`},`))

	for n := range 5 {
		step(t, i, w, now.Add(time.Duration(n)*sampleEvery))
	}

	want := `{"reports":[{"version":"0.14.9","code":"addon_action_failed","context":"GROUP_ROSTER_UPDATE@Main.lua:77"}]}`

	if got := d.seen(); len(got) != 1 || got[0] != want {
		t.Fatalf("bodies %v", got)
	}

	if d.auth[0] != "Bearer "+testKey {
		t.Fatalf("the member update key is the credential, got %q", d.auth[0])
	}
}

func TestADiagnosticsFailureNeverFailsTheWatcherPass(t *testing.T) {
	i, clients, d := diagPC(t)
	d.status = 503
	w := setupWatcher()
	now := time.Unix(1795651210, 0)

	writeTestFile(t, savedFile(clients[0], "one"), withDiagnostics(sourceFor("Alder", "one", true, false), `["diagnostics"]={`+watcherDiagEntry+`},`))

	for n := range 3 {
		step(t, i, w, now.Add(time.Duration(n)*sampleEvery)) // step fails the test on any error

		if state := i.Store.LoadInstallerState(); state.LastError != "" || !state.RetryAt.IsZero() || state.Suspended {
			t.Fatalf("the report failure reached the craft sync state: %+v", state)
		}
	}

	if len(d.seen()) == 0 {
		t.Fatal("the reports were never tried")
	}
}

func (d *diagCapture) requested() []string {
	d.mu.Lock()
	defer d.mu.Unlock()

	return append([]string(nil), d.paths...)
}

func requireReportsLast(t *testing.T, d *diagCapture, saved *atomic.Bool) {
	t.Helper()

	paths := d.requested()

	if len(d.seen()) != 1 || len(paths) < 2 || paths[len(paths)-1] != "/api/addon/diagnostics" {
		t.Fatalf("the reports must be the last request: %v", paths)
	}

	if !saved.Load() {
		t.Fatal("the reports went out before the installer state was saved")
	}
}

func TestManualSyncSendsDiagnosticsLast(t *testing.T) {
	t.Parallel()
	i, clients, d := diagPC(t)

	var saved atomic.Bool

	d.onCall = func() { saved.Store(!i.Store.LoadInstallerState().LastSync.IsZero()) }

	writeTestFile(t, savedFile(clients[0], "one"), withDiagnostics(sourceFor("Alder", "one", true, false), `["diagnostics"]={`+watcherDiagEntry+`},`))

	if err := i.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}

	requireReportsLast(t, d, &saved)
}

func TestWatcherSendsDiagnosticsLastOnAFullPass(t *testing.T) {
	i, clients, d := diagPC(t)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)

	var saved atomic.Bool

	d.onCall = func() { saved.Store(!i.Store.LoadInstallerState().LastSync.IsZero()) }

	writeTestFile(t, savedFile(clients[0], "one"), withDiagnostics(sourceFor("Alder", "one", true, false), `["diagnostics"]={`+watcherDiagEntry+`},`))

	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery)) // the second sample proves the save is stable

	// Cut the first pass off at the reports: only the pass that sent them counts.
	paths := d.requested()
	at := slices.Index(paths, "/api/addon/diagnostics")

	if at < 0 {
		t.Fatalf("no reports in %v", paths)
	}

	for _, path := range paths[at+1:] {
		t.Errorf("a request came after the reports: %s", path)
	}

	if !saved.Load() {
		t.Fatal("the reports went out before the installer state was saved")
	}
}

func TestForgetRemovesTheInstallerCacheOnly(t *testing.T) {
	i, _, _ := diagPC(t)
	i.Control = testControl(t)
	installer, officer := filepath.Join(i.Store.Dir, diagnostics.InstallerSentFile), filepath.Join(i.Store.Dir, diagnostics.SentFile)

	for _, path := range []string{installer, officer} {
		writeTestFile(t, path, "{}")
	}

	if err := i.Forget(context.Background()); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(installer); !os.IsNotExist(err) {
		t.Fatalf("the installer cache stayed: %v", err)
	}

	if _, err := os.Stat(officer); err != nil {
		t.Fatalf("the officer cache went too: %v", err)
	}
}

func TestWatcherCacheHoldsNoPathOfThePC(t *testing.T) {
	i, clients, _ := diagPC(t)
	w := setupWatcher()
	w.diag = diagnostics.Reporter{Dir: i.Store.Dir, File: diagnostics.InstallerSentFile}
	now := time.Unix(1795651210, 0)

	writeTestFile(t, savedFile(clients[0], "one"), withDiagnostics(sourceFor("Alder", "one", true, false), `["diagnostics"]={`+watcherDiagEntry+`},`))

	for n := range 3 {
		step(t, i, w, now.Add(time.Duration(n)*sampleEvery))
	}

	cache, err := os.ReadFile(filepath.Join(i.Store.Dir, diagnostics.InstallerSentFile))

	if err != nil || len(cache) == 0 || strings.Contains(string(cache), "one") || strings.Contains(string(cache), clients[0]) {
		t.Fatalf("installer cache %q err %v", cache, err)
	}
}

func TestWatcherSendsDetailWithTheMemberEnvelopeAndKeepsEachFileApart(t *testing.T) {
	old := version.Version
	version.Version = "0.8.6"

	defer func() { version.Version = old }()

	i, clients, d := diagPC(t)
	w := setupWatcher()
	w.diag = diagnostics.Reporter{File: diagnostics.InstallerSentFile}
	now := time.Unix(1795651210, 0)
	detail := `{["schema"]=2,["category"]="combat_lockdown",["site"]="combat_bar",["hits"]=1,["sessions"]=1,["combat"]=true}`
	bad := `{["schema"]=2,["category"]="combat_lockdown",["site"]="combat_bar",["hits"]=1,["sessions"]=1,["name"]="Alder"}`

	writeTestFile(t, savedFile(clients[0], "one"), withDiagnostics(sourceFor("Alder", "one", true, false),
		`["diagnostics"]={`+watcherDiagEntry+`},["diagnostic_details"]={["0.14.9|GROUP_ROSTER_UPDATE@Main.lua:77"]=`+detail+`},`))
	writeTestFile(t, savedFile(clients[0], "two"), withDiagnostics(sourceFor("Cedar", "two", true, false),
		`["diagnostics"]={`+watcherDiagEntry+`},["diagnostic_details"]={["0.14.9|GROUP_ROSTER_UPDATE@Main.lua:77"]=`+bad+`},`))
	writeTestFile(t, savedFile(clients[0], "three"), withDiagnostics(sourceFor("Dune", "three", true, false),
		`["diagnostics_disabled"]=true,["diagnostics"]={`+watcherDiagEntry+`},["diagnostic_details"]={["0.14.9|GROUP_ROSTER_UPDATE@Main.lua:77"]=`+detail+`},`))

	for n := range 5 {
		step(t, i, w, now.Add(time.Duration(n)*sampleEvery))
	}

	withDetail := `{"reports":[{"version":"0.14.9","code":"addon_action_failed","context":"GROUP_ROSTER_UPDATE@Main.lua:77","detail":` +
		`{"schema":2,"category":"combat_lockdown","site":"combat_bar","hits":1,"sessions":1,"combat":true}}],"uploader":{"kind":"member","version":"0.8.6"}}`
	plain := `{"reports":[{"version":"0.14.9","code":"addon_action_failed","context":"GROUP_ROSTER_UPDATE@Main.lua:77"}]}`
	got := d.seen()

	if len(got) != 2 || !slices.Contains(got, withDetail) || !slices.Contains(got, plain) {
		t.Fatalf("bodies %v", got)
	}
}
