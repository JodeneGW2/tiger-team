package app

import (
	"context"
	"encoding/json"
	"errors"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/syncer"
)

// ImportLegendaryRaid sends the available events of one raid from a saved file.
func (a *App) ImportLegendaryRaid(ctx context.Context, raidID int64, path string) (api.LegendaryImportReply, error) {
	var total api.LegendaryImportReply
	saved, err := syncer.ReadOutbox(path)
	if err != nil {
		return total, err
	}
	var events []syncer.Event
	for _, event := range saved.Events {
		var binding struct {
			RaidID int64 `json:"raid_id"`
		}
		if err := json.Unmarshal(event.Raw, &binding); err == nil && binding.RaidID == raidID {
			events = append(events, event)
		}
	}
	if len(events) == 0 {
		return total, errors.New("the saved file has no events for this raid")
	}
	cfg, err := a.Store.LoadConfig()
	if err != nil {
		return total, err
	}
	client, err := a.NewClientFor(cfg)
	if err != nil {
		return total, err
	}
	for len(events) > 0 {
		batch := syncer.FirstBatch(events, syncer.MaxBatchEvents, syncer.MaxBatchBytes)
		reply, err := client.ImportLegendaryRaid(ctx, raidID, saved.InstallID, syncer.Raws(batch))
		if err != nil {
			return total, err
		}
		total.Stored += reply.Stored
		total.Rejected += reply.Rejected
		total.Ambiguous += reply.Ambiguous
		events = events[len(batch):]
	}
	return total, nil
}
