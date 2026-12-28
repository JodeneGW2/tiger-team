package api

import (
	"context"
	"encoding/json"
)

// Strategies reads the confirmed boss strategies. The caller checks the reply (package strategydata).
func (c *Client) Strategies(ctx context.Context) (json.RawMessage, error) {
	return c.getDocument(ctx, "/api/addon/strategies", "the server sent an empty strategy reply")
}
