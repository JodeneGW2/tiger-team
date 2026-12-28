package shortcut

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"tigerteam.gg/qm-uploader/internal/winlnk"
	"tigerteam.gg/qm-uploader/internal/winpaths"
)

func target(t *testing.T, goos string) (Target, string) {
	t.Helper()

	home := t.TempDir()

	return Target{GOOS: goos, Home: home, Getenv: func(string) string { return "" }}, home
}

func read(t *testing.T, path string) string {
	t.Helper()

	data, err := os.ReadFile(path)

	if err != nil {
		t.Fatal(err)
	}

	return string(data)
}

func TestStableFolderPerOS(t *testing.T) {
	cases := []struct{ goos, env, want string }{
		{"windows", "C:\\Users\\Fern\\AppData\\Local", filepath.Join("C:\\Users\\Fern\\AppData\\Local", "TigerQuartermaster", "qm-installer.exe")},
		{"darwin", "", filepath.Join("/h", "Library", "Application Support", "TigerQuartermaster", "qm-installer")},
		{"linux", "", filepath.Join("/h", ".local", "share", "TigerQuartermaster", "qm-installer")},
	}

	for _, c := range cases {
		got := StableExe(Target{GOOS: c.goos, Home: "/h", Getenv: func(name string) string {
			if name == "LOCALAPPDATA" {
				return c.env
			}

			return ""
		}})

		if got != c.want {
			t.Errorf("%s: %q, want %q", c.goos, got, c.want)
		}
	}

	if got := StableDir(Target{GOOS: "windows", Home: "/h", Getenv: func(string) string { return "" }}); got != filepath.Join("/h", "AppData", "Local", "TigerQuartermaster") {
		t.Errorf("windows with no LOCALAPPDATA: %q", got)
	}

	if got := StableDir(Target{GOOS: "linux", Home: "/h", Getenv: func(n string) string {
		if n == "XDG_DATA_HOME" {
			return "/xdg"
		}

		return ""
	}}); got != filepath.Join("/xdg", "TigerQuartermaster") {
		t.Errorf("linux with XDG_DATA_HOME: %q", got)
	}
}

func TestLinuxWritesTheMenuEntryAndTheDesktopEntryWhenTheFolderExists(t *testing.T) {
	tg, home := target(t, "linux")
	exe := "/home/fern/.local/share/TigerQuartermaster/qm-installer"

	place, err := Add(tg, exe)

	if err != nil || place != "your applications menu" {
		t.Fatalf("%q %v", place, err)
	}

	menu := filepath.Join(home, ".local", "share", "applications", deskFileName)
	text := read(t, menu)

	for _, want := range []string{"Name=Update Tiger Team addon", `Exec="` + exe + `" update --pause`, "Terminal=true"} {
		if !strings.Contains(text, want) {
			t.Errorf("entry lacks %q:\n%s", want, text)
		}
	}

	if info, _ := os.Stat(menu); info.Mode().Perm() != 0o755 {
		t.Errorf("mode %v", info.Mode().Perm())
	}

	if _, err := os.Stat(filepath.Join(home, "Desktop", deskFileName)); err == nil {
		t.Error("no Desktop folder, no Desktop entry")
	}

	_ = os.Mkdir(filepath.Join(home, "Desktop"), 0o755)

	if place, err := Add(tg, exe); err != nil || place != "your applications menu and the Desktop" {
		t.Fatalf("%q %v", place, err)
	}

	if read(t, filepath.Join(home, "Desktop", deskFileName)) != text {
		t.Error("the Desktop entry is the same")
	}

	if err := Remove(tg); err != nil {
		t.Fatal(err)
	}

	for _, path := range []string{menu, filepath.Join(home, "Desktop", deskFileName)} {
		if _, err := os.Stat(path); err == nil {
			t.Errorf("%s stays", path)
		}
	}

	if err := Remove(tg); err != nil {
		t.Errorf("a second remove is fine: %v", err)
	}
}

func TestLinuxRefusesAPathThatAnEntryCannotHold(t *testing.T) {
	tg, _ := target(t, "linux")

	if _, err := Add(tg, `/home/"fern"/qm-installer`); err == nil {
		t.Fatal("a quote in the path")
	}
}

