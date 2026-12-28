package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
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
	"tigerteam.gg/qm-uploader/internal/orders"
	"tigerteam.gg/qm-uploader/internal/shortcut"
	"tigerteam.gg/qm-uploader/internal/update"
)

func TestInstallFolderFlag(t *testing.T) {
	if got, err := wowFolder([]string{"install", "--wow=/games/wow2"}); err != nil || got != "/games/wow2" {
		t.Errorf("selected %q", got)
	}
	for _, args := range [][]string{
		{"install", "--wo=/games/wow2"}, {"install", "--unknown"}, {"-x"},
		{"install", "--wow"}, {"--wow="}, {"--wow", "-x"}, {"--wow=-x"}, {"--wow", "--help"},
		{"--wow=/games/wow2", "--unknown"}, {"--wow", "/games/wow2", "--wow"},
	} {
		if _, err := wowFolder(args); err == nil {
			t.Errorf("accepted %q", args)
		}
	}
	for _, args := range [][]string{
		{"run", "--background"}, {"update", "--window"}, {"update", "--pause"},
		{"--wow", "/games/wow2", "update"}, {"--help"}, {"-h"}, {"--version"}, {"-v"},
	} {
		if _, err := wowFolder(args); err != nil {
			t.Errorf("refused %q: %v", args, err)
		}
	}
	if code := realMain([]string{"--version", "--unknown"}); code != 2 {
		t.Errorf("invalid flag with --version returned %d", code)
	}
}

func TestAskForFolderTakesADroppedFolder(t *testing.T) {
	for line, want := range map[string]string{
		"\"C:\\Program Files (x86)\\World of Warcraft\"\r\n": `C:\Program Files (x86)\World of Warcraft`,
		"/home/f/Games/World of Warcraft\n":                  "/home/f/Games/World of Warcraft",
	} {
		if got, err := askForFolder(strings.NewReader(line), io.Discard); err != nil || got != want {
			t.Errorf("%q: %q %v", line, got, err)
		}
	}

	if _, err := askForFolder(strings.NewReader("\n"), io.Discard); err == nil {
		t.Error("an empty line is no folder")
	}
}

func TestFinalLine(t *testing.T) {
	for want, o := range map[string]installer.Outcome{
		"Installed v0.6.1.":            {Version: "0.6.1", Installed: true, Changed: true},
		"Updated to v0.6.1.":           {Version: "0.6.1", Changed: true},
		"Already up to date (v0.6.1).": {Version: "0.6.1"},
	} {
		if got := finalLine(o); got != want {
			t.Errorf("%+v: %q, want %q", o, got, want)
		}
	}
}

func TestCommandIsTheFirstWordThatIsNotAFlag(t *testing.T) {
	for _, c := range []struct {
		args []string
		want string
	}{
		{nil, ""}, {[]string{"update", "--pause"}, "update"}, {[]string{"--wow", "x", "update"}, "update"}, {[]string{"--wow", "/my wow folder"}, ""}, {[]string{"--pause"}, ""},
	} {
		if got := command(c.args); got != c.want {
			t.Errorf("%v: %q, want %q", c.args, got, c.want)
		}
	}
}

// cliRig is a PC with a key, a bound work order account, a snapshot and an
// inbox cache. The server refuses every key with 401. The CLI entry point runs
// on it, so the lock that the command takes is the one that a watcher takes.
type cliRig struct {
	i      *installer.Installer
	client string
	store  *config.Store
	epoch  int64
}

