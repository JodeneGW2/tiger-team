package installer

import (
	"context"
	"crypto/sha256"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/ledgerdata"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const previousApp = "0.7.1"

// candidateVersions reads what this checkout would release: the uploader and installer version, and the addon version.
func candidateVersions(t *testing.T) (app, addon string) {
	t.Helper()

	data, err := os.ReadFile(filepath.Join("..", "..", "VERSION"))
	if err != nil {
		t.Fatal(err)
	}

	toc, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "addon", "TigerQuartermaster", "TigerQuartermaster.toc"))
	if err != nil {
		t.Fatal(err)
	}

	match := regexp.MustCompile(`(?m)^## Version:\s*(\S+)`).FindSubmatch(toc)
	if match == nil {
		t.Fatal("the TOC has no version")
	}

	return strings.TrimSpace(string(data)), string(match[1])
}

const releaseLedger = `{"schema":1,"revision":"l1-` + "0000000000000000000000000000000000000000000000000000000000000007" + `","you":"m1","season":{"name":"Season 2"},"prized_items":0,` +
	`"ledgers":{"ordinary":[],"prized":[],"offspec":[]},"awards":[],"awards_total":0}`

// workerFront is a loopback Worker: the routes that a member pass needs, and the site for the rest.
func workerFront(t *testing.T, s *site, ledger func(w http.ResponseWriter, r *http.Request)) *httptest.Server {
	t.Helper()

	target, err := url.Parse(s.srv.URL)
	if err != nil {
		t.Fatal(err)
	}

	proxy := httputil.NewSingleHostReverseProxy(target)
	front := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/addon/ledger":
			ledger(w, r)
		case "/api/addon/crafts/sync":
			_, _ = w.Write([]byte(`{"etag":"tag","changed":true,"results":[],"crafts":{"v":1,"complete":true,"dictionary":[],"rows":[]}}`))
		default:
			proxy.ServeHTTP(w, r)
		}
	}))
	t.Cleanup(front.Close)

	return front
}

// baseOf is the address of the loopback Worker that the installer talks to.
func baseOf(t *testing.T, i *Installer) string {
	t.Helper()

	c, err := i.NewClient(testKey)
	if err != nil {
		t.Fatal(err)
	}

	return c.Base
}

func fileSum(t *testing.T, path string) [32]byte {
	t.Helper()

	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	return sha256.Sum256(data)
}

// A member PC runs the previous app and addon 0.13.1. The site now serves the candidate release. The previous app updates
// itself and the addon. The new app writes LedgerData.lua and leaves the game save as it was. A late manifest of 0.13.1
// then changes nothing.
func TestReleaseUpgradeFromPreviousApp(t *testing.T) {
	app, addon := candidateVersions(t)

	if !update.Newer(app, previousApp) {
		t.Fatalf("VERSION is %s: a member PC on %s would never update. Raise tools/qm-uploader/VERSION.", app, previousApp)
	}

	if !update.Newer(addon, "0.13.1") {
		t.Fatalf("the addon is %s: not newer than 0.13.1", addon)
	}

	s := newSite(t, "ready")
	s.version, s.zip = "0.13.1", addonZip(t, "0.13.1")
	s.installerVersion, s.installerBin = previousApp, []byte("previous installer")

	var ledgerCalls atomic.Int32

	front := workerFront(t, s, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+testKey {
			w.WriteHeader(http.StatusUnauthorized)

			return
		}

		ledgerCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(releaseLedger))
	})

	s.pageURL = func(string) string { return front.URL + "/addon/install/" + testRequestID }

	p := newPC(t, s)
	p.installer.Version = previousApp
	p.installer.NewClient = func(token string) (*api.Client, error) { return api.New(front.URL, token, "test") }
	p.firstInstall(t)

	if p.installedVersion() != "0.13.1" {
		t.Fatalf("the PC starts with addon %s", p.installedVersion())
	}

	save := savedFile(p.client, "owner")
	writeTestFile(t, save, sourceFor("Ana", "owner", true, false))
	savedBytes, _ := os.ReadFile(save)

	// The site now serves the candidate.
	s.version, s.zip = addon, addonZip(t, addon)
	s.installerVersion, s.installerBin = app, []byte("candidate installer")

	outcome, err := p.installer.Update(context.Background())

	if err != nil || !outcome.Restart || !outcome.Changed {
		t.Fatalf("the previous app must update itself and the addon: %+v %v\n%s", outcome, err, p.out)
	}

	if data, _ := os.ReadFile(p.stable); string(data) != "candidate installer" || p.installedVersion() != addon {
		t.Fatalf("stable copy %q, addon %s", data, p.installedVersion())
	}

	// The new app starts.
	next := *p.installer
	next.Version = app
	w := setupWatcher()
	started := time.Unix(1795651210, 0)

	if restart, err := next.watchStep(context.Background(), w, started); restart || err != nil {
		t.Fatalf("the new app: restart %t err %v", restart, err)
	}

	ledgerFile := filepath.Join(wow.AddonDir(p.client), ledgerdata.File)
	written, err := os.ReadFile(ledgerFile)

	if err != nil || ledgerCalls.Load() != 1 || !strings.Contains(string(written), `["name"] = "Season 2"`) || !strings.Contains(string(written), "TigerQuartermasterLedgerData = {") {
		t.Fatalf("the new app must write LedgerData.lua (%d calls, %v):\n%s", ledgerCalls.Load(), err, written)
	}

	if now, _ := os.ReadFile(save); string(now) != string(savedBytes) {
		t.Fatalf("the game save changed:\n%s", now)
	}

	// A late manifest of an older release.
	downloads := s.downloads.Load()
	ledgerBefore := fileSum(t, ledgerFile)
	s.version, s.zip = "0.13.1", addonZip(t, "0.13.1")
	s.installerVersion, s.installerBin = previousApp, []byte("previous installer")

	outcome, err = next.Update(context.Background())

	if err != nil || outcome.Restart || outcome.Changed {
		t.Fatalf("a late manifest changed something: %+v %v\n%s", outcome, err, p.out)
	}

	if p.installedVersion() != addon || s.downloads.Load() != downloads {
		t.Fatalf("addon %s after a late manifest, %d downloads (had %d)", p.installedVersion(), s.downloads.Load(), downloads)
	}

	if data, _ := os.ReadFile(p.stable); string(data) != "candidate installer" {
		t.Fatalf("the installer went back: %q", data)
	}

	if fileSum(t, ledgerFile) != ledgerBefore {
		t.Fatal("LedgerData.lua changed")
	}

	if now, _ := os.ReadFile(save); string(now) != string(savedBytes) {
		t.Fatalf("the game save changed:\n%s", now)
	}
}

