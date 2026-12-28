package installer

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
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
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const (
	testRequestID = "0123456789abcdef0123456789abcdef"
	testSecret    = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	testGrant     = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
	testKey       = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
	otherKey      = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
)

func addonZip(t *testing.T, version string) []byte {
	t.Helper()

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	w, _ := zw.Create("TigerQuartermaster/TigerQuartermaster.toc")
	_, _ = w.Write([]byte("## Interface: 16001\n## Version: " + version + "\n"))
	_ = zw.Close()

	return buf.Bytes()
}

func hexSum(b []byte) string {
	s := sha256.Sum256(b)

	return hex.EncodeToString(s[:])
}

// site is a Worker with the install routes. answers are the poll answers in order; the last repeats.
type site struct {
	srv       *httptest.Server
	answers   []string
	zip       []byte
	badHash   bool
	pageURL   func(base string) string
	polls     atomic.Int32
	downloads atomic.Int32
	starts    atomic.Int32
	// refuseKey makes the site answer 401 for the update key. keyError makes it answer this status for the key.
	refuseKey bool
	keyError  int
	// forgets counts the calls of the forget route; forgetStatus is its answer (200 when 0).
	forgets      atomic.Int32
	forgetStatus int
	// installerVersion is the installer version of the manifest; installerBin is that build for linux-amd64.
	installerVersion string
	installerBin     []byte
	installerMissing bool
	// version is the addon version of the manifest and of the ZIP.
	version string
	// onStart runs when an install request starts.
	onStart func()
	// auth records the Authorization header of each route.
	auth map[string]string
}

