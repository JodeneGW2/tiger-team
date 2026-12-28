package syncer

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"time"
)

// Archive is the uploader's own local record (loot policy rule 24). It keeps
// one JSON lines file per raid in Dir: each event that the uploader sent, and
// each officer record that it got in Data.lua. A line is added once (its key
// is checked first). The archive only grows: nothing in it is changed or
// deleted.
type Archive struct {
	Dir string
}

// ArchiveLine is one line of an archive file.
type ArchiveLine struct {
	// Key is "event:<install>:<seq>" or "record:<category>:<sha256 of the record>".
	Key        string          `json:"key"`
	Type       string          `json:"type"`
	InstallID  string          `json:"install_id,omitempty"`
	Category   string          `json:"category,omitempty"`
	ArchivedAt string          `json:"archived_at"`
	Data       json.RawMessage `json:"data"`
}

// The raid window of the server for events (RAID_BEFORE_SECONDS and RAID_OVERTIME_SECONDS in apps/bot/src/stores/addon-wire.ts).
const (
	raidBeforeSeconds   = 30 * 60
	raidOvertimeSeconds = 6 * 3600
)

type stateRaid struct {
	ID       int64 `json:"id"`
	StartsAt int64 `json:"starts_at"`
	EndsAt   int64 `json:"ends_at"`
}

type archiveState struct {
	Raid    *stateRaid                   `json:"raid"`
	Records map[string][]json.RawMessage `json:"records"`
}

func parseArchiveState(state json.RawMessage) archiveState {
	var st archiveState

	// A state that does not have these fields archives events as no-raid and no records.
	_ = json.Unmarshal(state, &st)

	return st
}

func raidFile(id int64) string {
	if id <= 0 {
		return "no-raid.jsonl"
	}

	return fmt.Sprintf("raid-%d.jsonl", id)
}

// Events archives the events that one upload sent. An event that names its raid
// goes to the file of that raid. Another event goes to the file of the raid of
// the returned state when its time is in that raid's window, and to no-raid.jsonl
// when it is not. Two crews can raid at the same time, so the state alone cannot
// tell which raid an event belongs to.
func (a Archive) Events(installID string, events []Event, state json.RawMessage, now time.Time) error {
	st := parseArchiveState(state)
	byFile := map[string][]ArchiveLine{}

	for _, ev := range events {
		var head struct {
			At     int64 `json:"at"`
			RaidID int64 `json:"raid_id"`
		}

		_ = json.Unmarshal(ev.Raw, &head)

		raid := head.RaidID

		if raid <= 0 && st.Raid != nil && head.At >= st.Raid.StartsAt-raidBeforeSeconds && head.At <= st.Raid.EndsAt+raidOvertimeSeconds {
			raid = st.Raid.ID
		}

		file := raidFile(raid)
		byFile[file] = append(byFile[file], ArchiveLine{
			Key: fmt.Sprintf("event:%s:%d", installID, ev.Seq), Type: "event", InstallID: installID,
			ArchivedAt: now.UTC().Format(time.RFC3339), Data: ev.Raw,
		})
	}

	return a.appendAll(byFile)
}

// Records archives the officer records of a Data.lua state (incidents,
// bench_marks, corrections). Each record goes to the file of its raid_id. A
// record that changes (for example an incident that gets its resolution) is a
// new line; the old line stays.
func (a Archive) Records(state json.RawMessage, now time.Time) error {
	st := parseArchiveState(state)
	byFile := map[string][]ArchiveLine{}
	for _, category := range slices.Sorted(maps.Keys(st.Records)) {
		for _, raw := range st.Records[category] {
			var compact bytes.Buffer

			if err := json.Compact(&compact, raw); err != nil {
				continue
			}

			var head struct {
				RaidID int64 `json:"raid_id"`
			}

			_ = json.Unmarshal(raw, &head)
			sum := sha256.Sum256(compact.Bytes())
			file := raidFile(head.RaidID)
			byFile[file] = append(byFile[file], ArchiveLine{
				Key: fmt.Sprintf("record:%s:%s", category, hex.EncodeToString(sum[:])), Type: "record", Category: category,
				ArchivedAt: now.UTC().Format(time.RFC3339), Data: compact.Bytes(),
			})
		}
	}

	return a.appendAll(byFile)
}

func (a Archive) appendAll(byFile map[string][]ArchiveLine) error {
	var errs []error

	for _, file := range slices.Sorted(maps.Keys(byFile)) {
		errs = append(errs, a.appendLines(file, byFile[file]))
	}

	return errors.Join(errs...)
}

// appendLines adds the lines whose key is not in the file yet, at the end of the file.
func (a Archive) appendLines(file string, lines []ArchiveLine) error {
	if err := os.MkdirAll(a.Dir, 0o700); err != nil {
		return err
	}

	path := filepath.Join(a.Dir, file)
	seen, cut, err := archiveKeys(path)

	if err != nil {
		return err
	}

	var buf bytes.Buffer

	// A last line with no newline (a write that a crash cut) stays; the new lines start on a line of their own.
	if cut {
		buf.WriteByte('\n')
	}

	for _, line := range lines {
		if seen[line.Key] {
			continue
		}

		seen[line.Key] = true
		text, err := json.Marshal(line)

		if err != nil {
			return err
		}

		buf.Write(text)
		buf.WriteByte('\n')
	}

	if buf.Len() == 0 || (cut && buf.Len() == 1) {
		return nil
	}

	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)

	if err != nil {
		return err
	}

	if _, err := f.Write(buf.Bytes()); err != nil {
		_ = f.Close()

		return err
	}

	if err := f.Sync(); err != nil {
		_ = f.Close()

		return err
	}

	return f.Close()
}

// archiveKeys reads the keys of an archive file, and says if its last line
// has no newline. A line that is not valid (for example the end of a write
// that a crash cut) is kept and ignored.
func archiveKeys(path string) (map[string]bool, bool, error) {
	keys := map[string]bool{}
	data, err := os.ReadFile(path)

	if errors.Is(err, fs.ErrNotExist) {
		return keys, false, nil
	}

	if err != nil {
		return nil, false, err
	}

	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 0, 64*1024), 16*1024*1024)

	for scanner.Scan() {
		var line struct {
			Key string `json:"key"`
		}

		if json.Unmarshal(scanner.Bytes(), &line) == nil && line.Key != "" {
			keys[line.Key] = true
		}
	}

	return keys, len(data) > 0 && data[len(data)-1] != '\n', scanner.Err()
}
