package api

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func calendarClient(t *testing.T, handler http.HandlerFunc) *Client {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	client, err := New(server.URL, "key", "test")
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func TestCalendarActionSendsTheBodyOnceToTheFixedPath(t *testing.T) {
	var path, method, body string
	client := calendarClient(t, func(w http.ResponseWriter, r *http.Request) {
		path, method = r.URL.Path, r.Method
		raw, _ := io.ReadAll(r.Body)
		body = string(raw)
		_, _ = io.WriteString(w, `{"outcome":"applied","reason":"","message":"Done.","event_id":"","result":"edited"}`)
	})
	reply, err := client.CalendarAction(context.Background(), []byte(`{"command_id":"cmd-1-aaaaaa"}`))
	if err != nil || reply.Result != "edited" || path != "/api/addon/calendar/action" || method != http.MethodPost || body != `{"command_id":"cmd-1-aaaaaa"}` {
		t.Fatalf("%+v %v %s %s %s", reply, err, method, path, body)
	}
}

func TestCalendarActionTellsARefusedBodyFromAFailure(t *testing.T) {
	for status, check := range map[int]func(error) bool{
		http.StatusBadRequest: func(err error) bool {
			var refusal *CalendarRefusal
			return errors.As(err, &refusal) && refusal.Reason == "bad_request"
		},
		http.StatusUnauthorized: func(err error) bool {
			var failure *Error
			return errors.As(err, &failure) && failure.Status == 401 && IsRevoked(err)
		},
		http.StatusTooManyRequests: func(err error) bool {
			var failure *Error
			return errors.As(err, &failure) && failure.Retryable() && failure.RetryAfter.Seconds() == 9
		},
		http.StatusServiceUnavailable: func(err error) bool {
			var failure *Error
			return errors.As(err, &failure) && failure.Retryable()
		},
	} {
		client := calendarClient(t, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Retry-After", "9")
			w.WriteHeader(status)
			_, _ = io.WriteString(w, `{"error":"bad_request"}`)
		})
		if _, err := client.CalendarAction(context.Background(), []byte(`{}`)); err == nil || !check(err) {
			t.Errorf("status %d: %v", status, err)
		}
	}
}

func TestCalendarActionRefusesAReplyThatIsNotTheContract(t *testing.T) {
	client := calendarClient(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"outcome":"applied","message":"a | b"}`)
	})
	if _, err := client.CalendarAction(context.Background(), []byte(`{}`)); err == nil {
		t.Fatal("a message with a single pipe was accepted")
	}
}

func TestCalendarReadsTheSnapshotFromTheFixedPath(t *testing.T) {
	var path string
	client := calendarClient(t, func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		_, _ = io.WriteString(w, `{"schema":1}`)
	})
	raw, err := client.Calendar(context.Background())
	if err != nil || string(raw) != `{"schema":1}` || path != "/api/addon/calendar" {
		t.Fatalf("%s %v %s", raw, err, path)
	}
}
