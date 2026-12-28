package installer

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/autostart"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/shortcut"
	"tigerteam.gg/qm-uploader/internal/wow"
)

// pc is a rig with the pieces of the one-click update: a key store, a stable folder, a shortcut target and a running program.
type pc struct {
	*rig
	home   string
	store  *config.Store
	exe    string
	stable string
}

func newPC(t *testing.T, s *site) *pc {
	t.Helper()

	r := newRig(t, s, nil)
	home := r.installer.Env.Home
	exe := filepath.Join(t.TempDir(), "qm-installer-0.2.0-linux-amd64")

	if err := os.WriteFile(exe, []byte("installer v0.2.0"), 0o755); err != nil {
		t.Fatal(err)
	}

	if err := os.MkdirAll(filepath.Join(home, "Desktop"), 0o755); err != nil {
		t.Fatal(err)
	}

	target := shortcut.Target{GOOS: "linux", Home: home, Getenv: func(string) string { return "" }}
	store := &config.Store{Dir: filepath.Join(home, ".config", "TigerQuartermaster")}

	r.installer.Store = store
	r.installer.Shortcut = target
	r.installer.Exe = exe
	r.installer.Version = "0.2.0"
	r.installer.Platform = "linux-amd64"

	return &pc{rig: r, home: home, store: store, exe: exe, stable: shortcut.StableExe(target)}
}

func (p *pc) menuEntry() string {
	return filepath.Join(p.home, ".local", "share", "applications", "tiger-quartermaster-update.desktop")
}

func (p *pc) desktopEntry() string {
	return filepath.Join(p.home, "Desktop", "tiger-quartermaster-update.desktop")
}

// fastClient does not retry, so a server error ends the run at once.
func fastClient(s *site, token string) (*api.Client, error) {
	c, err := api.New(s.srv.URL, token, "test")

	if c != nil {
		c.Attempts = 1
	}

	return c, err
}

func exists(path string) bool {
	_, err := os.Stat(path)

	return err == nil
}

func (p *pc) firstInstall(t *testing.T) {
	t.Helper()

	if _, err := p.installer.Run(context.Background()); err != nil {
		t.Fatalf("first install: %v\n%s", err, p.out)
	}

	p.out.Reset()
	p.opened = nil
}

func TestTheFirstInstallSavesTheKeyCopiesItselfAndAddsTheShortcut(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)

	outcome, err := p.installer.Run(context.Background())

	if err != nil || !outcome.Installed || outcome.Version != "0.5.0" {
		t.Fatalf("outcome %+v err %v\n%s", outcome, err, p.out)
	}

	saved, err := p.store.LoadInstaller()

	if err != nil || saved.UpdateKey != testKey || saved.InstallName != "Raider PC" {
		t.Fatalf("saved %+v err %v", saved, err)
	}

	if runtime.GOOS != "windows" {
		if info, _ := os.Stat(filepath.Join(p.store.Dir, "installer.json")); info.Mode().Perm() != 0o600 {
			t.Fatalf("the key file has mode %v", info.Mode().Perm())
		}
	}

	if data, _ := os.ReadFile(p.stable); string(data) != "installer v0.2.0" {
		t.Fatalf("the stable copy has %q", data)
	}

	for _, path := range []string{p.menuEntry(), p.desktopEntry()} {
		data, _ := os.ReadFile(path)

		if !strings.Contains(string(data), "Name=Update Tiger Team addon") || !strings.Contains(string(data), `Exec="`+p.stable+`" update --pause`) {
			t.Fatalf("%s:\n%s", path, data)
		}
	}

	if strings.Contains(p.out.String(), testKey) || !strings.Contains(p.out.String(), "double-click") {
		t.Fatalf("the output names the shortcut and never the key:\n%s", p.out)
	}
}

