package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"

	"tigerteam.gg/qm-uploader/internal/calendar"
)

const calendarStateName = "installer-calendar.json"

// CalendarState is what the installer knows about the calendar commands of one member key. It stays in the private
// config folder: the receipts are written to the game only for the commands that a save still lists.
type CalendarState struct {
	Version int    `json:"version"`
	KeyID   string `json:"key_id,omitempty"`
	// BindingID is the work order binding that these receipts belong to.
	BindingID string `json:"binding_id,omitempty"`
	// Queued is the id of each command that a bound save listed at its last read, by install id.
	Queued map[string][]string `json:"queued"`
	// Receipts is keyed by calendar.Key.
	Receipts map[string]calendar.Receipt `json:"receipts"`
	// Snapshot is the last calendar reply that passed the check, so a new receipt reaches the game also when a read fails.
	Snapshot json.RawMessage `json:"snapshot,omitempty"`
	// SnapshotAt is when the snapshot was read. A receipt reaches the game only with a snapshot that was read at or after it.
	SnapshotAt time.Time `json:"snapshot_at,omitzero"`
	// Revision and ReceiptsRevision are those of the CalendarData.lua that was last written.
	Revision         string `json:"revision,omitempty"`
	ReceiptsRevision string `json:"receipts_revision,omitempty"`
	// Seq is the highest persisted courier sequence floor in [0, calendar.MaxSeq]. It is saved before writing client files
	// and kept across restarts, key changes and binding changes so a changed export never reuses a lower seq.
	Seq       int64     `json:"seq,omitempty"`
	RetryAt   time.Time `json:"retry_at,omitzero"`
	Failures  int       `json:"failures,omitempty"`
	LastError string    `json:"last_error,omitempty"`
}

// NewCalendarState is the empty state of one member key.
func NewCalendarState(keyID string) CalendarState {
	return CalendarState{Version: calendar.Version, KeyID: keyID, Queued: map[string][]string{}, Receipts: map[string]calendar.Receipt{}}
}

// ErrCalendarState is a private state file that cannot be used. The installer then sends nothing: a damaged file
// could hold the receipts that keep a settled command from being sent again.
var ErrCalendarState = errors.New("the calendar state file cannot be used")

// LoadCalendarState reads the private state. A missing file is an empty state.
func (s *Store) LoadCalendarState() (CalendarState, error) {
	var state CalendarState
	err := s.readJSON(calendarStateName, &state)
	if errors.Is(err, os.ErrNotExist) {
		return NewCalendarState(""), nil
	}
	if err != nil {
		return CalendarState{}, fmt.Errorf("%w: %w", ErrCalendarState, err)
	}
	if state.Version != calendar.Version {
		return CalendarState{}, fmt.Errorf("%w: version %d", ErrCalendarState, state.Version)
	}
	if state.Seq < 0 || state.Seq > calendar.MaxSeq {
		return CalendarState{}, fmt.Errorf("%w: seq %d", ErrCalendarState, state.Seq)
	}
	if state.Queued == nil {
		state.Queued = map[string][]string{}
	}
	if state.Receipts == nil {
		state.Receipts = map[string]calendar.Receipt{}
	}
	return state, nil
}

// SaveCalendarState writes the private state with mode 0600 and one rename.
func (s *Store) SaveCalendarState(state CalendarState) error {
	return s.writeJSON(calendarStateName, state)
}

// DeleteCalendarState removes the private state. A missing file is not an error.
func (s *Store) DeleteCalendarState() error {
	return s.remove(calendarStateName)
}
