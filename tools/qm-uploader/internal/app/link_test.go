package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const (
	testRequestID = "0123456789abcdef0123456789abcdef"
	testSecret    = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
)

// linkSite is a Worker with the browser link routes. polls lists the answers of the polls in order;
// the last answer repeats.
type linkSite struct {
	srv        *httptest.Server
	starts     atomic.Int32
	polls      atomic.Int32
	codeCalls  atomic.Int32
	answers    []string
	startURL   func(base string) string
	expiresIn  int
	startError int
	pollError  int
	secretSeen atomic.Value
}

func newLinkSite(t *testing.T, answers ...string) *linkSite {
	t.Helper()

	l := &linkSite{answers: answers, expiresIn: 600}
	inner := &fakeSite{addonVersion: "0.4.0", addonZip: zipBytes(t, "0.4.0"), uploaderVersion: "0.2.0", binary: []byte("b")}
	mux := http.NewServeMux()

	mux.HandleFunc("/api/addon/link", func(w http.ResponseWriter, r *http.Request) { l.codeCalls.Add(1); w.WriteHeader(400) })
	mux.HandleFunc("/api/addon/link/start", func(w http.ResponseWriter, r *http.Request) {
		l.starts.Add(1)

		if l.startError != 0 {
			w.WriteHeader(l.startError)

			return
		}

		var body map[string]string

		_ = json.NewDecoder(r.Body).Decode(&body)

		if body["install_name"] == "" || r.Header.Get("Authorization") != "" {
			t.Errorf("start body %v auth %q", body, r.Header.Get("Authorization"))
		}

		address := l.srv.URL + "/officers/addon/link/" + testRequestID

		if l.startURL != nil {
			address = l.startURL(l.srv.URL)
		}

		_ = json.NewEncoder(w).Encode(map[string]any{"request_id": testRequestID, "poll_secret": testSecret, "url": address, "expires_in": l.expiresIn})
	})
	mux.HandleFunc("/api/addon/link/poll", func(w http.ResponseWriter, r *http.Request) {
		n := int(l.polls.Add(1))

		var body map[string]string

		_ = json.NewDecoder(r.Body).Decode(&body)
		l.secretSeen.Store(body["request_id"] + "/" + body["poll_secret"])

		if l.pollError != 0 {
			w.WriteHeader(l.pollError)
			_, _ = w.Write([]byte(`{"error":"bad_request"}`))

			return
		}

		answer := l.answers[min(n, len(l.answers))-1]

		switch answer {
		case "linked":
			_, _ = w.Write([]byte(`{"status":"linked","token":"` + testToken + `","member":"Alder"}`))
		default:
			_, _ = w.Write([]byte(`{"status":"` + answer + `"}`))
		}
	})
	mux.Handle("/", inner.handler(t))

	l.srv = httptest.NewServer(mux)
	t.Cleanup(l.srv.Close)

	return l
}

// newSetupApp makes an app with one WoW client folder and a stand-in browser.
func newSetupApp(t *testing.T, l *linkSite, opened *[]string, openErr error) (*App, *config.Store, string) {
	t.Helper()

	store, err := config.Open(filepath.Join(t.TempDir(), "cfg"))
	if err != nil {
		t.Fatal(err)
	}

	home := t.TempDir()
	client := filepath.Join(home, "Games", "world-of-warcraft", "_classic_beta_")
	_ = os.MkdirAll(filepath.Join(client, "Interface", "AddOns"), 0o755)

	a := &App{Store: store, Log: store.NewLog(), Version: "0.2.0", GOOS: "linux", GOARCH: "amd64", Exe: filepath.Join(t.TempDir(), "x"),
		Env:       wow.Env{GOOS: "linux", Home: home, Getenv: func(string) string { return "" }},
		PollEvery: 5 * time.Millisecond,
		OpenURL:   func(address string) error { *opened = append(*opened, address); return openErr },
		NewClient: func(cfg config.Config) (*api.Client, error) { return newTestClient(l.srv.URL, cfg.Token) }}

	return a, store, client
}

