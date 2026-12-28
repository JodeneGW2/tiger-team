package config

import (
	"fmt"
	"os"
	"sync"
	"time"
)

const maxLogBytes = 128 * 1024

// Log is a small log file. When it passes 128 KB it moves to `.1` and a new file starts.
// Callers write counts and codes only: no token, no player name.
type Log struct {
	path string
	mu   sync.Mutex
}

// NewLog opens the log in the store's folder.
func (s *Store) NewLog() *Log {
	return &Log{path: s.path("uploader.log")}
}

// Printf adds one line.
func (l *Log) Printf(format string, args ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()

	if info, err := os.Stat(l.path); err == nil && info.Size() > maxLogBytes {
		_ = os.Remove(l.path + ".1")
		_ = os.Rename(l.path, l.path+".1")
	}

	f, err := os.OpenFile(l.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)

	if err != nil {
		return
	}

	defer f.Close()

	fmt.Fprintf(f, "%s %s\n", time.Now().UTC().Format("2006-01-02T15:04:05Z"), fmt.Sprintf(format, args...))
}