func newCLIRig(t *testing.T) *cliRig {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
	}))
	t.Cleanup(server.Close)
	root, home := t.TempDir(), t.TempDir()
	client := filepath.Join(root, "_classic_beta_")
	for path, data := range map[string]string{
		filepath.Join(client, "Interface", "AddOns", "TigerQuartermaster", "TigerQuartermaster.toc"): "## Interface: 16001\n",
		filepath.Join(client, "WTF", "Account", "owner", "SavedVariables", "TigerQuartermaster.lua"): "TigerQuartermasterDB={}\n",
	} {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	store := &config.Store{Dir: filepath.Join(home, "config")}
	const key = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
	if err := store.SaveInstaller(config.InstallerConfig{UpdateKey: key, WoWPath: root}); err != nil {
		t.Fatal(err)
	}
	id := fmt.Sprintf("%x", sha256.Sum256([]byte(key)))
	state := config.NewOrdersState(id)
	state.EpochFloor = 700
	state.Binding = &config.Binding{InstallID: "valid-install-owner", AccountID: "owner", KeyID: id, BindingID: strings.Repeat("ab", 16), Epoch: 700, Auto: true}
	state.Snapshot = &orders.Snapshot{Version: orders.Version, RefreshedAt: time.Now(), Available: []orders.Order{}, Mine: []orders.Order{}, Requested: []orders.Order{}}
	if err := store.SaveOrdersState(state); err != nil {
		t.Fatal(err)
	}
	if _, err := update.WriteInbox(client, "owner", []byte("TigerTeamInboxDB = {\n  [\"payload\"] = \"QMWO1~S~valid-install-owner~private\\nEND\\n\",\n}\n"), update.Withdrawal{}); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	_ = listener.Close()
	return &cliRig{client: client, store: store, epoch: 700, i: &installer.Installer{
		Store: store, WoWPath: root, Out: &bytes.Buffer{}, Control: app.Control(address),
		NewClient: func(token string) (*api.Client, error) { return api.New(server.URL, token, "test") },
		Shortcut:  shortcut.Target{GOOS: "linux", Home: home, Getenv: func(string) string { return "" }},
	}}
}

// requireCleaned checks the key, the private state and the inbox. Forget keeps
// the epoch floor only, so only a state that is gone or has no orders passes; an
// update keeps the withdrawal, which holds the epoch floor.
func (r *cliRig) requireCleaned(t *testing.T, why string, stateGone bool) {
	t.Helper()
	if _, err := r.store.LoadInstaller(); !errors.Is(err, config.ErrNoKey) {
		t.Fatalf("%s: the key stayed: %v", why, err)
	}
	state, err := r.store.LoadOrdersState()
	if err != nil || state.Binding != nil || state.Snapshot != nil || (!stateGone && state.Withdrawn < r.epoch) {
		t.Fatalf("%s: the private orders stayed: %+v %v", why, state, err)
	}
	cache, err := os.ReadFile(filepath.Join(r.client, "WTF", "Account", "owner", "SavedVariables", update.InboxName+".lua"))
	if err != nil || strings.Contains(string(cache), "private") || !strings.Contains(string(cache), "withdrawn_epoch") {
		t.Fatalf("%s: the inbox is not a withdrawal: %q %v", why, cache, err)
	}
}

