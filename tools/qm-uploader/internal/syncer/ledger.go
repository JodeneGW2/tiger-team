package syncer

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/ledgerdata"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

// ledgerStamp is how old the time stamp of an unchanged file gets before the file is written again. The addon shows
// the age of the lists, so a file of lists that did not change still needs a fresh stamp from time to time.
const ledgerStamp = 30 * time.Minute

// ledgerSkew limits how far ahead of this reply a stamp on disk can be and still count as a newer file. A late reply is at
// most a request timeout old, so a file stamped much later comes from a PC clock that was moved back, and it must not
// freeze the lists.
const ledgerSkew = 10 * time.Minute

// Each sync takes a number when it starts. A sync whose reply came late must not replace the file of a later sync.
var (
	ledgerMu      sync.Mutex
	ledgerStarted uint64
	ledgerWritten uint64
)

// SyncLedger downloads the loot lists and writes LedgerData.lua into each client. A complete file with the same revision and a
// fresh stamp stays as it is. A client with no addon folder is left alone. Any error keeps the old file. The lists are
// optional: the caller must not let the error fail a loot upload, a craft sync or a work order.
func SyncLedger(ctx context.Context, c *api.Client, clients []string, now time.Time) error {
	if len(clients) == 0 {
		return nil
	}

	ledgerMu.Lock()
	ledgerStarted++
	ticket := ledgerStarted
	ledgerMu.Unlock()

	raw, err := c.Ledger(ctx)

	if err != nil {
		return err
	}

	revision, file, err := ledgerdata.Render(raw, now)

	if err != nil {
		return err
	}

	ledgerMu.Lock()
	defer ledgerMu.Unlock()

	if ticket < ledgerWritten {
		return nil
	}

	ledgerWritten = ticket

	var failed []error

	for _, client := range clients {
		folder := wow.AddonDir(client)

		if old, readErr := os.ReadFile(filepath.Join(folder, ledgerdata.File)); readErr == nil && ledgerdata.FileRevision(old) == revision && lua.Whole(old) && fresh(ledgerdata.FileGeneratedAt(old), now) {
			continue
		}

		if _, writeErr := update.WriteAddonDataUnless(folder, ledgerdata.File, file, func(old []byte) bool { return newer(old, now) }); writeErr != nil && !errors.Is(writeErr, update.ErrNoAddon) {
			failed = append(failed, writeErr)
		}
	}

	return errors.Join(failed...)
}

// newer is true when the file on disk is a whole file that another program stamped later than this reply. The file is read
// under the client lock, so two programs on one WoW folder never write an older reply over a newer one.
func newer(old []byte, now time.Time) bool {
	ahead := ledgerdata.FileGeneratedAt(old).Sub(now.Truncate(time.Second))

	return ahead > 0 && ahead <= ledgerSkew && lua.Whole(old)
}

func fresh(stamp, now time.Time) bool {
	age := now.Sub(stamp)

	return !stamp.IsZero() && age >= 0 && age < ledgerStamp
}