func TestAnUpdateWithTheSavedKeyOpensNoBrowser(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)

	p.firstInstall(t)

	starts, polls := s.starts.Load(), s.polls.Load()
	s.zip = addonZip(t, "0.6.0")
	s.version = "0.6.0"

	outcome, err := p.installer.Update(context.Background())

	if err != nil || outcome.Installed || !outcome.Changed || outcome.Version != "0.6.0" {
		t.Fatalf("outcome %+v err %v\n%s", outcome, err, p.out)
	}

	if len(p.opened) != 0 || s.starts.Load() != starts || s.polls.Load() != polls {
		t.Fatalf("no browser, no install request: opened %v starts %d polls %d", p.opened, s.starts.Load(), s.polls.Load())
	}

	if s.auth["latest"] != "Bearer "+testKey || s.auth["download"] != "Bearer "+testKey {
		t.Fatalf("the key reads the manifest and the ZIP: %v", s.auth)
	}

	if p.installedVersion() != "0.6.0" {
		t.Fatalf("installed %q", p.installedVersion())
	}

	if data, _ := os.ReadFile(filepath.Join(wow.AddonDir(p.client), "Data.lua")); !strings.Contains(string(data), "schema = 2") {
		t.Fatalf("Data.lua stays: %q", data)
	}
}

func TestARunWithNoWordSkipsTheZipAndKeepsBothFilesAtTheSameVersion(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)
	p.firstInstall(t)

	folder := wow.AddonDir(p.client)
	officerFile := filepath.Join(folder, "Data.lua")
	memberFile := filepath.Join(folder, "CraftsData.lua")
	before, err := os.Stat(officerFile)
	if err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, memberFile, "member data")
	craftsBefore, err := os.Stat(memberFile)
	if err != nil {
		t.Fatal(err)
	}
	starts := s.starts.Load()
	outcome, err := p.installer.Run(context.Background())
	if err != nil || outcome.Installed || outcome.Changed || outcome.Version != "0.5.0" {
		t.Fatalf("outcome %+v err %v", outcome, err)
	}
	if s.starts.Load() != starts || len(p.opened) != 0 || s.downloads.Load() != 1 {
		t.Fatal("an unchanged install opened the browser or downloaded a ZIP")
	}
	for path, old := range map[string]os.FileInfo{officerFile: before, memberFile: craftsBefore} {
		current, err := os.Stat(path)
		if err != nil || !os.SameFile(current, old) {
			t.Fatalf("%s was replaced with the same addon version", path)
		}
	}
}

func TestARefusedKeyIsDeletedAndTheBrowserFlowRunsOnce(t *testing.T) {
	for _, status := range []int{401, 403} {
		s := newSite(t, "ready")
		p := newPC(t, s)

		p.firstInstall(t)

		s.refuseKey = status == 401

		if status == 403 {
			s.keyError = 403
		}

		starts := s.starts.Load()

		// The fake site gives the same key again at the second install, so it accepts the key from the start of that install.
		s.onStart = func() { s.refuseKey, s.keyError = false, 0 }

		outcome, err := p.installer.Update(context.Background())

		if err != nil || !outcome.Installed {
			t.Fatalf("%d: outcome %+v err %v\n%s", status, outcome, err, p.out)
		}

		if s.starts.Load() != starts+1 || len(p.opened) != 1 {
			t.Fatalf("%d: one browser flow: starts %d opened %v", status, s.starts.Load()-starts, p.opened)
		}

		if _, err := p.store.LoadInstaller(); err != nil {
			t.Fatalf("%d: the new key is saved: %v", status, err)
		}

		if !strings.Contains(p.out.String(), "does not accept the saved key") {
			t.Fatalf("%d: output:\n%s", status, p.out)
		}
	}
}

func TestARefusedKeyThatFailsAgainDoesNotLoop(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)

	p.firstInstall(t)

	s.refuseKey = true
	s.answers = []string{"expired"}
	s.polls.Store(0)

	if _, err := p.installer.Update(context.Background()); err == nil {
		t.Fatal("the browser flow ended without a grant")
	}

	if s.starts.Load() != 2 {
		t.Fatalf("one browser flow only: starts %d", s.starts.Load())
	}

	if _, err := p.store.LoadInstaller(); err == nil {
		t.Fatal("the refused key is gone")
	}
}

