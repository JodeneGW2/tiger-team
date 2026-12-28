package installer

import (
	"fmt"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/calendar"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/orders"
)

func TestReceiptRetention(t *testing.T) {
	cal := config.NewCalendarState("key")
	work := config.NewOrdersState("key")
	cal.Queued[calInstall] = []string{"cmd-queued"}
	work.Queued["/save"] = []string{"cmd-queued"}
	work.Installs["/save"] = calInstall
	work.Queued["/other"] = []string{"cmd-other"}
	work.Installs["/other"] = "valid-install-other"

	at := time.Unix(1795651200, 0).UTC()
	add := func(install, id, outcome string, when time.Time) {
		cal.Receipts[calendar.Key(install, id)] = calendar.Receipt{Outcome: outcome, At: when}
		work.Receipts[orders.Key(install, id)] = orders.Receipt{Outcome: outcome, At: when}
	}
	for n := range 256 {
		add(calInstall, fmt.Sprintf("cmd-%04d", n), "applied", at)
	}
	pruneCalendarReceipts(&cal)
	pruneOrderReceipts(&work)
	if len(cal.Receipts) != 256 || len(work.Receipts) != 256 {
		t.Fatal("receipts at the limit must stay")
	}

	// The smaller key has a later local time at the same instant.
	add("valid-install-first", "cmd-last", "applied", at.In(time.FixedZone("east", 6*3600)))
	add(calInstall, "cmd-0256", "applied", at)
	older := at.Add(-time.Hour)
	add(calInstall, "cmd-other", "applied", older)
	add(calInstall, "cmd-open", "", older)
	add(calInstall, "cmd-queued", "applied", older)
	add("valid-install-other", "cmd-queued", "applied", older)
	add(calInstall, "cmd-z", "refused", older)

	pruneCalendarReceipts(&cal)
	pruneOrderReceipts(&work)
	for _, tc := range []struct {
		install, id      string
		calendar, orders bool
	}{
		{calInstall, "cmd-open", true, true},
		{calInstall, "cmd-other", false, true},
		{"valid-install-first", "cmd-last", false, false},
		{calInstall, "cmd-queued", true, true},
		{"valid-install-other", "cmd-queued", false, true},
		{calInstall, "cmd-z", false, false},
		{calInstall, "cmd-0000", false, false},
		{calInstall, "cmd-0001", true, true},
	} {
		_, c := cal.Receipts[calendar.Key(tc.install, tc.id)]
		_, w := work.Receipts[orders.Key(tc.install, tc.id)]
		if c != tc.calendar || w != tc.orders {
			t.Errorf("%s %s retained calendar=%t orders=%t, want %t %t", tc.install, tc.id, c, w, tc.calendar, tc.orders)
		}
	}
	if len(cal.Receipts) != 258 || len(work.Receipts) != 260 {
		t.Fatalf("unexpected receipt counts calendar=%d orders=%d", len(cal.Receipts), len(work.Receipts))
	}
}