func TestMacWritesAnAppOnTheDesktop(t *testing.T) {
	tg, home := target(t, "darwin")

	if _, err := Add(tg, "/Users/f/Library/Application Support/TigerQuartermaster/qm-installer"); err == nil {
		t.Fatal("no Desktop folder is an error that the installer reports")
	}

	_ = os.Mkdir(filepath.Join(home, "Desktop"), 0o755)
	exe := "/Users/o'neil/Library/Application Support/TigerQuartermaster/qm-installer"
	place, err := Add(tg, exe)

	if err != nil || place != "the Desktop" {
		t.Fatalf("%q %v", place, err)
	}

	path := filepath.Join(home, "Desktop", "Update Tiger Team addon.app", "Contents", "MacOS", "update")
	oldPath := filepath.Join(home, "Desktop", "Update Tiger Quartermaster.command")

	if err := os.WriteFile(oldPath, []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}

	if _, err := Add(tg, exe); err != nil {
		t.Fatal(err)
	}

	if _, err := os.Stat(oldPath); !os.IsNotExist(err) {
		t.Errorf("the old file stays after Add: %v", err)
	}

	if err := os.WriteFile(oldPath, []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}

	text := read(t, path)

	if text != "#!/bin/sh\nexec '/Users/o'\\''neil/Library/Application Support/TigerQuartermaster/qm-installer' update --window\n" {
		t.Errorf("script:\n%s", text)
	}

	if info, _ := os.Stat(path); info.Mode().Perm() != 0o755 {
		t.Errorf("mode %v", info.Mode().Perm())
	}

	if err := Remove(tg); err != nil {
		t.Fatal(err)
	}

	if exists(filepath.Join(home, "Desktop", macAppName)) {
		t.Error("the app stays")
	}

	if _, err := os.Stat(oldPath); err == nil {
		t.Error("the old file stays after Remove")
	}
}