func TestAServerErrorKeepsTheKey(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)

	p.firstInstall(t)

	s.keyError = 503
	p.installer.NewClient = func(token string) (*api.Client, error) { return fastClient(s, token) }

	if _, err := p.installer.Update(context.Background()); err == nil {
		t.Fatal("a server error is an error")
	}

	if saved, err := p.store.LoadInstaller(); err != nil || saved.UpdateKey != testKey {
		t.Fatalf("the key stays: %+v %v", saved, err)
	}
}

func TestANewerInstallerReplacesTheStableCopyBeforeTheAddonUpdate(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)

	p.firstInstall(t)

	s.installerVersion = "0.3.0"
	s.installerBin = []byte("installer v0.3.0")

	if _, err := p.installer.Update(context.Background()); err != nil {
		t.Fatalf("%v\n%s", err, p.out)
	}

	if data, _ := os.ReadFile(p.stable); string(data) != "installer v0.3.0" {
		t.Fatalf("the stable copy has %q", data)
	}

	if data, _ := os.ReadFile(p.exe); string(data) != "installer v0.2.0" {
		t.Fatalf("the program that runs is not touched: %q", data)
	}

	// The same version again changes nothing.
	s.installerBin = []byte("other bytes")
	p.installer.Version = "0.3.0"

	if _, err := p.installer.Update(context.Background()); err != nil {
		t.Fatal(err)
	}

	if data, _ := os.ReadFile(p.stable); string(data) != "installer v0.3.0" {
		t.Fatalf("an installer that is not newer is not downloaded: %q", data)
	}
}

func TestAFailedInstallerDownloadDoesNotStopTheAddonUpdate(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)

	p.firstInstall(t)

	s.installerVersion = "0.9.0"
	s.installerMissing = true
	s.zip = addonZip(t, "0.6.0")
	s.version = "0.6.0"

	outcome, err := p.installer.Update(context.Background())

	if err != nil || outcome.Version != "0.6.0" || !strings.Contains(p.out.String(), "I could not download the new installer") {
		t.Fatalf("outcome %+v err %v\n%s", outcome, err, p.out)
	}
}

func TestAFailedShortcutDoesNotFailTheInstallAndSaysWhatToDo(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)

	// A file where the applications folder must go.
	blocker := filepath.Join(p.home, ".local", "share", "applications")

	_ = os.MkdirAll(filepath.Dir(blocker), 0o755)
	_ = os.WriteFile(blocker, []byte("x"), 0o644)

	outcome, err := p.installer.Run(context.Background())

	if err != nil || !outcome.Installed || p.installedVersion() != "0.5.0" {
		t.Fatalf("outcome %+v err %v", outcome, err)
	}

	if !strings.Contains(p.out.String(), "I could not add the shortcut") || !strings.Contains(p.out.String(), "open this installer again") {
		t.Fatalf("the output says what to do:\n%s", p.out)
	}

	if _, err := p.store.LoadInstaller(); err != nil {
		t.Fatal("the key is saved, so opening it again updates")
	}
}

func TestForgetDeletesTheKeyOnTheServerAndEverythingOnThePC(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)

	p.firstInstall(t)

	if err := p.installer.Forget(context.Background()); err != nil {
		t.Fatalf("%v\n%s", err, p.out)
	}

	if s.forgets.Load() != 1 || s.auth["forget"] != "Bearer "+testKey {
		t.Fatalf("forget calls %d auth %q", s.forgets.Load(), s.auth["forget"])
	}

	for _, path := range []string{filepath.Join(p.store.Dir, "installer.json"), p.stable, p.menuEntry(), p.desktopEntry(), filepath.Dir(p.stable)} {
		if exists(path) {
			t.Fatalf("%s is still there", path)
		}
	}

	if p.installedVersion() != "0.5.0" {
		t.Fatal("the addon stays")
	}
}

