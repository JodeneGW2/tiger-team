package installer

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/app"
	"tigerteam.gg/qm-uploader/internal/autostart"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/shortcut"
	"tigerteam.gg/qm-uploader/internal/wow"
)

func macRig(t *testing.T, s *site, choose func() (string, error)) *rig {
	t.Helper()
	r := newRig(t, s, nil)
	r.installer.Env = wow.Env{GOOS: "darwin", Home: t.TempDir(), Volumes: t.TempDir(), Getenv: func(string) string { return "" }, ChooseFolder: choose}

	return r
}

func TestAMacWithNoFoundClientAsksForTheFolderAndSavesIt(t *testing.T) {
	s := newSite(t, "ready")
	var r *rig
	r = macRig(t, s, func() (string, error) { return filepath.Dir(r.client), nil })

	if _, err := r.installer.Install(context.Background()); err != nil {
		t.Fatalf("%v\n%s", err, r.out)
	}

	if r.installedVersion() != "0.5.0" || r.installer.WoWPath != r.client {
		t.Fatalf("version %q path %q", r.installedVersion(), r.installer.WoWPath)
	}
}

func TestAMacStopsWhenTheChooserFailsOrTheFolderIsWrong(t *testing.T) {
	s := newSite(t, "ready")
	wrong := t.TempDir()
	r := macRig(t, s, func() (string, error) { return "", errors.New("cancelled") })
	_, err := r.installer.Install(context.Background())

	if err == nil || !strings.Contains(err.Error(), "cancelled") || !strings.Contains(err.Error(), "Open the installer again") {
		t.Fatalf("a failed chooser: %v", err)
	}

	r.installer.Env.ChooseFolder = func() (string, error) { return wrong, nil }

	if _, err := r.installer.Install(context.Background()); err == nil || !strings.Contains(err.Error(), "not the WoW Forever client") || r.installedVersion() != "0.4.0" {
		t.Fatalf("a wrong folder: %v", err)
	}
}

func TestAMacAsksForTheFolderAgainWhenTheSavedFolderIsGone(t *testing.T) {
	s := newSite(t, "ready")
	var r *rig
	r = macRig(t, s, func() (string, error) { return filepath.Dir(r.client), nil })
	r.installer.Store = &config.Store{Dir: t.TempDir()}
	r.installer.Shortcut = shortcut.Target{GOOS: "darwin", Home: t.TempDir(), Getenv: func(string) string { return "" }}

	if _, err := r.installer.Run(context.Background()); err != nil {
		t.Fatalf("%v\n%s", err, r.out)
	}

	moved := filepath.Join(t.TempDir(), "World of Warcraft")

	if err := os.Rename(filepath.Dir(r.client), moved); err != nil {
		t.Fatal(err)
	}

	r.installer.WoWPath = ""
	r.installer.Exe = filepath.Join(t.TempDir(), "newer")
	r.installer.Env.ChooseFolder = func() (string, error) { return moved, nil }

	if err := os.WriteFile(r.installer.Exe, []byte("newer app"), 0o755); err != nil {
		t.Fatal(err)
	}

	if _, err := r.installer.Run(context.Background()); err != nil {
		t.Fatalf("%v\n%s", err, r.out)
	}

	if data, err := os.ReadFile(shortcut.StableExe(r.installer.Shortcut)); err != nil || string(data) != "newer app" {
		t.Fatalf("the installed copy must be the opened app: %q %v", data, err)
	}

	if saved, err := r.installer.Store.LoadInstaller(); err != nil || saved.WoWPath != filepath.Join(moved, filepath.Base(r.client)) {
		t.Fatalf("saved %q err %v", saved.WoWPath, err)
	}
}

func TestAClientWithOnlyWTFInstalls(t *testing.T) {
	s := newSite(t, "ready")
	r := newRig(t, s, nil)

	if err := os.RemoveAll(filepath.Join(r.client, "Interface")); err != nil {
		t.Fatal(err)
	}

	if err := os.MkdirAll(filepath.Join(r.client, "WTF"), 0o755); err != nil {
		t.Fatal(err)
	}

	if _, err := r.installer.Install(context.Background()); err != nil || r.installedVersion() != "0.5.0" {
		t.Fatalf("err %v version %q\n%s", err, r.installedVersion(), r.out)
	}
}

