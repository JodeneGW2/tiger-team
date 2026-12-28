package config

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"tigerteam.gg/qm-uploader/internal/calendar"
)

func TestLoadCalendarStateValidatesSeqRange(t *testing.T) {
	store := &Store{Dir: t.TempDir()}
	path := filepath.Join(store.Dir, calendarStateName)

	for _, raw := range []string{
		fmt.Sprintf(`{"version":%d}`, calendar.Version),
		fmt.Sprintf(`{"version":%d,"seq":0}`, calendar.Version),
		fmt.Sprintf(`{"version":%d,"seq":%d}`, calendar.Version, calendar.MaxSeq),
	} {
		if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := store.LoadCalendarState(); err != nil {
			t.Errorf("LoadCalendarState(%s) failed: %v", raw, err)
		}
	}

	for _, bad := range []int64{-1, calendar.MaxSeq + 1} {
		raw := fmt.Sprintf(`{"version":%d,"seq":%d}`, calendar.Version, bad)
		if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := store.LoadCalendarState(); !errors.Is(err, ErrCalendarState) {
			t.Errorf("LoadCalendarState(seq=%d) = %v, want ErrCalendarState", bad, err)
		}
	}
}
