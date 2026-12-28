package autostart

import (
	"bytes"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"tigerteam.gg/qm-uploader/internal/winlnk"
	"tigerteam.gg/qm-uploader/internal/winpaths"
)

func target(goos, home string) Target {
	return Target{GOOS: goos, Home: home, Getenv: func(string) string { return "" }}
}

func TestLinuxDesktopEntry(t *testing.T) {
	home := t.TempDir()

	tg := target("linux", home)

	if err := Install(tg, "/home/m/.config/TigerQuartermaster/qm-uploader"); err != nil {
		t.Fatal(err)
	}

	data, err := os.ReadFile(filepath.Join(home, ".config", "autostart", deskName))
	if err != nil || !strings.Contains(string(data), `Exec="/home/m/.config/TigerQuartermaster/qm-uploader" run --background`) {
		t.Fatalf("%s %v", data, err)
	}

	if err := Uninstall(tg); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(filepath.Join(home, ".config", "autostart", deskName)); err == nil {
		t.Fatal("entry not removed")
	}

	if err := Uninstall(tg); err != nil {
		t.Fatalf("a second uninstall must not fail: %v", err)
	}

	if err := Install(tg, "/bad\"path/qm"); err == nil {
		t.Fatal("a path that breaks the entry must be refused")
	}
}

func TestMacPlist(t *testing.T) {
	home := t.TempDir()

	if err := Install(target("darwin", home), "/Users/m/Library/Application Support/TigerQuartermaster/qm-uploader"); err != nil {
		t.Fatal(err)
	}

	data, err := os.ReadFile(filepath.Join(home, "Library", "LaunchAgents", plistID+".plist"))
	if err != nil || !strings.Contains(string(data), "<string>run</string><string>--background</string>") {
		t.Fatalf("%s %v", data, err)
	}
}

type oldEntries struct {
	values    map[string]bool
	deleteErr error
}

func (entries *oldEntries) exists(name string) bool { return entries.values[name] }

func (entries *oldEntries) remove(name string) error {
	if entries.deleteErr != nil {
		return entries.deleteErr
	}
	delete(entries.values, name)
	return nil
}

