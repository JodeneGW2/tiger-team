package api

import (
	"context"
	"encoding/json"
	"errors"
)

type LegendaryImportReply struct {
	Stored    int `json:"stored"`
	Rejected  int `json:"rejected"`
	Ambiguous int `json:"ambiguous"`
}

// ImportLegendaryRaid uses the current officer's link and preserves the source install.
func (c *Client) ImportLegendaryRaid(ctx context.Context, raidID int64, installID string, events []json.RawMessage) (LegendaryImportReply, error) {
	body, err := json.Marshal(map[string]any{"raid_id": raidID, "install_id": installID, "events": events})
	if err != nil {
		return LegendaryImportReply{}, err
	}
	var reply struct {
		LegendaryImportReply
		Outcome string `json:"outcome"`
		Refused string `json:"refused"`
	}
	if err := c.post(ctx, "/api/addon/legendary/import", body, c.attempts(), &reply); err != nil {
		return LegendaryImportReply{}, err
	}
	if reply.Outcome != "imported" || reply.Refused != "" {
		return LegendaryImportReply{}, errors.New("the server did not confirm the import")
	}
	return reply.LegendaryImportReply, nil
}
