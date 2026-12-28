package app

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"tigerteam.gg/qm-uploader/internal/wow"
)

func macApp(r *rig, calls *[][]string, answers bool) {
	r.app.GOOS = "darwin"
	r.app.Env.GOOS = "darwin"
	r.app.Answers = func() bool { return answers }
	loaded := false
	r.app.Launchctl = func(args ...string) error {
		*calls = append(*calls, args)

		switch args[0] {
		case "print", "bootout":
			if !loaded {
				return errors.New("not loaded")
			}

			if args[0] == "bootout" {
				loaded = false
			}
		case "bootstrap":
			loaded = true
		}

		return nil
	}
}

func macSite(t *testing.T) *fakeSite {
	return &fakeSite{addonVersion: "0.3.0", addonZip: zipBytes(t, "0.3.0"), uploaderVersion: "0.1.0", binary: []byte("b")}
}

func TestAClientWithOnlyWTFGetsTheAddonFromTheUploader(t *testing.T) {
	r := newRig(t, macSite(t))
	_ = os.RemoveAll(filepath.Join(r.client, "Interface"))
	_ = os.MkdirAll(filepath.Join(r.client, "WTF"), 0o755)
	c, _ := r.app.NewClientFor(r.cfg)

	if _, err := r.app.CheckUpdates(context.Background(), c, r.cfg); err != nil || addonVersion(t, r) != "0.3.0" {
		t.Fatalf("err %v version %q", err, addonVersion(t, r))
	}
}

func TestAMacWithNoFoundClientAsksForTheFolder(t *testing.T) {
	r := newRig(t, macSite(t))
	r.app.Env = wow.Env{GOOS: "darwin", Home: t.TempDir(), Volumes: t.TempDir(), Getenv: func(string) string { return "" }}
	r.app.Env.ChooseFolder = func() (string, error) { return filepath.Dir(r.client), nil }

	path, err := r.app.findWoW(newReader(""), &bytes.Buffer{}, "")

	if err != nil || path != r.client {
		t.Fatalf("path %q err %v", path, err)
	}

	r.app.Env.ChooseFolder = func() (string, error) { return "", errors.New("cancelled") }

	if _, err := r.app.findWoW(newReader(""), &bytes.Buffer{}, ""); err == nil || !strings.Contains(err.Error(), "Open the uploader again") {
		t.Fatalf("a failed chooser says what to do: %v", err)
	}
}

func TestSetupPrintsNoSuccessLineWhenTheAddonInstallFailed(t *testing.T) {
	site := macSite(t)
	site.badHash = true
	r := newRig(t, site)
	var calls [][]string
	macApp(r, &calls, true)
	var out bytes.Buffer

	if err := r.app.Setup(context.Background(), newReader(""), &out, SetupOptions{}); err != nil {
		t.Fatalf("%v\n%s", err, out.String())
	}

	text := out.String()

	if strings.Contains(text, "Done.") || !strings.Contains(text, "The addon install did not work") || !strings.Contains(text, "tries the addon install again") {
		t.Fatalf("output:\n%s", text)
	}

	if len(calls) != 2 || calls[0][0] != "bootout" || calls[1][0] != "bootstrap" || !strings.HasPrefix(calls[1][1], "gui/") {
		t.Fatalf("launchctl calls %v", calls)
	}
}

func TestSetupOnAMacLetsLaunchdStartTheUploaderAndChecksIt(t *testing.T) {
	r := newRig(t, macSite(t))
	var calls [][]string
	macApp(r, &calls, true)
	var out bytes.Buffer

	if err := r.app.Setup(context.Background(), newReader(""), &out, SetupOptions{}); err != nil || !strings.Contains(out.String(), "Done. The uploader runs in the background") {
		t.Fatalf("%v\n%s", err, out.String())
	}

	if len(calls) != 2 {
		t.Fatalf("launchctl calls %v", calls)
	}
}

func TestSetupOnAMacReportsAnUploaderThatDoesNotAnswer(t *testing.T) {
	r := newRig(t, macSite(t))
	var calls [][]string
	macApp(r, &calls, false)
	var out bytes.Buffer

	if err := r.app.Setup(context.Background(), newReader(""), &out, SetupOptions{}); err != nil || strings.Contains(out.String(), "Done.") || !strings.Contains(out.String(), "did not start now: the uploader did not answer") {
		t.Fatalf("%v\n%s", err, out.String())
	}
}

func TestMacStatusHasThreeFacts(t *testing.T) {
	r := newRig(t, macSite(t))
	var calls [][]string
	macApp(r, &calls, true)
	r.app.Launchctl = func(...string) error { return nil }
	var out bytes.Buffer
	r.app.Status(&out, true)

	if !strings.Contains(out.String(), "Start at login file saved: no\nLaunchd agent loaded: yes\nProgram answers: yes\n") {
		t.Fatalf("status:\n%s", out.String())
	}
}

func TestAMacUpdateRestartsThroughLaunchdAndStartsNoDetachedCopy(t *testing.T) {
	r := newRig(t, macSite(t))
	var calls [][]string
	macApp(r, &calls, true)
	r.app.Launchctl = func(args ...string) error {
		calls = append(calls, args)

		return nil
	}

	if err := r.app.Relaunch("/must/not/run"); err != nil {
		t.Fatal(err)
	}

	if len(calls) != 2 || calls[0][0] != "print" || calls[1][0] != "kickstart" || calls[1][1] != "-k" {
		t.Fatalf("launchctl calls %v", calls)
	}
}