func TestWindowsMovesOldEntriesToSeparateStartupShortcuts(t *testing.T) {
	startup := filepath.Join(t.TempDir(), "Startup")
	legacy := &oldEntries{values: map[string]bool{
		"TigerQuartermasterInstaller": true,
		"TigerQuartermasterUploader":  true,
	}}
	for _, entry := range []struct {
		member     bool
		legacyName string
		linkName   string
		oldLink    string
	}{
		{true, "TigerQuartermasterInstaller", "Tiger Team Installer", "Tiger Quartermaster Installer"},
		{false, "TigerQuartermasterUploader", "Tiger Team Uploader", "Tiger Quartermaster Uploader"},
	} {
		t.Run(entry.linkName, func(t *testing.T) {
			tg := Target{
				GOOS: "windows", Member: entry.member, legacy: legacy,
				knownFolder: func(folder winpaths.Folder) string {
					if folder != winpaths.Startup {
						t.Fatalf("resolved the wrong folder: %v", folder)
					}
					return startup
				},
			}
			exe := `C:\Users\Mérédith\AppData\TigerQuartermaster\qm.exe`
			if runtime.GOOS == "windows" {
				var err error
				exe, err = os.Executable()
				if err != nil {
					t.Fatal(err)
				}
			}
			path := filepath.Join(startup, entry.linkName+".lnk")
			oldPath := filepath.Join(startup, entry.oldLink+".lnk")
			if err := os.MkdirAll(startup, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(oldPath, []byte("old"), 0o644); err != nil {
				t.Fatal(err)
			}

			if !Registered(tg) {
				t.Fatal("old registration is missing")
			}
			legacy.deleteErr = os.ErrPermission
			if err := Install(tg, exe); !errors.Is(err, os.ErrPermission) {
				t.Fatalf("registry failure = %v", err)
			}
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Fatalf("shortcut left after failed migration: %v", err)
			}
			legacy.deleteErr = nil
			for range 2 {
				if err := Install(tg, exe); err != nil {
					t.Fatal(err)
				}
			}
			if !Registered(tg) || legacy.values[entry.legacyName] {
				t.Fatal("expected only the Startup registration")
			}
			if _, err := os.Stat(oldPath); !os.IsNotExist(err) {
				t.Fatalf("old Startup shortcut left after install: %v", err)
			}
			data, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if runtime.GOOS == "windows" {
				if len(data) < 76 || binary.LittleEndian.Uint32(data) != 76 ||
					binary.LittleEndian.Uint32(data[60:]) != uint32(winlnk.ShowMinNoActivate) {
					t.Fatal("invalid Startup shortcut")
				}
			} else {
				relative, _ := filepath.Rel(startup, exe)
				want, err := (winlnk.Spec{
					Target: exe, Description: entry.linkName,
					RelativePath: relative,
					Arguments:    "run --background", Show: winlnk.ShowMinNoActivate,
				}).MarshalBinary()
				if err != nil {
					t.Fatal(err)
				}
				if !bytes.Equal(data, want) {
					t.Fatal("wrong Startup shortcut")
				}
			}
			legacy.values[entry.legacyName] = true
			if err := os.WriteFile(oldPath, []byte("old"), 0o644); err != nil {
				t.Fatal(err)
			}
			for range 2 {
				if err := Uninstall(tg); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := os.Stat(oldPath); !os.IsNotExist(err) {
				t.Fatalf("old Startup shortcut left after uninstall: %v", err)
			}
			if Registered(tg) || legacy.values[entry.legacyName] {
				t.Fatal("registration remains after uninstall")
			}
		})
	}
}

func TestLinuxEntryNameShowsTigerTeam(t *testing.T) {
	for member, want := range map[bool]string{false: "Name=Tiger Team uploader\n", true: "Name=Tiger Team installer\n"} {
		tg := Target{Member: member}
		if text := tg.desktop("/x"); !strings.Contains(text, want) {
			t.Errorf("member=%v entry:\n%s", member, text)
		}
	}
}

func TestMemberAutostartHasItsOwnEntries(t *testing.T) {
	for _, platform := range []string{"windows", "darwin", "linux"} {
		t.Run(platform, func(t *testing.T) {
			home := t.TempDir()
			tg := target(platform, home)
			tg.knownFolder = func(winpaths.Folder) string { return filepath.Join(home, "Startup") }
			tg.legacy = &oldEntries{}
			member := tg
			member.Member = true
			officerExe, memberExe := "/apps/officer-app", "/apps/member-app"
			if platform == "windows" {
				officerExe, memberExe = `C:\Apps\officer-app.exe`, `C:\Apps\member-app.exe`
				if runtime.GOOS == "windows" {
					exe, err := os.Executable()
					if err != nil {
						t.Fatal(err)
					}
					officerExe, memberExe = exe, exe
				}
			}
			if err := Install(tg, officerExe); err != nil {
				t.Fatal(err)
			}
			if err := Install(member, memberExe); err != nil {
				t.Fatal(err)
			}
			if !Registered(member) || !Registered(tg) {
				t.Fatal("missing login startup")
			}
			if err := Uninstall(member); err != nil {
				t.Fatal(err)
			}
			if Registered(member) || !Registered(tg) {
				t.Fatal("member uninstall affected the officer registration")
			}
		})
	}
}

func writeText(t *testing.T, path, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestMigrateWindowsRenamesAnOldStartupShortcutOnce(t *testing.T) {
	for _, member := range []bool{false, true} {
		startup := filepath.Join(t.TempDir(), "Startup")
		tg := Target{GOOS: "windows", Member: member, legacy: &oldEntries{},
			knownFolder: func(winpaths.Folder) string { return startup }}
		oldPath, newPath := tg.oldStartupPath(), tg.startupPath()
		writeText(t, oldPath, "old")
		exe := `C:\Users\Fern\AppData\Local\TigerQuartermaster\qm.exe`
		if runtime.GOOS == "windows" {
			var err error
			if exe, err = os.Executable(); err != nil {
				t.Fatal(err)
			}
		}

		changed, err := Migrate(tg, exe)
		if err != nil || !changed {
			t.Fatalf("member=%v first run: %v %v", member, changed, err)
		}
		if _, err := os.Stat(oldPath); !os.IsNotExist(err) {
			t.Fatalf("old file left: %v", err)
		}
		if !registeredFile(newPath) || !strings.Contains(filepath.Base(newPath), "Tiger Team") {
			t.Fatalf("new file missing: %s", newPath)
		}
		before, _ := os.ReadFile(newPath)
		if changed, err := Migrate(tg, exe); err != nil || changed {
			t.Fatalf("second run changed %v: %v", changed, err)
		}
		if after, _ := os.ReadFile(newPath); !bytes.Equal(before, after) {
			t.Fatal("second run changed the file")
		}
	}
}

func TestMigrateWindowsCreatesNothingWhenNoEntryExists(t *testing.T) {
	startup := filepath.Join(t.TempDir(), "Startup")
	tg := Target{GOOS: "windows", legacy: &oldEntries{}, knownFolder: func(winpaths.Folder) string { return startup }}
	exe := `C:\x\qm.exe`

	if changed, err := Migrate(tg, exe); err != nil || changed {
		t.Fatalf("empty Startup folder: %v %v", changed, err)
	}
	if _, err := os.Stat(startup); !os.IsNotExist(err) {
		t.Fatalf("migration made the Startup folder: %v", err)
	}

	writeText(t, tg.oldStartupPath(), "old")
	if err := Uninstall(tg); err != nil {
		t.Fatal(err)
	}
	if changed, err := Migrate(tg, exe); err != nil || changed {
		t.Fatalf("after uninstall: %v %v", changed, err)
	}
	if registeredFile(tg.startupPath()) || Registered(tg) {
		t.Fatal("migration made an entry after uninstall")
	}
}

func TestMigrateWindowsKeepsTheOldFileWhenTheNewFileFails(t *testing.T) {
	startup := filepath.Join(t.TempDir(), "Startup")
	tg := Target{GOOS: "windows", legacy: &oldEntries{}, knownFolder: func(winpaths.Folder) string { return startup }}
	writeText(t, tg.oldStartupPath(), "old")
	if err := os.MkdirAll(tg.startupPath(), 0o755); err != nil {
		t.Fatal(err)
	}

	if changed, err := Migrate(tg, `C:\x\qm.exe`); err == nil || changed {
		t.Fatalf("a failed write must fail: %v %v", changed, err)
	}
	if !registeredFile(tg.oldStartupPath()) {
		t.Fatal("old file removed before the new file existed")
	}
}

func TestMigrateLinuxRenamesTheNameLineOnce(t *testing.T) {
	for _, member := range []bool{false, true} {
		home := t.TempDir()
		tg := target("linux", home)
		tg.Member = member
		path := tg.desktopPath()
		word := map[bool]string{false: "uploader", true: "installer"}[member]
		old := "[Desktop Entry]\nType=Application\nName=Tiger Team Quartermaster " + word +
			"\nComment=keep this\nExec=\"/old/path\" run --background\nTerminal=false\n"
		writeText(t, path, old)

		changed, err := Migrate(tg, "/new/path")
		if err != nil || !changed {
			t.Fatalf("first run: %v %v", changed, err)
		}
		text := read(t, path)
		if !strings.Contains(text, "Name=Tiger Team "+word+"\n") || strings.Contains(text, "Quartermaster") ||
			!strings.Contains(text, "Comment=keep this\n") || !strings.Contains(text, `Exec="/old/path"`) {
			t.Fatalf("entry after migration:\n%s", text)
		}
		if changed, err := Migrate(tg, "/new/path"); err != nil || changed {
			t.Fatalf("second run: %v %v", changed, err)
		}
		if read(t, path) != text {
			t.Fatal("second run changed the file")
		}
	}
}

func TestMigrateLinuxAndMacCreateNothing(t *testing.T) {
	for _, goos := range []string{"linux", "darwin"} {
		home := t.TempDir()
		tg := target(goos, home)
		if changed, err := Migrate(tg, "/x"); err != nil || changed {
			t.Fatalf("%s: %v %v", goos, changed, err)
		}
		entries, _ := os.ReadDir(home)
		if len(entries) != 0 {
			t.Fatalf("%s: migration made files in %s", goos, home)
		}
	}

	home := t.TempDir()
	tg := target("linux", home)
	if err := Install(tg, "/x"); err != nil {
		t.Fatal(err)
	}
	if err := Uninstall(tg); err != nil {
		t.Fatal(err)
	}
	if changed, err := Migrate(tg, "/x"); err != nil || changed || Registered(tg) {
		t.Fatalf("after uninstall: %v %v", changed, err)
	}
}

func TestMigrateMacLeavesThePlistAlone(t *testing.T) {
	tg := target("darwin", t.TempDir())
	writeText(t, tg.plistPath(), "plist")
	if changed, err := Migrate(tg, "/x"); err != nil || changed || read(t, tg.plistPath()) != "plist" {
		t.Fatalf("%v %v", changed, err)
	}
}

func read(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}
