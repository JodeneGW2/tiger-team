package app

import (
	"errors"
	"testing"
)

func TestOnlyAnOpenedMacAppUsesAWindow(t *testing.T) {
	inside := "/private/var/folders/x/d/Tiger Team installer.app/Contents/MacOS/qm-installer"

	if !InMacApp("darwin", inside) {
		t.Error("an opened app must use a window")
	}

	if InMacApp("darwin", "/Users/m/Library/Application Support/TigerQuartermaster/qm-installer") || InMacApp("linux", inside) {
		t.Error("the installed copy and other systems must print")
	}
}

func TestTheMacWindowShowsTheErrorOrTheLastLine(t *testing.T) {
	if got := MacResult("WoW folder: /x\nInstalled v0.15.0.\n", nil); got != "Installed v0.15.0." {
		t.Errorf("last line: %q", got)
	}

	if got := MacResult("WoW folder: /x\nI could not add the shortcut (denied).\nInstalled v0.15.0.\n", nil); got != "I could not add the shortcut (denied).\n\nInstalled v0.15.0." {
		t.Errorf("a warning stays: %q", got)
	}

	if got := MacResult("WoW folder: /x\n", errors.New("no network")); got != "Something went wrong: no network" {
		t.Errorf("error: %q", got)
	}
}
