package api

import (
	"context"
	"encoding/json"
)

// Ledger reads the loot lists and the season awards that every member may read. The caller checks the reply
// (package ledgerdata). The key is the update key of the installer, or the device token of the uploader.
func (c *Client) Ledger(ctx context.Context) (json.RawMessage, error) {
	return c.getDocument(ctx, "/api/addon/ledger", "the server sent an empty loot lists reply")
}