func TestSetupLinksInTheBrowserWithNoTyping(t *testing.T) {
	l := newLinkSite(t, "pending", "pending", "linked")

	var opened []string

	a, store, client := newSetupApp(t, l, &opened, nil)

	var out bytes.Buffer

	// No input at all: the browser link asks for nothing.
	if err := a.Setup(context.Background(), newReader(""), &out, SetupOptions{NoStart: true}); err != nil {
		t.Fatalf("%v\n%s", err, out.String())
	}

	cfg, err := store.LoadConfig()
	if err != nil || cfg.Token != testToken || cfg.Member != "Alder" || cfg.WoWPath != client {
		t.Fatalf("%+v %v", cfg, err)
	}

	if len(opened) != 1 || opened[0] != l.srv.URL+"/officers/addon/link/"+testRequestID {
		t.Fatalf("opened %v", opened)
	}

	if l.polls.Load() != 3 || l.codeCalls.Load() != 0 {
		t.Fatalf("polls %d, code calls %d", l.polls.Load(), l.codeCalls.Load())
	}

	if seen, _ := l.secretSeen.Load().(string); seen != testRequestID+"/"+testSecret {
		t.Fatalf("poll sent %q", seen)
	}

	if !strings.Contains(out.String(), "Click Link this PC") || strings.Contains(out.String(), testToken) || strings.Contains(out.String(), testSecret) {
		t.Fatalf("output:\n%s", out.String())
	}

	if !strings.Contains(out.String(), "Addon 0.4.0 installed") {
		t.Fatalf("the addon is installed after the link:\n%s", out.String())
	}

	// A linked PC asks for nothing the second time.
	if err := a.Setup(context.Background(), newReader(""), &out, SetupOptions{NoStart: true}); err != nil || l.starts.Load() != 1 {
		t.Fatalf("second setup: %v starts %d", err, l.starts.Load())
	}
}

func TestRelinkStartsANewBrowserLinkEvenWhenLinked(t *testing.T) {
	l := newLinkSite(t, "linked")

	var opened []string

	a, store, _ := newSetupApp(t, l, &opened, nil)
	_ = store.SaveConfig(config.Config{Token: strings.Repeat("c", 64), Member: "Old", InstallName: "pc", WoWPath: ""})

	var out bytes.Buffer

	if err := a.Setup(context.Background(), newReader(""), &out, SetupOptions{NoStart: true, Relink: true}); err != nil {
		t.Fatalf("%v\n%s", err, out.String())
	}

	cfg, _ := store.LoadConfig()

	if cfg.Token != testToken || l.starts.Load() != 1 {
		t.Fatalf("token %q starts %d", cfg.Token, l.starts.Load())
	}
}

func TestBrowserLinkShowsTheAddressWhenNoBrowserOpens(t *testing.T) {
	l := newLinkSite(t, "linked")

	var opened []string

	a, store, _ := newSetupApp(t, l, &opened, errors.New("no browser here"))

	var out bytes.Buffer

	if err := a.Setup(context.Background(), newReader(""), &out, SetupOptions{NoStart: true}); err != nil {
		t.Fatalf("%v\n%s", err, out.String())
	}

	if !strings.Contains(out.String(), "Open this address in any browser:\n  "+l.srv.URL+"/officers/addon/link/"+testRequestID) {
		t.Fatalf("the address must be shown:\n%s", out.String())
	}

	if cfg, _ := store.LoadConfig(); cfg.Token != testToken {
		t.Fatal("a missing browser must not stop the link")
	}
}

func TestBrowserLinkExpiredSavesNoToken(t *testing.T) {
	l := newLinkSite(t, "pending", "expired")

	var opened []string

	a, store, _ := newSetupApp(t, l, &opened, nil)

	err := a.Setup(context.Background(), newReader(""), &bytes.Buffer{}, SetupOptions{NoStart: true})

	if err == nil || !strings.Contains(err.Error(), "ran out of time") {
		t.Fatalf("err %v", err)
	}

	if cfg, _ := store.LoadConfig(); cfg.Token != "" {
		t.Fatal("no token after an expired request")
	}
}

