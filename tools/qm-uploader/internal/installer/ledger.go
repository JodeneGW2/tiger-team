package installer

import (
	"context"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/syncer"
)

// ledgerWait is the longest a pass waits for the loot lists. A test shortens it.
var ledgerWait = 15 * time.Second

// refreshLedger writes LedgerData.lua, the loot lists that every member may read, on a full pass. The lists are optional: an
// error (an older server, the network, a refused key) keeps the old file, and the next full pass tries again. It must not
// fail the craft sync or the work orders of the same pass.
// It runs after the calendar and the work orders, with its own time limit, so a stalled reply holds the next pass back for a
// few seconds only.
func (w *watcher) refreshLedger(ctx context.Context, c *api.Client, now time.Time) {
	ctx, cancel := context.WithTimeout(ctx, ledgerWait)
	defer cancel()

	_ = syncer.SyncLedger(ctx, c, w.clients, now)
}