func TestAFailedFolderIsNamedInTheError(t *testing.T) {
	s := newSite(t, "ready")
	r := newRig(t, s, nil)
	interfaceDir := filepath.Join(r.client, "Interface")

	if err := os.RemoveAll(interfaceDir); err != nil {
		t.Fatal(err)
	}

	if err := os.WriteFile(interfaceDir, []byte("a file"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := os.MkdirAll(filepath.Join(r.client, "WTF"), 0o755); err != nil {
		t.Fatal(err)
	}

	if _, err := r.installer.Install(context.Background()); err == nil || !strings.Contains(err.Error(), filepath.Join(interfaceDir, "AddOns")) {
		t.Fatalf("err %v", err)
	}
}

type launchd struct {
	mu      sync.Mutex
	calls   [][]string
	loaded  bool
	control app.Control
	lock    *app.Lock
}

func (l *launchd) run(args ...string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.calls = append(l.calls, args)

	switch args[0] {
	case "print":
		if !l.loaded {
			return errors.New("not loaded")
		}
	case "bootout":
		if !l.loaded {
			return errors.New("not loaded")
		}

		l.loaded = false
	case "bootstrap":
		l.loaded = true

		fallthrough
	case "kickstart":
		l.lock, _ = l.control.Acquire(0)
	}

	return nil
}

func (l *launchd) verbs() string {
	var verbs []string

	for _, call := range l.calls {
		verbs = append(verbs, call[0])
	}

	return strings.Join(verbs, " ")
}

func macWatcher(t *testing.T) (*pc, *launchd) {
	t.Helper()
	s := newSite(t, "ready")
	p := newPC(t, s)
	i := p.installer
	i.Shortcut.GOOS = "darwin"
	i.Control = testControl(t)
	i.Start = func(string) error { return errors.New("a Mac must not start a detached copy") }
	fake := &launchd{control: i.Control}
	i.Launchctl = fake.run
	t.Cleanup(func() {
		if fake.lock != nil {
			fake.lock.Release()
		}
	})
	return p, fake
}

func TestAMacLetsLaunchdStartTheWatcherAndStartsNoDetachedCopy(t *testing.T) {
	p, fake := macWatcher(t)
	i := p.installer
	saveKey(t, p.store, testKey, p.client)

	if registration, start := i.EnsureWatcher(context.Background(), false); registration != nil || start != nil {
		t.Fatalf("register %v start %v", registration, start)
	}

	if got := fake.verbs(); got != "print bootout bootstrap" {
		t.Fatalf("first run: %s", got)
	}

	fake.calls = nil

	if registration, start := i.EnsureWatcher(context.Background(), false); registration != nil || start != nil || fake.verbs() != "print" {
		t.Fatalf("a loaded and running watcher is left alone: %q %v %v", fake.verbs(), registration, start)
	}

	i.Status()

	if got := p.out.String(); !strings.Contains(got, "Start at login file saved: yes\nLaunchd agent loaded: yes\nProgram answers: yes\n") {
		t.Fatalf("status %q", got)
	}

	if !autostart.Registered(i.autostartTarget()) || !strings.HasPrefix(shortcut.StableExe(i.Shortcut), p.home) {
		t.Fatal("the agent file is saved")
	}
}

func TestAMacWatcherThatDoesNotAnswerIsAnError(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)
	i := p.installer
	i.Shortcut.GOOS = "darwin"
	i.Control = testControl(t)
	saveKey(t, p.store, testKey, p.client)
	i.Launchctl = func(args ...string) error {
		if args[0] == "print" || args[0] == "bootout" {
			return errors.New("not loaded")
		}

		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 300*1e6)
	defer cancel()

	if _, start := i.EnsureWatcher(ctx, true); start == nil {
		t.Fatal("launchd started nothing, so the check must fail")
	}
}

func TestAMacStartsALoadedAgentThatHasNoRunningWatcher(t *testing.T) {
	p, fake := macWatcher(t)
	i := p.installer
	saveKey(t, p.store, testKey, p.client)
	fake.loaded = true
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	if registration, start := i.EnsureWatcher(ctx, false); registration != nil || start != nil {
		t.Fatalf("register %v start %v", registration, start)
	}

	if got := fake.verbs(); !strings.HasSuffix(got, "bootout print bootstrap") || !i.controller().Running() {
		t.Fatalf("a loaded agent with no watcher must be started again: %s", got)
	}
}

func TestAMacWatcherRestartsThroughLaunchdAfterAnUpdate(t *testing.T) {
	p, fake := macWatcher(t)
	i := p.installer
	fake.loaded = true
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	if err := i.startWatcher(ctx); err != nil {
		t.Fatalf("the restarted watcher must run: %v", err)
	}

	if got := fake.verbs(); !strings.HasPrefix(got, "print kickstart") {
		t.Fatalf("launchctl calls %q", got)
	}
}
