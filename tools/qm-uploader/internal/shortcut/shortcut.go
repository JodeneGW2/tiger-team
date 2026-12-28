// Package shortcut gives the raider installer a stable home and one shortcut,
// "Update Tiger Team addon" (addon/SYNC.md, "One-click update"). Everything is in
// the folders of the user, so it needs no administrator rights and no cgo.
//
//   - Windows: a .lnk file in the Start menu and on the Desktop.
//   - macOS: a .command file on the Desktop. Terminal runs it on a double-click, and a file that
//     the installer writes itself has no quarantine mark.
//   - Linux: a .desktop file in ~/.local/share/applications, and on the Desktop when ~/Desktop exists.
package shortcut

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"tigerteam.gg/qm-uploader/internal/config"

	"tigerteam.gg/qm-uploader/internal/winlnk"
	"tigerteam.gg/qm-uploader/internal/winpaths"
)

// Name is the name that the raider sees.
const Name = "Update Tiger Team addon"

// oldName is the name that older versions used. Add and Remove delete the files with this name.
const oldName = "Update Tiger Quartermaster"

// Args are the words that the shortcut gives the installer. --pause keeps the window open to read the result.
var Args = []string{"update", "--pause"}

const (
	folderName   = "TigerQuartermaster"
	winFileName  = Name + ".lnk"
	macAppName   = Name + ".app"
	commandFile  = Name + ".command"
	oldWinFile   = oldName + ".lnk"
	oldMacFile   = oldName + ".command"
	deskFileName = "tiger-quartermaster-update.desktop"
)

// Target says where and for which OS to write.
type Target struct {
	GOOS        string
	Home        string
	Getenv      func(string) string
	knownFolder func(winpaths.Folder) string
}

// StableDir is the folder that keeps the copy of the installer that the shortcut runs.
func StableDir(t Target) string {
	switch t.GOOS {
	case "windows":
		base := t.Getenv("LOCALAPPDATA")

		if base == "" {
			base = filepath.Join(t.Home, "AppData", "Local")
		}

		return filepath.Join(base, folderName)
	case "darwin":
		return filepath.Join(t.Home, "Library", "Application Support", folderName)
	default:
		return filepath.Join(t.dataHome(), folderName)
	}
}

// StableExe is the copy of the installer that the shortcut runs.
func StableExe(t Target) string {
	if t.GOOS == "windows" {
		return filepath.Join(StableDir(t), "qm-installer.exe")
	}

	return filepath.Join(StableDir(t), "qm-installer")
}

func (t Target) dataHome() string {
	if base := t.Getenv("XDG_DATA_HOME"); base != "" {
		return base
	}

	return filepath.Join(t.Home, ".local", "share")
}

func (t Target) desktopDir() (string, bool) {
	dir := filepath.Join(t.Home, "Desktop")
	info, err := os.Stat(dir)

	return dir, err == nil && info.IsDir()
}

// Add writes the shortcut for the installer at exe. It returns where the shortcut is, for the message.
func Add(t Target, exe string) (string, error) {
	switch t.GOOS {
	case "windows":
		link := windowsLink(exe)
		var result error
		for _, folder := range t.windowsFolders() {
			if folder == "" {
				result = errors.Join(result, errors.New("a Windows shortcut folder is unavailable"))
				continue
			}
			if err := winlnk.WriteFile(filepath.Join(folder, winFileName), link); err != nil {
				result = errors.Join(result, err)
				continue
			}
			result = errors.Join(result, removeFile(filepath.Join(folder, oldWinFile)))
		}
		if result != nil {
			return "", result
		}
		return "the Start menu and the Desktop", nil
	case "darwin":
		dir, ok := t.desktopDir()

		if !ok {
			return "", fmt.Errorf("there is no Desktop folder %s", dir)
		}

		if err := writeMacApp(dir, exe); err != nil {
			return "", err
		}

		return "the Desktop", errors.Join(removeFile(filepath.Join(dir, commandFile)), removeFile(filepath.Join(dir, oldMacFile)))
	default:
		if strings.ContainsAny(exe, "\"`$\\\n") {
			return "", fmt.Errorf("the program path %q has a character that a desktop entry cannot hold", exe)
		}

		if err := writeExecutable(filepath.Join(t.dataHome(), "applications", deskFileName), linuxEntry(exe)); err != nil {
			return "", err
		}

		if dir, ok := t.desktopDir(); ok {
			if err := writeExecutable(filepath.Join(dir, deskFileName), linuxEntry(exe)); err != nil {
				return "", err
			}

			return "your applications menu and the Desktop", nil
		}

		return "your applications menu", nil
	}
}

// Linux keeps the file name, so Migrate changes these two texts inside the existing file.
var linuxRenames = [][2]string{
	{"Name=Update Tiger Quartermaster\n", "Name=" + Name + "\n"},
	{"Comment=Update the Tiger Quartermaster addon\n", "Comment=Update the Tiger Team addon\n"},
}

