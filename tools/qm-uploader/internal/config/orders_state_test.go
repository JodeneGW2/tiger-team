package config

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/orders"
)

func ordersStore(t *testing.T) *Store {
	t.Helper()
	s, err := Open(filepath.Join(t.TempDir(), "qm"))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestOrdersStateIsEmptyUntilItIsSaved(t *testing.T) {
	s := ordersStore(t)
	state, err := s.LoadOrdersState()
	if err != nil || state.Version != orders.Version || state.KeyID != "" || len(state.Receipts) != 0 || state.Snapshot != nil {
		t.Fatalf("state %+v err %v", state, err)
	}
}

func TestOrdersStateRoundTripsAndStaysPrivate(t *testing.T) {
	s := ordersStore(t)
	if err := s.SaveInstaller(InstallerConfig{UpdateKey: "secret-token"}); err != nil {
		t.Fatal(err)
	}
	state := NewOrdersState("key-id")
	state.Installs["/save"] = "valid-install-owner"
	state.Queued["/save"] = []string{"cmd-claim-0001"}
	state.Receipts[orders.Key("valid-install-owner", "cmd-claim-0001")] = orders.Receipt{
		Op: "claim", Outcome: orders.Applied, OrderID: "wo_0123456789abcdef0123456789abcdef",
		Attempts: 1, At: time.Unix(1795651200, 0).UTC(),
	}
	note := "for sunday"
	state.Snapshot = &orders.Snapshot{
		Available:   []orders.Order{{ID: "wo_0123456789abcdef0123456789abcdef", Note: &note}},
		RefreshedAt: time.Unix(1795651200, 0).UTC(), MaxAgeSeconds: 1800,
	}
	state.RetryAt = time.Unix(1795651260, 0).UTC()
	state.Failures, state.LastError = 2, "too_many_requests"
	if err := s.SaveOrdersState(state); err != nil {
		t.Fatal(err)
	}
	got, err := s.LoadOrdersState()
	if err != nil {
		t.Fatal(err)
	}
	if got.KeyID != "key-id" || len(got.Receipts) != 1 || got.Snapshot == nil || len(got.Snapshot.Available) != 1 ||
		!got.RetryAt.Equal(state.RetryAt) || got.Failures != 2 || got.LastError != "too_many_requests" ||
		got.Receipts[orders.Key("valid-install-owner", "cmd-claim-0001")].Outcome != orders.Applied {
		t.Fatalf("state %+v", got)
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(filepath.Join(s.Dir, ordersStateName))
		if err != nil || info.Mode().Perm() != 0o600 {
			t.Fatalf("the state file is missing or readable by others: %v %v", info, err)
		}
	}
	data, err := os.ReadFile(filepath.Join(s.Dir, ordersStateName))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "secret-token") || strings.Contains(string(data), "update_key") {
		t.Fatalf("the state file holds a key: %s", data)
	}
}

func TestOrdersStateRefusesAFileItCannotTrust(t *testing.T) {
	s := ordersStore(t)
	path := filepath.Join(s.Dir, ordersStateName)
	for name, content := range map[string]string{
		"damaged":  "{",
		"version":  `{"version":99,"receipts":{}}`,
		"not json": "orders",
	} {
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		state, err := s.LoadOrdersState()
		if !errors.Is(err, ErrOrdersState) || state.Receipts != nil {
			t.Fatalf("%s: state %+v err %v", name, state, err)
		}
	}
	if err := os.WriteFile(path, []byte(`{"version":1,"receipts":null,"queued":null}`), 0o600); err != nil {
		t.Fatal(err)
	}
	state, err := s.LoadOrdersState()
	if err != nil || state.Receipts == nil || state.Queued == nil || state.Sources == nil || state.Installs == nil {
		t.Fatalf("a file without maps must load as empty maps: %+v %v", state, err)
	}
}

func TestOrdersStateDeleteIsSafeTwice(t *testing.T) {
	s := ordersStore(t)
	if err := s.SaveOrdersState(NewOrdersState("key-id")); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteOrdersState(); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteOrdersState(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(s.Dir, ordersStateName)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("the state file is still there: %v", err)
	}
}