func TestForgetChangesNothingWhenTheServerCannotDeleteTheKeyAndARetryWorks(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)

	p.firstInstall(t)

	s.forgetStatus = 500
	p.installer.NewClient = func(token string) (*api.Client, error) { return fastClient(s, token) }

	if err := p.installer.Forget(context.Background()); err == nil || !strings.Contains(err.Error(), "Nothing was changed") {
		t.Fatalf("err %v", err)
	}

	if saved, err := p.store.LoadInstaller(); err != nil || saved.UpdateKey != testKey || !exists(p.stable) || !exists(p.menuEntry()) {
		t.Fatal("the key, the copy and the shortcut stay for a later forget")
	}

	s.forgetStatus = 0

	if err := p.installer.Forget(context.Background()); err != nil {
		t.Fatal(err)
	}

	if _, err := p.store.LoadInstaller(); err == nil || exists(p.stable) || exists(p.menuEntry()) {
		t.Fatal("the retry cleans the PC")
	}
}

func TestAnOlderDownloadedInstallerLeavesTheNewerInstallerInTheStableCopy(t *testing.T) {
	s := newSite(t, "ready")
	s.installerVersion = "0.3.0"
	s.installerBin = []byte("installer v0.3.0")
	p := newPC(t, s)

	if _, err := p.installer.Run(context.Background()); err != nil {
		t.Fatalf("%v\n%s", err, p.out)
	}

	if data, _ := os.ReadFile(p.stable); string(data) != "installer v0.3.0" {
		t.Fatalf("the first install keeps the newer installer, not the older running one: %q", data)
	}
}

func TestForgetOnAPCThatWasNeverSetUpIsQuiet(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)

	if err := p.installer.Forget(context.Background()); err != nil || s.forgets.Load() != 0 {
		t.Fatalf("err %v forgets %d", err, s.forgets.Load())
	}
}

func TestMemberLifecycleKeepsKeyUntilTheServerRevokesIt(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)
	i := p.installer
	i.Control = testControl(t)
	i.NewClient = func(token string) (*api.Client, error) { return fastClient(s, token) }
	p.firstInstall(t)
	state := i.stateFor(testKey)
	state.LastError = "test-status"
	if err := i.Store.SaveInstallerState(state); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	i.Start = func(path string) error {
		if path != p.stable {
			return fmt.Errorf("wrong background installer location: %s", path)
		}
		control, ok := i.controller().Acquire(0)
		if !ok {
			return errors.New("could not start member control")
		}
		go func() {
			defer control.Release()
			select {
			case <-control.Quit:
			case <-ctx.Done():
			}
		}()
		return nil
	}
	ensure := func() {
		t.Helper()
		if registration, start := i.EnsureWatcher(ctx, false); registration != nil || start != nil {
			t.Fatalf("register %v, start %v", registration, start)
		}
	}
	ensure()
	i.Status()
	if got := p.out.String(); !strings.Contains(got, "Watcher running: true\nStart at login: true") ||
		!strings.Contains(got, "Last error: test-status") || strings.Contains(got, testKey) {
		t.Fatalf("unexpected status: %q", got)
	}
	if err := i.Stop(ctx); err != nil {
		t.Fatal(err)
	}
	if i.controller().Running() || autostart.Registered(i.autostartTarget()) || i.savedKey() == "" || !exists(p.menuEntry()) {
		t.Fatal("stop did not clean up only the watcher")
	}
	ensure()
	s.forgetStatus = 503
	if err := i.Forget(ctx); err == nil || !i.controller().Running() || i.savedKey() == "" ||
		!autostart.Registered(i.autostartTarget()) || !exists(p.stable) {
		t.Fatal("failed revoke changed the installation")
	}
	s.forgetStatus = 401
	if err := i.Forget(ctx); err != nil {
		t.Fatal(err)
	}
	if i.controller().Running() || autostart.Registered(i.autostartTarget()) || i.savedKey() != "" ||
		exists(filepath.Join(i.Store.Dir, "installer-state.json")) || exists(p.menuEntry()) || exists(p.stable) ||
		p.installedVersion() != "0.5.0" {
		t.Fatal("forget did not clean up the member settings and stable files")
	}
}