func TestForgetCommandOwnsTheLockOnceAndCleansEverythingAfterA401(t *testing.T) {
	r := newCLIRig(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := execute(ctx, r.i, "forget", nil); err != nil {
		t.Fatalf("forget: %v", err)
	}
	r.requireCleaned(t, "after forget", true)
	if _, err := os.Stat(filepath.Join(r.store.Dir, "installer-state.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("forget left the craft state: %v", err)
	}
	// Only the epoch floor stays: numbers and install ids, no key id or order.
	state, err := r.store.LoadOrdersState()
	if err != nil || state.KeyID != "" || state.Binding != nil || len(state.Receipts)+len(state.Sources) != 0 ||
		state.EpochFloor < r.epoch || state.Withdrawn < r.epoch {
		t.Fatalf("forget left more than the epoch floor: %+v %v", state, err)
	}
}

func TestForgetCommandWithAWatcherThatStaysStillWithdrawsAndRefusesTheExport(t *testing.T) {
	r := newCLIRig(t)
	// A watcher holds the control port and ignores the request to quit.
	lock, ok := r.i.Control.Acquire(time.Second)
	if !ok {
		t.Fatal("the control port is not free")
	}
	defer lock.Release()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := execute(ctx, r.i, "forget", nil); err == nil || !strings.Contains(err.Error(), "did not stop") {
		t.Fatalf("forget did not report the watcher that stayed: %v", err)
	}
	r.requireCleaned(t, "after a stop that failed", true)

	// The command line refuses the export: no document goes to the output.
	var out bytes.Buffer
	r.i.Out = &out
	if err := execute(context.Background(), r.i, "orders", []string{"orders", "export-string"}); err == nil || out.Len() != 0 {
		t.Fatalf("the export after forget: %v %q", err, out.String())
	}

	// The helper of the inbox add-on names the install and the epoch, and no order.
	helper, err := os.ReadFile(filepath.Join(r.client, "Interface", "AddOns", update.InboxName, update.InboxName+".lua"))
	want := fmt.Sprintf("%s = {\n  [\"valid-install-owner\"] = %d,\n}\n", update.InboxWithdrawnGlobal, r.epoch)
	if err != nil || !strings.HasSuffix(string(helper), want) || strings.Contains(string(helper), "private") {
		t.Fatalf("the helper: %q %v", helper, err)
	}
}

func TestUpdateCommandOwnsTheLockOnceAndWithdrawsAfterA401(t *testing.T) {
	r := newCLIRig(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	err := execute(ctx, r.i, "update", nil)
	// The server refuses the new install too, so the command fails there. It
	// must not fail by waiting for its own lock.
	if err == nil || errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
		t.Fatalf("update: %v", err)
	}
	r.requireCleaned(t, "after update", false)
}

func TestACommandWaitsForTheLockOfTheWatcher(t *testing.T) {
	r := newCLIRig(t)
	release, err := r.i.Lock(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- execute(context.Background(), r.i, "forget", nil) }()
	select {
	case err := <-done:
		t.Fatalf("forget did not wait for the lock that another step holds: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	if _, err := r.store.LoadInstaller(); err != nil {
		t.Fatalf("forget changed the key while the lock was held: %v", err)
	}
	release()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("forget never finished after the lock was released")
	}
	r.requireCleaned(t, "after the wait", true)
}

func TestAFailedWatcherCheckPrintsNoCompletionLine(t *testing.T) {
	for _, c := range []struct {
		name    string
		outcome installer.Outcome
		err     error
	}{
		{"install", installer.Outcome{Version: "0.6.1", Installed: true, KeySaved: true}, nil},
		{"", installer.Outcome{Version: "0.6.1", KeySaved: true}, nil},
		{"install", installer.Outcome{KeySaved: true}, errors.New("the addon folder cannot be written")},
	} {
		var out bytes.Buffer
		i := &installer.Installer{Out: &out, Store: &config.Store{Dir: t.TempDir()}}

		if err := finish(context.Background(), i, c.name, c.outcome, c.err); !errors.Is(err, config.ErrNoKey) {
			t.Fatalf("%+v: the watcher failure must come back: %v", c.outcome, err)
		}

		for _, line := range []string{"Installed v", "Updated to v", "Already up to date", "watcher is set up", "tries again"} {
			if strings.Contains(out.String(), line) {
				t.Fatalf("%+v: %q printed although the watcher check failed:\n%s", c.outcome, line, out.String())
			}
		}
	}
}

func TestTheAddonFailureIsPrintedOnlyAfterTheWatcherCheckPassed(t *testing.T) {
	r := newCLIRig(t)
	exe := filepath.Join(t.TempDir(), "qm-installer")

	if err := os.WriteFile(exe, []byte("program"), 0o755); err != nil {
		t.Fatal(err)
	}

	r.i.Exe = exe
	r.i.Start = func(string) error {
		lock, ok := r.i.Control.Acquire(time.Second)
		if !ok {
			return errors.New("the control port is not free")
		}

		t.Cleanup(lock.Release)

		return nil
	}

	var out bytes.Buffer
	r.i.Out = &out
	cause := errors.New("the addon folder cannot be written")

	if err := finish(context.Background(), r.i, "install", installer.Outcome{KeySaved: true}, cause); !errors.Is(err, cause) {
		t.Fatalf("the addon failure must come back: %v", err)
	}

	if want := "The addon install did not work: the addon folder cannot be written. The watcher is set up and tries again soon.\n"; out.String() != want {
		t.Fatalf("output %q want %q", out.String(), want)
	}
}
