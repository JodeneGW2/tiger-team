package autostart

import (
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

var gui = fmt.Sprintf("gui/%d", os.Getuid())

func macTarget(home string, calls *[][]string, fail map[string]bool) Target {
	t := target("darwin", home)
	t.Launchctl = func(args ...string) error {
		*calls = append(*calls, args)

		if fail[args[0]] {
			return os.ErrNotExist
		}

		return nil
	}

	return t
}

func TestMacPlistRestartsOnlyAfterACrash(t *testing.T) {
	plist := (Target{}).plist("/x/qm-uploader")

	for _, want := range []string{
		"<key>RunAtLoad</key><true/>",
		"<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
		"<key>AbandonProcessGroup</key><true/>",
	} {
		if !strings.Contains(plist, want) {
			t.Fatalf("missing %s in\n%s", want, plist)
		}
	}
}

func TestMacLoadBootsOutThenBootstraps(t *testing.T) {
	var calls [][]string
	home := t.TempDir()
	tg := macTarget(home, &calls, map[string]bool{"bootout": true})

	if err := Load(tg); err != nil {
		t.Fatal(err)
	}

	plist := filepath.Join(home, "Library", "LaunchAgents", plistID+".plist")
	want := [][]string{{"bootout", gui + "/" + plistID}, {"bootstrap", gui, plist}}

	if !reflect.DeepEqual(calls, want) {
		t.Fatalf("calls %v want %v", calls, want)
	}

	tg.Member = true
	calls = nil

	if err := Load(tg); err != nil || calls[0][1] != gui+"/gg.tigerteam.qm-installer" {
		t.Fatalf("member agent: %v %v", calls, err)
	}
}

func TestMacLoadReportsABootstrapFailure(t *testing.T) {
	var calls [][]string

	was := pause
	pause = func(time.Duration) {}

	t.Cleanup(func() { pause = was })

	if err := Load(macTarget(t.TempDir(), &calls, map[string]bool{"bootstrap": true})); err == nil {
		t.Fatal("a failed bootstrap is an error")
	}
}

func TestMacStatusHasThreeSeparateFacts(t *testing.T) {
	var calls [][]string
	home := t.TempDir()
	tg := macTarget(home, &calls, map[string]bool{"print": true})

	if got := MacStatus(tg, true); !strings.Contains(got, "file saved: no\nLaunchd agent loaded: no\nProgram answers: yes\n") {
		t.Fatalf("status %q", got)
	}

	if err := Install(tg, "/x/qm"); err != nil {
		t.Fatal(err)
	}

	calls = nil
	tg.Launchctl = func(args ...string) error { calls = append(calls, args); return nil }

	if got := MacStatus(tg, false); !strings.Contains(got, "file saved: yes\nLaunchd agent loaded: yes\nProgram answers: no\n") || !reflect.DeepEqual(calls, [][]string{{"print", gui + "/" + plistID}}) {
		t.Fatalf("status %q calls %v", got, calls)
	}
}

func TestMacUninstallBootsOutTheAgent(t *testing.T) {
	var calls [][]string
	tg := macTarget(t.TempDir(), &calls, nil)

	if err := Install(tg, "/x/qm"); err != nil {
		t.Fatal(err)
	}

	if err := Uninstall(tg); err != nil || len(calls) != 1 || calls[0][0] != "bootout" || Registered(tg) {
		t.Fatalf("calls %v err %v", calls, err)
	}
}

func TestMacLoadWaitsUntilTheAgentIsGoneBeforeItBootstraps(t *testing.T) {
	var calls [][]string
	loadedPolls := 3
	tg := target("darwin", t.TempDir())
	tg.Launchctl = func(args ...string) error {
		calls = append(calls, args)

		if args[0] == "print" {
			if loadedPolls == 0 {
				return os.ErrNotExist
			}

			loadedPolls--
		}

		return nil
	}

	var pauses []time.Duration

	was := pause
	pause = func(d time.Duration) { pauses = append(pauses, d) }

	t.Cleanup(func() { pause = was })

	if err := Load(tg); err != nil {
		t.Fatal(err)
	}

	var verbs []string

	for _, call := range calls {
		verbs = append(verbs, call[0])
	}

	if got := strings.Join(verbs, " "); got != "bootout print print print print bootstrap" || len(pauses) != 3 {
		t.Fatalf("calls %s, pauses %v", got, pauses)
	}
}

func TestMacLoadStopsWaitingAfterAboutFiveSeconds(t *testing.T) {
	var calls [][]string
	tg := target("darwin", t.TempDir())
	tg.Launchctl = func(args ...string) error { calls = append(calls, args); return nil }

	var waited time.Duration

	was := pause
	pause = func(d time.Duration) { waited += d }

	t.Cleanup(func() { pause = was })

	if err := Load(tg); err != nil {
		t.Fatal(err)
	}

	if waited != 5*time.Second || calls[len(calls)-1][0] != "bootstrap" {
		t.Fatalf("waited %v, last call %v", waited, calls[len(calls)-1])
	}
}

func TestMacRestartKickstartsALoadedAgentAndLoadsAnUnknownOne(t *testing.T) {
	var calls [][]string
	tg := macTarget(t.TempDir(), &calls, nil)

	if err := Restart(tg); err != nil {
		t.Fatal(err)
	}

	want := [][]string{{"print", gui + "/" + plistID}, {"kickstart", "-k", gui + "/" + plistID}}

	if !reflect.DeepEqual(calls, want) {
		t.Fatalf("loaded agent: calls %v want %v", calls, want)
	}

	calls = nil
	tg = macTarget(t.TempDir(), &calls, map[string]bool{"print": true, "bootout": true})

	if err := Restart(tg); err != nil {
		t.Fatal(err)
	}

	if len(calls) < 2 || calls[0][0] != "print" || calls[len(calls)-1][0] != "bootstrap" {
		t.Fatalf("unknown agent: calls %v", calls)
	}
}