func serveLedger(t *testing.T, i *Installer, ledger http.HandlerFunc) {
	t.Helper()
	target, err := url.Parse(baseOf(t, i))
	if err != nil {
		t.Fatal(err)
	}

	proxy := httputil.NewSingleHostReverseProxy(target)
	front := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/addon/ledger" {
			proxy.ServeHTTP(rw, r)

			return
		}

		ledger(rw, r)
	}))
	t.Cleanup(front.Close)
	i.NewClient = func(token string) (*api.Client, error) { return api.New(front.URL, token, "test") }
}

// The loot lists are optional. A reply that never comes must not hold a queued calendar command back: the pass sends the
// command first and asks for the lists last, with a time limit of its own.
func TestLedgerStallDoesNotDelayCalendar(t *testing.T) {
	i, clients, script, w, now := calendarPC(t, signupCommand(calSignup))

	armed := atomic.Bool{}
	asked := make(chan struct{}, 4)
	release := make(chan struct{})
	serveLedger(t, i, func(rw http.ResponseWriter, r *http.Request) {
		if armed.Load() {
			asked <- struct{}{}

			select {
			case <-release:
			case <-r.Context().Done():
			}
		}

		rw.WriteHeader(http.StatusNotFound)
	})

	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))

	if len(script.sent()) != 1 {
		t.Fatalf("the first command was not sent: %v", script.sent())
	}

	// A second command waits in the save. The next pass is a full pass, and the lists never answer.
	writeTestFile(t, savedFile(clients[0], "owner"), calendarSave(calInstall, testBinding, testBinding, signupCommand(calSignup), withdrawCommand(calWithdraw)))
	step(t, i, w, now.Add(2*sampleEvery))
	armed.Store(true)
	w.nextRefresh = time.Time{}

	done := make(chan error, 1)

	go func() {
		_, err := i.watchStep(context.Background(), w, now.Add(3*sampleEvery))
		done <- err
	}()

	select {
	case <-asked:
	case err := <-done:
		t.Fatalf("the pass ended without a request for the lists: %v", err)
	case <-time.After(10 * time.Second):
		t.Fatal("the pass never asked for the lists")
	}

	if got := script.sent(); len(got) != 2 || !strings.Contains(got[1], calWithdraw) {
		t.Fatalf("the queued command must be sent before the lists are asked for: %v", got)
	}

	close(release)

	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the pass did not end")
	}
}

// A reply that never comes ends at the time limit of the lists, so the next pass is not held back for a minute.
func TestLedgerStallEndsAtItsOwnTimeLimit(t *testing.T) {
	old := ledgerWait
	ledgerWait = 100 * time.Millisecond

	t.Cleanup(func() { ledgerWait = old })

	i, _, _, w, now := calendarPC(t)

	release := make(chan struct{})
	serveLedger(t, i, func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	})
	t.Cleanup(func() { close(release) })

	started := time.Now()
	step(t, i, w, now)

	if took := time.Since(started); took > 5*time.Second {
		t.Fatalf("the pass took %v", took)
	}
}
