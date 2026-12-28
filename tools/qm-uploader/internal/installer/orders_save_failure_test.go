package installer

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/update"
)

// The server refuses the key while the private state cannot be written. The orders must leave the game all the same.
func TestARefusedKeyWithdrawsTheInboxWhenTheStateCannotBeSaved(t *testing.T) {
	p := newInboxPass(t)
	owner := inboxFileOf(p.clients[0], "owner")
	binding := bindingOf(t, p.i)
	if inboxPayload(t, owner) == "" {
		t.Fatal("no orders in the game before the refusal")
	}
	p.s.edit(func(s *orderServer) {
		s.reply = func(string, string, []byte, int) (int, string, bool) {
			// The state was loaded before this request. A folder with a file in it now blocks its replacement.
			state := filepath.Join(p.i.Store.Dir, "installer-orders.json")
			_ = os.Remove(state)
			_ = os.MkdirAll(filepath.Join(state, "block"), 0o700)
			// A folder in place of the cache of another account makes a part of the withdrawal fail too.
			_ = os.MkdirAll(inboxFileOf(p.clients[0], "sibling"), 0o700)
			return http.StatusUnauthorized, `{"error":"unauthorized"}`, true
		}
	})
	p.w.nextRefresh = time.Time{}

	err := watch(p.i, p.w, p.now)

	requireWithdrawnMarker(t, owner, binding.Epoch, "after a state write that failed")
	var write *os.LinkError
	if !errors.As(err, &write) || !errors.Is(err, update.ErrUnsafeInbox) {
		t.Fatalf("want the state write failure and the withdrawal failure, got %v", err)
	}
}
