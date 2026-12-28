package api

import (
	"context"
	"encoding/json"
	"errors"
)

const (
	MaxTalentObservations = 10
	MaxTalentBody         = 32 * 1024
)

type RowsRequest struct {
	Observations []json.RawMessage `json:"observations"`
}

type RowsReply struct {
	Results []CraftResult `json:"results"`
}

// SyncTalents sends one request to POST /api/addon/talents/sync (addon/SYNC.md, "Talent sync"). The watcher owns retry timing.
func (c *Client) SyncTalents(ctx context.Context, req RowsRequest) (RowsReply, error) {
	var reply RowsReply
	err := c.syncRows(ctx, "/api/addon/talents/sync", "talent", req, len(req.Observations), MaxTalentObservations, MaxTalentBody, &reply.Results)
	return reply, err
}

// syncRows posts a request of saved rows and checks the reply: one result for each row, in order. The talent
// and gear routes answer the same way. `name` only names the route in an error.
func (c *Client) syncRows(ctx context.Context, path, name string, req any, count, maxCount, maxBody int, results *[]CraftResult) error {
	body, err := json.Marshal(req)
	if err != nil {
		return err
	}
	if count == 0 || count > maxCount || len(body) > maxBody {
		return errors.New(name + " sync request exceeds its limit")
	}
	var reply RowsReply
	if err := c.post(ctx, path, body, 1, &reply); err != nil {
		return err
	}
	*results = reply.Results
	if len(reply.Results) != count {
		return errors.New("invalid " + name + " sync reply")
	}
	for index, result := range reply.Results {
		if result.Index == nil || *result.Index != index {
			return errors.New("invalid " + name + " result index")
		}
		switch result.Status {
		case "applied", "duplicate", "superseded":
			if result.Reason == "" {
				continue
			}
		case "rejected":
			switch result.Reason {
			case "invalid_content", "future_scan", "unregistered", "not_owned":
				continue
			}
		}
		return errors.New("invalid " + name + " result")
	}
	return nil
}
