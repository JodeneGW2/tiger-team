package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"

	"tigerteam.gg/qm-uploader/internal/calendar"
)

// The calendar routes of the Worker. The paths are fixed here and never come from a saved file or a reply.
const (
	calendarPath       = "/api/addon/calendar"
	calendarActionPath = "/api/addon/calendar/action"
)

// CalendarRefusal is a body that the server refused as not valid (400). The installer never sends a command like it again.
type CalendarRefusal struct{ Reason string }

func (r *CalendarRefusal) Error() string {
	return "the server refused the calendar command: " + r.Reason
}

// Calendar reads the calendar snapshot of the member. The caller checks the reply (package calendar).
func (c *Client) Calendar(ctx context.Context) (json.RawMessage, error) {
	return c.getDocument(ctx, calendarPath, "the server sent an empty calendar reply")
}

// CalendarAction makes one attempt of one command. The caller owns the retry time. The server records the first
// outcome under the command id, so a retry of a lost reply returns the first result.
func (c *Client) CalendarAction(ctx context.Context, body []byte) (calendar.Reply, error) {
	status, data, retry, err := c.postOnce(ctx, calendarActionPath, body)
	if err != nil {
		return calendar.Reply{}, err
	}
	if status >= 200 && status < 300 {
		parsed, err := calendar.ParseReply(data)
		if err == nil {
			c.forget(calendarPath)
		}
		return parsed, err
	}
	var wire struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(data, &wire)
	if status == http.StatusBadRequest && wire.Error == "bad_request" {
		return calendar.Reply{}, &CalendarRefusal{Reason: "bad_request"}
	}
	return calendar.Reply{}, fmt.Errorf("calendar action: %w", &Error{Status: status, Code: wire.Error, RetryAfter: retry})
}