func newSite(t *testing.T, answers ...string) *site {
	t.Helper()

	s := &site{answers: answers, zip: addonZip(t, "0.5.0"), auth: map[string]string{}, installerVersion: "0.2.0", installerBin: []byte("new installer"), version: "0.5.0"}
	mux := http.NewServeMux()

	mux.HandleFunc("/api/addon/install/start", func(w http.ResponseWriter, r *http.Request) {
		var body map[string]string

		_ = json.NewDecoder(r.Body).Decode(&body)

		if r.Method != http.MethodPost || body["install_name"] == "" {
			t.Errorf("start %s %v", r.Method, body)
		}

		s.starts.Add(1)

		if s.onStart != nil {
			s.onStart()
		}

		s.auth["start"] = r.Header.Get("Authorization")
		address := s.srv.URL + "/addon/install/" + testRequestID

		if s.pageURL != nil {
			address = s.pageURL(s.srv.URL)
		}

		_ = json.NewEncoder(w).Encode(map[string]any{"request_id": testRequestID, "poll_secret": testSecret, "url": address, "expires_in": 600})
	})
	mux.HandleFunc("/api/addon/install/poll", func(w http.ResponseWriter, r *http.Request) {
		n := int(s.polls.Add(1))
		answer := s.answers[min(n, len(s.answers))-1]

		switch answer {
		case "ready":
			_, _ = w.Write([]byte(`{"status":"ready","grant":"` + testGrant + `","expires_in":600,"update_key":"` + testKey + `"}`))
		case "503":
			w.WriteHeader(http.StatusServiceUnavailable)
		default:
			_, _ = w.Write([]byte(`{"status":"` + answer + `"}`))
		}
	})
	mux.HandleFunc("/api/addon/raider-latest", func(w http.ResponseWriter, r *http.Request) {
		s.auth["latest"] = r.Header.Get("Authorization")

		if !s.allowed(w, r) {
			return
		}

		hash := hexSum(s.zip)

		if s.badHash {
			hash = strings.Repeat("0", 64)
		}

		_ = json.NewEncoder(w).Encode(map[string]any{
			"addon":     map[string]any{"version": s.version, "sha256": hash, "size": len(s.zip), "path": "/downloads/TigerQuartermaster-" + s.version + ".zip"},
			"installer": map[string]any{"version": s.installerVersion, "linux-amd64": map[string]any{"sha256": hexSum(s.installerBin), "size": len(s.installerBin), "path": "/downloads/qm-installer-" + s.installerVersion + "-linux-amd64"}},
		})
	})
	mux.HandleFunc("/downloads/", func(w http.ResponseWriter, r *http.Request) {
		if !s.allowed(w, r) {
			return
		}

		switch name := strings.TrimPrefix(r.URL.Path, "/downloads/"); {
		case strings.HasPrefix(name, "TigerQuartermaster-"):
			s.downloads.Add(1)
			s.auth["download"] = r.Header.Get("Authorization")
			_, _ = w.Write(s.zip)
		case strings.HasPrefix(name, "qm-installer-") && !s.installerMissing:
			_, _ = w.Write(s.installerBin)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
	mux.HandleFunc("/api/addon/install/forget", func(w http.ResponseWriter, r *http.Request) {
		s.forgets.Add(1)
		s.auth["forget"] = r.Header.Get("Authorization")

		if s.forgetStatus != 0 {
			w.WriteHeader(s.forgetStatus)

			return
		}

		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	s.srv = httptest.NewServer(mux)
	t.Cleanup(s.srv.Close)

	return s
}

// allowed accepts the grant, and the update key unless the site refuses it.
func (s *site) allowed(w http.ResponseWriter, r *http.Request) bool {
	switch auth := r.Header.Get("Authorization"); {
	case auth == "Bearer "+testGrant:
		return true
	case auth == "Bearer "+testKey && s.keyError != 0:
		w.WriteHeader(s.keyError)

		return false
	case auth == "Bearer "+testKey && !s.refuseKey:
		return true
	}

	w.WriteHeader(http.StatusUnauthorized)
	_, _ = w.Write([]byte(`{"error":"unauthorized"}`))

	return false
}

// rig is one PC with a Forever client that holds an old addon and its Data.lua.
type rig struct {
	installer *Installer
	client    string
	out       *bytes.Buffer
	opened    []string
}

func newRig(t *testing.T, s *site, openErr error) *rig {
	t.Helper()

	home := t.TempDir()
	client := filepath.Join(home, "Games", "world-of-warcraft", "_classic_beta_")
	old := filepath.Join(client, "Interface", "AddOns", wow.AddonName)

	_ = os.MkdirAll(old, 0o755)
	_ = os.WriteFile(filepath.Join(old, wow.AddonName+".toc"), []byte("## Interface: 16001\n## Version: 0.4.0\n"), 0o644)
	_ = os.WriteFile(filepath.Join(old, "Data.lua"), []byte("TigerQuartermasterData = { schema = 2 }\n"), 0o644)

	r := &rig{client: client, out: &bytes.Buffer{}}
	r.installer = &Installer{
		Env:         wow.Env{GOOS: "linux", Home: home, Getenv: func(string) string { return "" }},
		InstallName: "Raider PC",
		NewClient:   func(token string) (*api.Client, error) { return api.New(s.srv.URL, token, "test") },
		OpenURL:     func(address string) error { r.opened = append(r.opened, address); return openErr },
		PollEvery:   5 * time.Millisecond,
		Out:         r.out,
	}

	return r
}

func (r *rig) installedVersion() string {
	v, _ := update.InstalledVersion(wow.AddonDir(r.client))

	return v
}

func TestInstallsWithOneBrowserClickAndAShortLivedGrant(t *testing.T) {
	s := newSite(t, "pending", "pending", "ready")
	r := newRig(t, s, nil)

	outcome, err := r.installer.Run(context.Background())

	if err != nil {
		t.Fatalf("run: %v\n%s", err, r.out)
	}

	if version := outcome.Version; version != "0.5.0" || !outcome.Installed || r.installedVersion() != "0.5.0" {
		t.Fatalf("version %q installed %q", version, r.installedVersion())
	}

	if len(r.opened) != 1 || r.opened[0] != s.srv.URL+"/addon/install/"+testRequestID {
		t.Fatalf("opened %v", r.opened)
	}

	if s.auth["start"] != "" || s.auth["latest"] != "Bearer "+testGrant || s.auth["download"] != "Bearer "+testGrant {
		t.Fatalf("the request has no credential, and the grant reads the manifest and the ZIP: %v", s.auth)
	}

	if data, _ := os.ReadFile(filepath.Join(wow.AddonDir(r.client), "Data.lua")); !strings.Contains(string(data), "schema = 2") {
		t.Fatalf("a current Data.lua stays: %q", data)
	}

	if !strings.Contains(r.out.String(), "Install on this PC") || strings.Contains(r.out.String(), testGrant) {
		t.Fatalf("the output names the button and never the grant:\n%s", r.out)
	}
}

func TestAHashMismatchLeavesTheOldAddon(t *testing.T) {
	s := newSite(t, "ready")
	s.badHash = true
	r := newRig(t, s, nil)

	if _, err := r.installer.Run(context.Background()); err == nil || !strings.Contains(err.Error(), "Nothing was changed") {
		t.Fatalf("err %v", err)
	}

	if r.installedVersion() != "0.4.0" {
		t.Fatalf("installed %q", r.installedVersion())
	}
}

func TestAnExpiredRequestDownloadsNothing(t *testing.T) {
	s := newSite(t, "pending", "expired")
	r := newRig(t, s, nil)

	if _, err := r.installer.Run(context.Background()); err == nil || !strings.Contains(err.Error(), "ran out of time") {
		t.Fatalf("err %v", err)
	}

	if s.downloads.Load() != 0 || r.installedVersion() != "0.4.0" {
		t.Fatalf("downloads %d installed %q", s.downloads.Load(), r.installedVersion())
	}
}

func TestPollsThroughServerErrors(t *testing.T) {
	s := newSite(t, "503", "pending", "ready")
	r := newRig(t, s, nil)

	if _, err := r.installer.Run(context.Background()); err != nil {
		t.Fatal(err)
	}

	if s.polls.Load() != 3 {
		t.Fatalf("polls %d", s.polls.Load())
	}
}

func TestShowsTheAddressWhenNoBrowserOpens(t *testing.T) {
	s := newSite(t, "ready")
	r := newRig(t, s, errors.New("no browser"))

	if _, err := r.installer.Run(context.Background()); err != nil {
		t.Fatal(err)
	}

	if !strings.Contains(r.out.String(), "Open this address in any browser:\n  "+s.srv.URL+"/addon/install/"+testRequestID) {
		t.Fatalf("output:\n%s", r.out)
	}
}

func TestRefusesAnInstallPageOfAnotherSite(t *testing.T) {
	for _, page := range []func(string) string{
		func(string) string { return "https://evil.example/addon/install/" + testRequestID },
		func(base string) string { return base + "/officers/addon/link/" + testRequestID },
	} {
		s := newSite(t, "ready")
		s.pageURL = page
		r := newRig(t, s, nil)

		if _, err := r.installer.Run(context.Background()); err == nil || len(r.opened) != 0 {
			t.Fatalf("err %v opened %v", err, r.opened)
		}
	}
}

func TestNoForeverClientSaysToOpenTheInstallerAgain(t *testing.T) {
	s := newSite(t, "ready")
	r := newRig(t, s, nil)
	r.installer.Env.Home = t.TempDir()

	if _, err := r.installer.Run(context.Background()); err == nil || !strings.Contains(err.Error(), "Open the installer again") || strings.Contains(err.Error(), "--wow") {
		t.Fatalf("err %v", err)
	}

	if s.polls.Load() != 0 {
		t.Fatal("no install request before a client is found")
	}

	r.installer.WoWPath = filepath.Dir(r.client)

	if _, err := r.installer.Run(context.Background()); err != nil || r.installedVersion() != "0.5.0" {
		t.Fatalf("with --wow: err %v installed %q", err, r.installedVersion())
	}
}

func TestInstallsInAClientWithNoAddOnsFolder(t *testing.T) {
	s := newSite(t, "ready")
	r := newRig(t, s, nil)

	_ = os.RemoveAll(filepath.Join(r.client, "Interface", "AddOns"))

	if _, err := r.installer.Run(context.Background()); err != nil || r.installedVersion() != "0.5.0" {
		t.Fatalf("err %v installed %q", err, r.installedVersion())
	}
}