func TestBrowserLinkGivesUpWhenTheRequestTimeIsOver(t *testing.T) {
	l := newLinkSite(t, "pending")
	l.expiresIn = 1

	var opened []string

	a, _, _ := newSetupApp(t, l, &opened, nil)

	started := time.Now()
	err := a.Setup(context.Background(), newReader(""), &bytes.Buffer{}, SetupOptions{NoStart: true})

	if err == nil || !strings.Contains(err.Error(), "ran out of time") || time.Since(started) > 5*time.Second {
		t.Fatalf("err %v after %v", err, time.Since(started))
	}
}

func TestBrowserLinkKeepsPollingThroughServerErrors(t *testing.T) {
	l := newLinkSite(t, "linked")

	var opened []string

	a, store, _ := newSetupApp(t, l, &opened, nil)

	// The first polls fail with 503, then the site answers.
	var fails atomic.Int32

	inner := l.srv.Config.Handler
	l.srv.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/addon/link/poll" && fails.Add(1) <= 2 {
			w.WriteHeader(503)

			return
		}

		inner.ServeHTTP(w, r)
	})

	if err := a.Setup(context.Background(), newReader(""), &bytes.Buffer{}, SetupOptions{NoStart: true}); err != nil {
		t.Fatal(err)
	}

	if cfg, _ := store.LoadConfig(); cfg.Token != testToken {
		t.Fatal("not linked")
	}
}

func TestBrowserLinkStopsOnARefusalAndOnAFailedStart(t *testing.T) {
	var opened []string

	l := newLinkSite(t, "pending")
	l.pollError = 400

	a, _, _ := newSetupApp(t, l, &opened, nil)

	if err := a.Setup(context.Background(), newReader(""), &bytes.Buffer{}, SetupOptions{NoStart: true}); err == nil || !strings.Contains(err.Error(), "did not work") {
		t.Fatalf("a refused poll must stop: %v", err)
	}

	l = newLinkSite(t, "pending")
	l.startError = 400

	b, _, _ := newSetupApp(t, l, &opened, nil)
	b.PollEvery = time.Millisecond

	err := b.Setup(context.Background(), newReader(""), &bytes.Buffer{}, SetupOptions{NoStart: true})

	if err == nil || !strings.Contains(err.Error(), "qm-uploader link CODE") {
		t.Fatalf("a failed start points to the code fallback: %v", err)
	}
}

func TestBrowserLinkRefusesAnAddressOfAnotherSite(t *testing.T) {
	for _, address := range []string{"https://evil.test/officers/addon/link/" + testRequestID, "file:///etc/passwd", "-flag"} {
		l := newLinkSite(t, "linked")
		l.startURL = func(string) string { return address }

		var opened []string

		a, _, _ := newSetupApp(t, l, &opened, nil)

		if err := a.Setup(context.Background(), newReader(""), &bytes.Buffer{}, SetupOptions{NoStart: true}); err == nil || len(opened) != 0 {
			t.Fatalf("%q: err %v opened %v", address, err, opened)
		}
	}
}

func TestBrowserLinkStopsWhenTheUserCancels(t *testing.T) {
	l := newLinkSite(t, "pending")

	var opened []string

	a, _, _ := newSetupApp(t, l, &opened, nil)
	ctx, cancel := context.WithCancel(context.Background())

	go func() { time.Sleep(30 * time.Millisecond); cancel() }()

	if err := a.Setup(ctx, newReader(""), &bytes.Buffer{}, SetupOptions{NoStart: true}); err == nil {
		t.Fatal("a cancelled setup must stop")
	}
}

func TestBrowserCommandForEachSystem(t *testing.T) {
	address := "https://tigerteam.gg/officers/addon/link/" + testRequestID

	for goos, want := range map[string]string{"windows": "rundll32 url.dll,FileProtocolHandler " + address, "darwin": "open " + address, "linux": "xdg-open " + address, "freebsd": "xdg-open " + address} {
		name, args := browserCommand(goos, address)

		if got := strings.Join(append([]string{name}, args...), " "); got != want {
			t.Errorf("%s: %q, want %q", goos, got, want)
		}
	}
}
