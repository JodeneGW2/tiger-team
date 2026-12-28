package api

import (
	"context"
	"encoding/json"
	"errors"
)

const (
	MaxCraftOperations = 16
	MaxCraftBody       = 256 * 1024
	MaxCraftOperation  = 96 * 1024
	MaxCraftRecipes    = 1024
)

type CraftRequest struct {
	KnownETag  string            `json:"known_etag,omitempty"`
	Operations []json.RawMessage `json:"operations"`
}

type CraftResult struct {
	Index  *int   `json:"index"`
	Status string `json:"status"`
	Reason string `json:"reason"`
}

type CraftReply struct {
	Changed *bool           `json:"changed"`
	ETag    string          `json:"etag"`
	Crafts  json.RawMessage `json:"crafts"`
	Results []CraftResult   `json:"results"`
}

// SyncCrafts sends one request. The watcher owns retry timing.
func (c *Client) SyncCrafts(ctx context.Context, req CraftRequest) (CraftReply, error) {
	var reply CraftReply
	if req.Operations == nil {
		req.Operations = []json.RawMessage{}
	}
	body, err := json.Marshal(req)
	if err != nil {
		return reply, err
	}
	if len(req.Operations) > MaxCraftOperations || len(body) > MaxCraftBody || len(req.KnownETag) > 128 {
		return reply, errors.New("craft sync request exceeds its limit")
	}
	for _, operation := range req.Operations {
		if len(operation) > MaxCraftOperation {
			return reply, errors.New("craft operation exceeds its limit")
		}
	}
	if err := c.post(ctx, "/api/addon/crafts/sync", body, 1, &reply); err != nil {
		return reply, err
	}
	if reply.Changed == nil || reply.ETag == "" || len(reply.ETag) > 128 ||
		*reply.Changed != (len(reply.Crafts) != 0) ||
		(!*reply.Changed && reply.ETag != req.KnownETag) ||
		reply.Results == nil || len(reply.Results) != len(req.Operations) {
		return reply, errors.New("invalid craft sync reply")
	}
	for index, result := range reply.Results {
		if result.Index == nil || *result.Index != index {
			return reply, errors.New("invalid craft result index")
		}
		switch result.Status {
		case "applied", "duplicate", "superseded":
			if result.Reason == "" && (result.Status != "applied" || *reply.Changed) {
				continue
			}
		case "rejected":
			switch result.Reason {
			case "too_large", "invalid_content", "future_scan", "expired_scan", "duplicate_recipe",
				"hash_mismatch", "observation_conflict", "not_owned", "unregistered":
				continue
			}
		}
		return reply, errors.New("invalid craft result")
	}
	return reply, nil
}
