package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

func TestDiagnosticsPostsOnlyTheThreeFieldsWithTheBearerToken(t *testing.T) {
	var body string
	var hits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		raw, _ := io.ReadAll(r.Body)
		body = string(raw)

		if r.Method != http.MethodPost || r.URL.Path != "/api/addon/diagnostics" || r.Header.Get("Authorization") != "Bearer tok" || r.Header.Get("Content-Encoding") != "" {
			t.Errorf("request %s %s %v", r.Method, r.URL.Path, r.Header)
		}

		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	c, _ := New(srv.URL, "tok", "test")

	err := c.Diagnostics(context.Background(), []DiagnosticReport{{Version: "0.14.9", Code: "addon_action_failed", Context: "CHAT_MSG_SYSTEM@ClientAdapter.lua:1084"}}, nil)

	if err != nil {
		t.Fatal(err)
	}

	if want := `{"reports":[{"version":"0.14.9","code":"addon_action_failed","context":"CHAT_MSG_SYSTEM@ClientAdapter.lua:1084"}]}`; body != want {
		t.Fatalf("body %s", body)
	}

	if !json.Valid([]byte(body)) || hits.Load() != 1 {
		t.Fatal("one valid request expected")
	}
}

func TestDiagnosticsFailuresAreTriedOnce(t *testing.T) {
	var hits atomic.Int32
	reply := `{"error":"retryable"}`
	status := 503

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(status)
		_, _ = w.Write([]byte(reply))
	}))
	defer srv.Close()

	c, _ := New(srv.URL, "tok", "test")
	c.Attempts = 5

	if err := c.Diagnostics(context.Background(), nil, nil); err == nil || hits.Load() != 1 {
		t.Fatalf("err %v hits %d: a 503 must not be retried inside the call", err, hits.Load())
	}

	status, reply = 200, `{"ok":false}`

	if err := c.Diagnostics(context.Background(), nil, nil); err == nil {
		t.Fatal("a reply that is not ok:true is a failure")
	}
}

func maxDetail() *DiagnosticDetail {
	const max = 100_000_000
	yes, span := true, 31_536_000
	d := &DiagnosticDetail{
		QA: &DiagnosticQA{Seconds: max, Frames: max, Stalls: max, FrameMaxMs: max, Events: max,
			SlowEvents: max, SlowMaxMs: max, Restricted: max, MessagesIn: max, MessagesOut: max, MemoryHighK: max},
		Schema: 2, Category: "script_timeout", Site: "loot_target_guid", Hits: 1_000_000, Sessions: 1_000_000, Trigger: "OnCheckButtonClicked",
		Build: 99_999_999, Interface: 99_999_999, Combat: &yes, Encounter: &yes, ChatLocked: &yes, LootOpen: &yes, Synced: &yes,
		SecretAPI: &yes, ModernAuras: &yes, PartyLoot: &yes, ModernCraft: &yes, Group: "raid", Size: 40, Role: "officer",
		LootMethod: "needbeforegreed", Instance: "scenario", Panel: "calendar", Span: &span,
	}

	for range 6 {
		d.Stack = append(d.Stack, "ClientAdapter.lua:99999")
	}

	for range 8 {
		d.Trail = append(d.Trail, TrailEvent{Event: "UNIT_SPELLCAST_INTERRUPTED", Ago: 3600})
	}

	return d
}

func TestDiagnosticsBodyKeepsTheEnvelopeToReportsAndTheUploader(t *testing.T) {
	yes := true
	zero := 0
	reports := []DiagnosticReport{
		{Version: "0.14.9", Code: "addon_action_failed", Context: "slash", Detail: &DiagnosticDetail{
			Schema: 2, Category: "nil_index", Site: "other", Hits: 1, Sessions: 1, Combat: &yes, Span: &zero,
			Trail: []TrailEvent{{Event: "loot", Ago: 0}},
		}},
		{Version: "0.14.9", Code: "addon_action_failed", Context: "minimap"},
	}

	body, err := diagnosticsBody(reports, &DiagnosticUploader{Kind: "member", Version: "0.8.6"})

	want := `{"reports":[{"version":"0.14.9","code":"addon_action_failed","context":"slash","detail":{"schema":2,"category":"nil_index",` +
		`"site":"other","hits":1,"sessions":1,"combat":true,"trail":[{"event":"loot","ago":0}],"span":0}},` +
		`{"version":"0.14.9","code":"addon_action_failed","context":"minimap"}],"uploader":{"kind":"member","version":"0.8.6"}}`

	if err != nil || string(body) != want {
		t.Fatalf("body %s err %v", body, err)
	}

	// Plain reports never carry the uploader, even when the caller passes one.
	body, _ = diagnosticsBody(reports[1:], &DiagnosticUploader{Kind: "member", Version: "0.8.6"})

	if want := `{"reports":[{"version":"0.14.9","code":"addon_action_failed","context":"minimap"}]}`; string(body) != want {
		t.Fatalf("plain body %s", body)
	}
}

func TestEightLargestReportsFitTheDetailLimit(t *testing.T) {
	var reports []DiagnosticReport

	for range 8 {
		reports = append(reports, DiagnosticReport{Version: "999.999.999", Code: "addon_action_failed", Context: "OnUpdate@ClientAdapter.lua:99999", Detail: maxDetail()})
	}

	body, err := diagnosticsBody(reports, &DiagnosticUploader{Kind: "officer", Version: "999.999.999"})

	if err != nil || len(body) > MaxDiagnosticBody || !strings.Contains(string(body), `"detail"`) {
		t.Fatalf("%d bytes, err %v", len(body), err)
	}
}

func TestADetailBodyOverTheLimitGoesOutAsPlainReports(t *testing.T) {
	big := maxDetail()

	for range 1000 {
		big.Stack = append(big.Stack, "ClientAdapter.lua:99999")
	}

	body, err := diagnosticsBody([]DiagnosticReport{{Version: "0.14.9", Code: "addon_action_failed", Context: "slash", Detail: big}}, &DiagnosticUploader{Kind: "member", Version: "0.8.6"})

	if want := `{"reports":[{"version":"0.14.9","code":"addon_action_failed","context":"slash"}]}`; err != nil || string(body) != want {
		t.Fatalf("%d bytes, err %v", len(body), err)
	}
}
