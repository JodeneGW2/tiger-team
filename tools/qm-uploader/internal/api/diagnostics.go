package api

import (
	"context"
	"encoding/json"
	"errors"
)

const (
	// MaxDiagnosticBody is the largest body of reports that carry detail. A body of plain reports stays under 2048.
	MaxDiagnosticBody = 16384
)

// DiagnosticReport is one report of the addon: a version, a fixed code and a place in the code. Detail is the optional
// companion of a newer addon. Nothing else of the saved file leaves the PC.
type DiagnosticReport struct {
	Version string            `json:"version"`
	Code    string            `json:"code"`
	Context string            `json:"context"`
	Detail  *DiagnosticDetail `json:"detail,omitempty"`
}

// DiagnosticDetail is the fixed schema 2 detail. The reader fills it only from values that passed the exact
// allowlists, and an unknown value is never in it. A field that is nil or empty is left out of the JSON.
type DiagnosticDetail struct {
	Schema      int           `json:"schema"`
	Category    string        `json:"category"`
	Site        string        `json:"site"`
	Hits        int           `json:"hits"`
	Sessions    int           `json:"sessions"`
	Trigger     string        `json:"trigger,omitempty"`
	Stack       []string      `json:"stack,omitempty"`
	Build       int           `json:"build,omitempty"`
	Interface   int           `json:"interface,omitempty"`
	Combat      *bool         `json:"combat,omitempty"`
	Encounter   *bool         `json:"encounter,omitempty"`
	ChatLocked  *bool         `json:"chatLocked,omitempty"`
	LootOpen    *bool         `json:"lootOpen,omitempty"`
	Synced      *bool         `json:"synced,omitempty"`
	SecretAPI   *bool         `json:"secretApi,omitempty"`
	ModernAuras *bool         `json:"modernAuras,omitempty"`
	PartyLoot   *bool         `json:"partyLoot,omitempty"`
	ModernCraft *bool         `json:"modernCraft,omitempty"`
	Group       string        `json:"group,omitempty"`
	Size        int           `json:"size,omitempty"`
	Role        string        `json:"role,omitempty"`
	LootMethod  string        `json:"lootMethod,omitempty"`
	Instance    string        `json:"instance,omitempty"`
	Panel       string        `json:"panel,omitempty"`
	Trail       []TrailEvent  `json:"trail,omitempty"`
	Span        *int          `json:"span,omitempty"`
	QA          *DiagnosticQA `json:"qa,omitempty"`
}

// DiagnosticQA is the optional QA companion of a detail: eleven whole counters, each 0 to 100000000. All of them are
// always sent, and a zero is a real value.
type DiagnosticQA struct {
	Seconds     int `json:"seconds"`
	Frames      int `json:"frames"`
	Stalls      int `json:"stalls"`
	FrameMaxMs  int `json:"frame_max_ms"`
	Events      int `json:"events"`
	SlowEvents  int `json:"slow_events"`
	SlowMaxMs   int `json:"slow_max_ms"`
	Restricted  int `json:"restricted"`
	MessagesIn  int `json:"messages_in"`
	MessagesOut int `json:"messages_out"`
	MemoryHighK int `json:"memory_high_kb"`
}

// TrailEvent is one step before the failure. Ago is whole seconds.
type TrailEvent struct {
	Event string `json:"event"`
	Ago   int    `json:"ago"`
}

// DiagnosticUploader says which program sent the reports. Kind is "member" (installer) or "officer" (uploader).
type DiagnosticUploader struct {
	Kind    string `json:"kind"`
	Version string `json:"version"`
}

// Diagnostics sends the reports. It is tried once: the caller keeps the retry timer, and a report is never worth a
// long wait. Every member key and every device token may send. The uploader is sent only with reports that carry
// detail. A body of such reports over 16384 bytes goes out as plain reports, so the report is never lost to size.
func (c *Client) Diagnostics(ctx context.Context, reports []DiagnosticReport, uploader *DiagnosticUploader) error {
	body, err := diagnosticsBody(reports, uploader)

	if err != nil {
		return err
	}

	var reply struct {
		OK bool `json:"ok"`
	}

	if err := c.post(ctx, "/api/addon/diagnostics", body, 1, &reply); err != nil {
		return err
	}

	if !reply.OK {
		return errors.New("the server did not accept the diagnostic reports")
	}

	return nil
}

func diagnosticsBody(reports []DiagnosticReport, uploader *DiagnosticUploader) ([]byte, error) {
	type request struct {
		Reports  []DiagnosticReport  `json:"reports"`
		Uploader *DiagnosticUploader `json:"uploader,omitempty"`
	}

	detailed := false

	for _, r := range reports {
		detailed = detailed || r.Detail != nil
	}

	if !detailed {
		return json.Marshal(request{Reports: reports})
	}

	body, err := json.Marshal(request{reports, uploader})

	if err != nil || len(body) <= MaxDiagnosticBody {
		return body, err
	}

	plain := make([]DiagnosticReport, len(reports))

	for i, r := range reports {
		plain[i] = DiagnosticReport{Version: r.Version, Code: r.Code, Context: r.Context}
	}

	return json.Marshal(request{Reports: plain})
}
