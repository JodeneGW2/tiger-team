package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/app"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/installer"
	"tigerteam.gg/qm-uploader/internal/shortcut"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const (
	failRequest = "0123456789abcdef0123456789abcdef"
	failSecret  = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	failKey     = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
)

func failZip(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, _ := zw.Create("TigerQuartermaster/TigerQuartermaster.toc")
	_, _ = w.Write([]byte("## Interface: 16001\n## Version: 0.5.0\n"))
	_ = zw.Close()

	return buf.Bytes()
}

// failPC is a PC where the install of the addon can fail: the download has the wrong hash, or the Interface folder is a file.
func failPC(t *testing.T, badHash bool) (*installer.Installer, *bytes.Buffer, *int, string) {
	t.Helper()
	data := failZip(t)
	sum := sha256.Sum256(data)
	hash := hex.EncodeToString(sum[:])

	if badHash {
		hash = strings.Repeat("0", 64)
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/api/addon/install/start", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"request_id":%q,"poll_secret":%q,"url":"http://%s/addon/install/%s","expires_in":600}`, failRequest, failSecret, r.Host, failRequest)
	})
	mux.HandleFunc("/api/addon/install/poll", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintf(w, `{"status":"ready","grant":%q,"expires_in":600,"update_key":%q}`, failKey, failKey)
	})
	mux.HandleFunc("/api/addon/raider-latest", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintf(w, `{"addon":{"version":"0.5.0","sha256":%q,"size":%d,"path":"/downloads/TigerQuartermaster-0.5.0.zip"}}`, hash, len(data))
	})
	mux.HandleFunc("/downloads/", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(data) })
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)

	home := t.TempDir()
	client := filepath.Join(home, "Games", "world-of-warcraft", "_classic_beta_")

	if err := os.MkdirAll(filepath.Join(client, "WTF"), 0o755); err != nil {
		t.Fatal(err)
	}

	exe := filepath.Join(t.TempDir(), "qm-installer")

	if err := os.WriteFile(exe, []byte("installer"), 0o755); err != nil {
		t.Fatal(err)
	}

	listener, err := net.Listen("tcp", "127.0.0.1:0")

	if err != nil {
		t.Fatal(err)
	}

	address := listener.Addr().String()
	_ = listener.Close()
	out := &bytes.Buffer{}
	starts := new(int)
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	t.Cleanup(cancel)

	i := &installer.Installer{
		Env:         wow.Env{GOOS: "linux", Home: home, Getenv: func(string) string { return "" }},
		InstallName: "Raider PC", Out: out, Exe: exe, Version: "0.2.0", PollEvery: time.Millisecond,
		Store:    &config.Store{Dir: filepath.Join(home, "config")},
		Control:  app.Control(address),
		Shortcut: shortcut.Target{GOOS: "linux", Home: home, Getenv: func(string) string { return "" }},
		NewClient: func(token string) (*api.Client, error) {
			c, err := api.New(server.URL, token, "test")
			c.Attempts = 1
			return c, err
		},
		OpenURL: func(string) error { return nil },
		Start: func(string) error {
			*starts++
			control, ok := app.Control(address).Acquire(0)

			if !ok {
				return fmt.Errorf("no control")
			}

			go func() { <-ctx.Done(); control.Release() }()

			return nil
		},
	}

	return i, out, starts, client
}

func TestAFailedAddonInstallStillSetsUpTheWatcherAndSaysSo(t *testing.T) {
	i, out, starts, _ := failPC(t, true)

	err := execute(context.Background(), i, "install", nil)

	if err == nil || !strings.Contains(out.String(), "The addon install did not work") {
		t.Fatalf("err %v\n%s", err, out)
	}

	if *starts != 1 || !i.Control.Running() {
		t.Fatalf("the watcher must run so it retries: starts %d", *starts)
	}

	if strings.Contains(out.String(), "Installed v") {
		t.Fatalf("no completion line after a failed install:\n%s", out)
	}
}

func TestTheCompletionLineComesAfterTheWatcherCheck(t *testing.T) {
	i, out, starts, client := failPC(t, false)

	if err := execute(context.Background(), i, "install", nil); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}

	if *starts != 1 || !strings.HasSuffix(strings.TrimSpace(out.String()), "Installed v0.5.0.") {
		t.Fatalf("starts %d\n%s", *starts, out)
	}

	if _, err := os.Stat(filepath.Join(client, "Interface", "AddOns", "TigerQuartermaster", "TigerQuartermaster.toc")); err != nil {
		t.Fatal(err)
	}
}