func TestWindowsWritesAndRemovesStartMenuAndDesktopShortcuts(t *testing.T) {
	tg, home := target(t, "windows")
	paths := map[winpaths.Folder]string{
		winpaths.Programs: filepath.Join(home, "Programs"),
		winpaths.Desktop:  filepath.Join(home, "OneDrive", "Desktop"),
	}
	tg.knownFolder = func(folder winpaths.Folder) string { return paths[folder] }
	exe := `C:\Users\O'Neil\AppData\Local\TigerQuartermaster\qm-installer.exe`
	if runtime.GOOS == "windows" {
		var err error
		exe, err = os.Executable()
		if err != nil {
			t.Fatal(err)
		}
	}

	for _, dir := range paths {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "Update Tiger Quartermaster.lnk"), []byte("old"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	place, err := Add(tg, exe)
	if err != nil || place != "the Start menu and the Desktop" {
		t.Fatalf("%q %v", place, err)
	}
	link := winlnk.Spec{
		Target: exe, Description: "Update the Tiger Team addon",
		Arguments: "update --pause", Show: winlnk.ShowNormal,
	}
	for _, dir := range paths {
		path := filepath.Join(dir, "Update Tiger Team addon.lnk")
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if runtime.GOOS == "windows" {
			if len(data) < 76 || binary.LittleEndian.Uint32(data) != 76 ||
				binary.LittleEndian.Uint32(data[60:]) != uint32(winlnk.ShowNormal) {
				t.Fatalf("invalid shortcut at %s", path)
			}
			continue
		}
		link.RelativePath, _ = filepath.Rel(dir, exe)
		want, err := link.MarshalBinary()
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(want, data) {
			t.Fatalf("wrong shortcut at %s", path)
		}
	}
	for _, dir := range paths {
		old := filepath.Join(dir, "Update Tiger Quartermaster.lnk")
		if _, err := os.Stat(old); !os.IsNotExist(err) {
			t.Errorf("old shortcut remains after Add at %s: %v", old, err)
		}
		if err := os.WriteFile(old, []byte("old"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		if err := Remove(tg); err != nil {
			t.Fatal(err)
		}
	}
	for _, dir := range paths {
		for _, name := range []string{"Update Tiger Team addon.lnk", "Update Tiger Quartermaster.lnk"} {
			path := filepath.Join(dir, name)
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Errorf("shortcut remains at %s: %v", path, err)
			}
		}
	}
}

func put(t *testing.T, path, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o755); err != nil {
		t.Fatal(err)
	}
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func windowsTarget(t *testing.T) (Target, string, string) {
	t.Helper()
	tg, home := target(t, "windows")
	programs, desktop := filepath.Join(home, "Programs"), filepath.Join(home, "Desktop")
	tg.knownFolder = func(folder winpaths.Folder) string {
		return map[winpaths.Folder]string{winpaths.Programs: programs, winpaths.Desktop: desktop}[folder]
	}
	return tg, programs, desktop
}

func TestWindowsAddKeepsTheOldShortcutWhenTheNewOneFails(t *testing.T) {
	tg, programs, desktop := windowsTarget(t)
	put(t, filepath.Join(programs, oldWinFile), "old")
	put(t, filepath.Join(desktop, oldWinFile), "old")
	if err := os.MkdirAll(filepath.Join(programs, winFileName), 0o755); err != nil {
		t.Fatal(err)
	}

	if _, err := Add(tg, `C:\x\qm-installer.exe`); err == nil {
		t.Fatal("a failed write must fail")
	}
	if !exists(filepath.Join(programs, oldWinFile)) {
		t.Fatal("old shortcut removed although the new one was not written")
	}
	if exists(filepath.Join(desktop, oldWinFile)) || !exists(filepath.Join(desktop, winFileName)) {
		t.Fatal("the other folder must still move to the new name")
	}
}

func TestMigrateWindowsMovesOnlyWhereAnOldShortcutIs(t *testing.T) {
	tg, programs, desktop := windowsTarget(t)
	put(t, filepath.Join(programs, oldWinFile), "old")
	exe := `C:\x\qm-installer.exe`

	changed, err := Migrate(tg, exe)
	if err != nil || !changed {
		t.Fatalf("first run: %v %v", changed, err)
	}
	if exists(filepath.Join(programs, oldWinFile)) || !exists(filepath.Join(programs, winFileName)) {
		t.Fatal("Start menu shortcut not renamed")
	}
	if exists(desktop) {
		t.Fatal("migration made a Desktop shortcut that the user never had")
	}
	if changed, err := Migrate(tg, exe); err != nil || changed {
		t.Fatalf("second run: %v %v", changed, err)
	}

	if err := Remove(tg); err != nil {
		t.Fatal(err)
	}
	if changed, err := Migrate(tg, exe); err != nil || changed || exists(filepath.Join(programs, winFileName)) {
		t.Fatalf("after remove: %v %v", changed, err)
	}
}

func TestMigrateMacReplacesTheTerminalShortcutWithAnApp(t *testing.T) {
	for _, old := range []string{commandFile, oldMacFile} {
		tg, home := target(t, "darwin")
		desktop := filepath.Join(home, "Desktop")
		script := filepath.Join(desktop, macAppName, "Contents", "MacOS", "update")
		exe := "/Users/f/Library/Application Support/TigerQuartermaster/qm-installer"

		if changed, err := Migrate(tg, exe); err != nil || changed {
			t.Fatalf("no Desktop: %v %v", changed, err)
		}
		put(t, filepath.Join(desktop, old), "old")
		if changed, err := Migrate(tg, exe); err != nil || !changed || exists(filepath.Join(desktop, old)) {
			t.Fatalf("%s, first run: %v %v", old, changed, err)
		}
		if read(t, script) != macScript(exe) {
			t.Fatal("the app has the wrong script")
		}
		if changed, err := Migrate(tg, exe); err != nil || changed {
			t.Fatalf("second run: %v %v", changed, err)
		}
		if err := Remove(tg); err != nil {
			t.Fatal(err)
		}
		if changed, err := Migrate(tg, exe); err != nil || changed || exists(script) {
			t.Fatalf("after remove: %v %v", changed, err)
		}
	}
}

func TestMigrateLinuxRenamesTheEntriesThatExist(t *testing.T) {
	tg, home := target(t, "linux")
	menu := filepath.Join(home, ".local", "share", "applications", deskFileName)
	old := "[Desktop Entry]\nType=Application\nName=Update Tiger Quartermaster\nComment=Update the Tiger Quartermaster addon\nExec=\"/old/qm-installer\" update --pause\nTerminal=true\nCategories=Game;\n"
	put(t, menu, old)
	exe := "/x/qm-installer"

	changed, err := Migrate(tg, exe)
	if err != nil || !changed {
		t.Fatalf("first run: %v %v", changed, err)
	}
	text := read(t, menu)
	if strings.Contains(text, "Quartermaster") || !strings.Contains(text, "Name=Update Tiger Team addon\n") ||
		!strings.Contains(text, "Comment=Update the Tiger Team addon\n") || !strings.Contains(text, `Exec="/old/qm-installer"`) {
		t.Fatalf("entry:\n%s", text)
	}
	if exists(filepath.Join(home, "Desktop")) {
		t.Fatal("migration made a Desktop folder")
	}
	if changed, err := Migrate(tg, exe); err != nil || changed {
		t.Fatalf("second run: %v %v", changed, err)
	}

	if err := Remove(tg); err != nil {
		t.Fatal(err)
	}
	if changed, err := Migrate(tg, exe); err != nil || changed || exists(menu) {
		t.Fatalf("after remove: %v %v", changed, err)
	}
}

func TestMigrateLinuxRenamesTheDesktopEntryToo(t *testing.T) {
	tg, home := target(t, "linux")
	desk := filepath.Join(home, "Desktop", deskFileName)
	put(t, desk, "[Desktop Entry]\nName=Update Tiger Quartermaster\n")
	if changed, err := Migrate(tg, "/x"); err != nil || !changed || read(t, desk) != "[Desktop Entry]\nName=Update Tiger Team addon\n" {
		t.Fatalf("%v %v\n%s", changed, err, read(t, desk))
	}
	if exists(filepath.Join(home, ".local")) {
		t.Fatal("migration made the applications entry")
	}
}

func TestMigrateWindowsKeepsTheOldShortcutWhenTheNewOneFails(t *testing.T) {
	tg, programs, _ := windowsTarget(t)
	put(t, filepath.Join(programs, oldWinFile), "old")
	if err := os.MkdirAll(filepath.Join(programs, winFileName), 0o755); err != nil {
		t.Fatal(err)
	}

	if _, err := Migrate(tg, `C:\x\qm-installer.exe`); err == nil {
		t.Fatal("a failed write must fail")
	}
	if !exists(filepath.Join(programs, oldWinFile)) {
		t.Fatal("old shortcut removed although the new one was not written")
	}
}
