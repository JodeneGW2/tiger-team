package api

import (
	"compress/gzip"
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

func TestSyncGearPostsToTheGearRouteWithGzipAndChecksTheReply(t *testing.T) {
	var path string
	var zipped bool
	reply := `{"results":[{"index":0,"status":"applied","reason":""}]}`
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		if r.Header.Get("Content-Encoding") == "gzip" {
			gr, err := gzip.NewReader(r.Body)
			if err != nil {
				t.Fatalf("gzip reader: %v", err)
			}
			defer gr.Close()
			var body RowsRequest
			if err := json.NewDecoder(gr).Decode(&body); err != nil || len(body.Observations) != 1 {
				t.Fatalf("decode gzipped gear: %v %v", body, err)
			}
			zipped = true
		}
		_, _ = w.Write([]byte(reply))
	}))
	c.Attempts = 1
	big := json.RawMessage(`{"pad":"` + strings.Repeat("a", 2048) + `"}`)

	got, err := c.SyncGear(context.Background(), RowsRequest{Observations: []json.RawMessage{big}})
	if err != nil || len(got.Results) != 1 || path != "/api/addon/gear/sync" || !zipped {
		t.Fatalf("gear sync: %+v %v path %q gzip %t", got, err, path, zipped)
	}

	for name, body := range map[string]string{
		"count":  `{"results":[]}`,
		"index":  `{"results":[{"index":3,"status":"applied","reason":""}]}`,
		"status": `{"results":[{"index":0,"status":"maybe","reason":""}]}`,
		"reason": `{"results":[{"index":0,"status":"rejected","reason":"nope"}]}`,
	} {
		reply = body
		if _, err := c.SyncGear(context.Background(), RowsRequest{Observations: []json.RawMessage{big}}); err == nil {
			t.Fatalf("%s: a bad reply was accepted", name)
		}
	}
}

func TestSyncGearRefusesARequestOverItsLimits(t *testing.T) {
	c := newClient(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("a request over the limit was sent") }))
	row := json.RawMessage(`{"a":1}`)
	if _, err := c.SyncGear(context.Background(), RowsRequest{}); err == nil {
		t.Fatal("an empty request was sent")
	}
	if _, err := c.SyncGear(context.Background(), RowsRequest{Observations: make([]json.RawMessage, MaxGearObservations+1)}); err == nil {
		t.Fatal("too many rows were sent")
	}
	huge := json.RawMessage(`{"pad":"` + strings.Repeat("a", MaxGearBody) + `"}`)
	if _, err := c.SyncGear(context.Background(), RowsRequest{Observations: []json.RawMessage{row, huge}}); err == nil {
		t.Fatal("a body over the limit was sent")
	}
}
