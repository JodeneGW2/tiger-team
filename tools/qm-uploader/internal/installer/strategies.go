package installer

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/strategydata"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const strategyDataFile = "StrategyData.lua"

// syncStrategies downloads the confirmed boss strategies and writes StrategyData.lua into each
// client. A complete file with the same strategies stays as it is. A file of an older installer that
// lacks the consumable IDs is written again, even with the same revision. Any error keeps the old file.
func (w *watcher) syncStrategies(ctx context.Context, c *api.Client, now time.Time) error {
	if len(w.clients) == 0 {
		return nil
	}
	raw, err := c.Strategies(ctx)
	if err != nil {
		return err
	}
	file, err := strategydata.Render(raw, now)
	if err != nil {
		return err
	}
	var failed []error
	for _, client := range w.clients {
		folder := wow.AddonDir(client)
		if old, readErr := os.ReadFile(filepath.Join(folder, strategyDataFile)); readErr == nil && strategydata.SameStrategies(old, file) && lua.Whole(old) {
			continue
		}
		if _, writeErr := update.WriteAddonData(folder, strategyDataFile, file); writeErr != nil {
			failed = append(failed, writeErr)
		}
	}
	return errors.Join(failed...)
}
