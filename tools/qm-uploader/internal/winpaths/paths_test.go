package winpaths

import (
	"path/filepath"
	"testing"
)

func TestFallbackFolders(t *testing.T) {
	home, profile, appData := t.TempDir(), t.TempDir(), t.TempDir()
	values := map[string]string{"USERPROFILE": profile, "APPDATA": appData}
	getenv := func(name string) string { return values[name] }
	programs := filepath.Join(appData, "Microsoft", "Windows", "Start Menu", "Programs")
	for folder, want := range map[Folder]string{
		Desktop:  filepath.Join(profile, "Desktop"),
		Programs: programs,
		Startup:  filepath.Join(programs, "Startup"),
	} {
		if got := fallback(folder, home, getenv); got != want {
			t.Errorf("folder %d = %q, want %q", folder, got, want)
		}
	}
	clear(values)
	if got, want := fallback(Startup, home, getenv), filepath.Join(home, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup"); got != want {
		t.Errorf("startup = %q, want %q", got, want)
	}
	if got := fallback(Startup, "", getenv); got != "" {
		t.Errorf("startup with no profile = %q", got)
	}
}