// Migrate gives a shortcut that an older version made the name that people see now. It never creates a
// shortcut: in each place it acts only when an old or a current file is there already, so a shortcut that
// the user deleted stays deleted. It writes the new file first and removes the old file after that.
// It does nothing when each place has the new name already. It reports whether it changed a file.
//
//   - Windows (Start menu, Desktop): an old file is replaced by a file with the new name.
//   - macOS (Desktop): an old file, which opened Terminal, is replaced by an app.
//   - Linux (applications folder, Desktop): the file name stays, so the Name= and Comment= lines change.
func Migrate(t Target, exe string) (bool, error) {
	var (
		changed bool
		result  error
	)
	note := func(did bool, err error) {
		changed = changed || did
		result = errors.Join(result, err)
	}
	switch t.GOOS {
	case "windows":
		link := windowsLink(exe)
		for _, folder := range t.windowsFolders() {
			if folder == "" {
				continue
			}
			note(replaceOld(filepath.Join(folder, oldWinFile), func() error {
				return winlnk.WriteFile(filepath.Join(folder, winFileName), link)
			}))
		}
	case "darwin":
		if dir, ok := t.desktopDir(); ok {
			for _, old := range []string{commandFile, oldMacFile} {
				note(replaceOld(filepath.Join(dir, old), func() error { return writeMacApp(dir, exe) }))
			}
		}
	default:
		paths := []string{filepath.Join(t.dataHome(), "applications", deskFileName)}
		if dir, ok := t.desktopDir(); ok {
			paths = append(paths, filepath.Join(dir, deskFileName))
		}
		for _, path := range paths {
			note(renameInFile(path))
		}
	}
	return changed, result
}

// replaceOld runs write and then removes old, only when old exists.
func replaceOld(old string, write func() error) (bool, error) {
	if info, err := os.Stat(old); err != nil || !info.Mode().IsRegular() {
		return false, nil
	}
	if err := write(); err != nil {
		return false, err
	}
	return true, removeFile(old)
}

func renameInFile(path string) (bool, error) {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return false, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return false, err
	}
	text := string(data)
	for _, pair := range linuxRenames {
		text = strings.ReplaceAll(text, pair[0], pair[1])
	}
	if text == string(data) {
		return false, nil
	}
	// An atomic write keeps the old entry whole if the write stops.
	if err := config.WriteFileAtomic(path, []byte(text), 0o755); err != nil {
		return false, err
	}
	return true, nil
}

// Remove deletes the shortcut from every place. It is not an error when one is missing.
func Remove(t Target) error {
	switch t.GOOS {
	case "windows":
		var result error
		for _, folder := range t.windowsFolders() {
			if folder != "" {
				result = errors.Join(result, removeFile(filepath.Join(folder, winFileName)), removeFile(filepath.Join(folder, oldWinFile)))
			}
		}
		return result
	case "darwin":
		dir, _ := t.desktopDir()

		return errors.Join(os.RemoveAll(filepath.Join(dir, macAppName)), removeFile(filepath.Join(dir, commandFile)), removeFile(filepath.Join(dir, oldMacFile)))
	default:
		dir, _ := t.desktopDir()
		first := removeFile(filepath.Join(t.dataHome(), "applications", deskFileName))

		if err := removeFile(filepath.Join(dir, deskFileName)); first == nil {
			first = err
		}

		return first
	}
}

func (t Target) windowsFolders() [2]string {
	if t.knownFolder != nil {
		return [2]string{t.knownFolder(winpaths.Programs), t.knownFolder(winpaths.Desktop)}
	}
	return [2]string{
		winpaths.Resolve(winpaths.Programs, t.Home, t.Getenv),
		winpaths.Resolve(winpaths.Desktop, t.Home, t.Getenv),
	}
}

// macInfo names arm64 because macOS asks for Rosetta for an app that is a script and names no architecture.
const macInfo = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>update</string>
  <key>CFBundleIdentifier</key><string>gg.tigerteam.qm-update</string>
  <key>CFBundleName</key><string>` + Name + `</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSArchitecturePriority</key><array><string>arm64</string></array>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`

// writeMacApp writes a small app that runs the installed program. --window shows the result in a window.
func writeMacApp(desktop, exe string) error {
	contents := filepath.Join(desktop, macAppName, "Contents")

	if err := writeExecutable(filepath.Join(contents, "MacOS", "update"), macScript(exe)); err != nil {
		return err
	}

	return os.WriteFile(filepath.Join(contents, "Info.plist"), []byte(macInfo), 0o644)
}

func macScript(exe string) string {
	return "#!/bin/sh\nexec '" + strings.ReplaceAll(exe, "'", `'\''`) + "' update --window\n"
}

func linuxEntry(exe string) string {
	return "[Desktop Entry]\nType=Application\nName=" + Name + "\nComment=Update the Tiger Team addon\nExec=\"" + exe + "\" " + strings.Join(Args, " ") + "\nTerminal=true\nCategories=Game;\n"
}

func writeExecutable(path, text string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}

	if err := os.WriteFile(path, []byte(text), 0o755); err != nil {
		return err
	}

	// WriteFile keeps the mode of a file that exists already.
	return os.Chmod(path, 0o755)
}

func removeFile(path string) error {
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}

	return nil
}

func windowsLink(exe string) winlnk.Spec {
	return winlnk.Spec{
		Target: exe, Description: "Update the Tiger Team addon",
		Arguments: strings.Join(Args, " "), Show: winlnk.ShowNormal,
	}
}
