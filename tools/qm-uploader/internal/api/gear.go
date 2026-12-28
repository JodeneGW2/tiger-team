package api

import "context"

const (
	MaxGearObservations = 10
	MaxGearBody         = 64 * 1024
)

// SyncGear sends one request to POST /api/addon/gear/sync (addon/SYNC.md, "Gear sync"). The watcher owns retry timing.
func (c *Client) SyncGear(ctx context.Context, req RowsRequest) (RowsReply, error) {
	var reply RowsReply
	err := c.syncRows(ctx, "/api/addon/gear/sync", "gear", req, len(req.Observations), MaxGearObservations, MaxGearBody, &reply.Results)
	return reply, err
}