func TestInstallClearsSyncStateOnKeyReplacement(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)
	saveKey(t, p.store, otherKey, p.client)
	state := p.installer.stateFor(otherKey)
	state.Suspended = true
	if err := p.store.SaveInstallerState(state); err != nil {
		t.Fatal(err)
	}
	if _, err := p.installer.Install(context.Background()); err != nil {
		t.Fatal(err)
	}
	if saved, err := p.store.LoadInstaller(); err != nil || saved.UpdateKey != testKey ||
		exists(filepath.Join(p.store.Dir, "installer-state.json")) {
		t.Fatal("relink carried state from the previous key")
	}
}

func (p *pc) oldEntries(t *testing.T) (string, string) {
	t.Helper()
	desktopShortcut := filepath.Join(p.home, "Desktop", "tiger-quartermaster-update.desktop")
	autostartFile := filepath.Join(p.home, ".config", "autostart", "tiger-quartermaster-installer.desktop")
	oldMenu := "[Desktop Entry]\nName=Update Tiger Quartermaster\nComment=Update the Tiger Quartermaster addon\n"
	if err := os.WriteFile(p.menuEntry(), []byte(oldMenu), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(desktopShortcut); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(autostartFile), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(autostartFile, []byte("[Desktop Entry]\nName=Tiger Team Quartermaster installer\nExec=x\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	return desktopShortcut, autostartFile
}

func (p *pc) checkRenamedEntries(t *testing.T, desktopShortcut, autostartFile string) {
	t.Helper()
	if menu, _ := os.ReadFile(p.menuEntry()); string(menu) != "[Desktop Entry]\nName=Update Tiger Team addon\nComment=Update the Tiger Team addon\n" {
		t.Fatalf("menu entry:\n%s", menu)
	}
	if _, err := os.Stat(desktopShortcut); !os.IsNotExist(err) {
		t.Fatalf("a shortcut that the user deleted came back: %v", err)
	}
	if entry, _ := os.ReadFile(autostartFile); string(entry) != "[Desktop Entry]\nName=Tiger Team installer\nExec=x\n" {
		t.Fatalf("start at login entry:\n%s", entry)
	}
}

func TestAnUpdateRenamesOldEntriesButNeverRecreatesWhatTheUserRemoved(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)
	p.firstInstall(t)

	desktopShortcut, autostartFile := p.oldEntries(t)

	for range 2 {
		if _, err := p.installer.Update(context.Background()); err != nil {
			t.Fatalf("%v\n%s", err, p.out)
		}
	}

	p.checkRenamedEntries(t, desktopShortcut, autostartFile)

	if err := os.Remove(autostartFile); err != nil {
		t.Fatal(err)
	}
	if _, err := p.installer.Update(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(autostartFile); !os.IsNotExist(err) {
		t.Fatalf("an update made a start at login entry: %v", err)
	}
}

func TestTheWatcherRenamesOldEntriesButNeverRecreatesWhatTheUserRemoved(t *testing.T) {
	s := newSite(t, "ready")
	p := newPC(t, s)
	p.firstInstall(t)
	p.installer.Control = testControl(t)

	desktopShortcut, autostartFile := p.oldEntries(t)

	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	if err := p.installer.Watch(ctx); err != nil {
		t.Fatalf("%v\n%s", err, p.out)
	}

	p.checkRenamedEntries(t, desktopShortcut, autostartFile)
}
