package config

import (
	"errors"
	"fmt"
	"os"
	"time"

	"tigerteam.gg/qm-uploader/internal/orders"
)

const ordersStateName = "installer-orders.json"

// Binding is the one account save that the member bound for the work order
// import, with the epoch that the save must carry. A binding of another member
// key, account or install is not the current binding.
type Binding struct {
	InstallID string `json:"install_id"`
	// AccountID is the account folder of the bound save.
	AccountID string `json:"account_id"`
	// KeyID is the id of the member update key that the binding was made with.
	KeyID string `json:"key_id"`
	// BindingID is 32 lowercase hexadecimal characters.
	BindingID string `json:"binding_id"`
	// Epoch orders the bindings of one member in time: the Unix second that
	// the binding was made, and never less than the epoch of the binding it
	// replaced. The inbox hands it to the addon with an automatic pairing, so an
	// older copy of the inbox cannot bring an earlier binding back. A binding
	// from before this field has none until the watcher gives it one.
	Epoch int64 `json:"epoch,omitempty"`
	// Auto marks a binding that the installer made itself: the server proved
	// that Character belongs to the member, and the account save recorded that
	// character in the guild roster. A binding of the bind command has neither.
	Auto      bool   `json:"auto,omitempty"`
	Character string `json:"character,omitempty"`
}

// OrdersState is what the installer knows about the work orders of one member
// key. It holds the member's own orders, so it stays in the private config
// folder and never goes into a file that the game loads for every account.
type OrdersState struct {
	Version int    `json:"version"`
	KeyID   string `json:"key_id,omitempty"`
	// Binding is the account that the member bound. Without it nothing is read
	// or sent.
	Binding *Binding `json:"binding,omitempty"`
	// EpochFloor is the highest epoch that this member ever got. A new epoch is
	// always above it, also after the binding ended, after a change of member key,
	// in the same second, and when the clock of the PC went back. It is never
	// lowered, so the addon can refuse an older pairing and still accept the next.
	EpochFloor int64 `json:"epoch_floor,omitempty"`
	// Withdrawn is the highest epoch of a binding that ended. The inbox hands it
	// to the addon, which then drops the private orders of every binding up to
	// it. A binding that starts later has a higher epoch, so it is never dropped.
	Withdrawn int64 `json:"withdrawn_epoch,omitempty"`
	// Ended is the withdrawn epoch of each install that had a binding, and of "*"
	// when the state was lost. It holds ids and epochs only, never an order, a key
	// or a name, so it stays after forget with the epoch floor. The installer
	// writes it to the helper of the inbox add-on, which the game never saves.
	Ended map[string]int64 `json:"ended,omitempty"`
	// OwnerPending is set while the member's authority over the bound character
	// is not proved: the server could not answer the ownership question of an
	// automatic binding, or the saved character no longer matches. It is a fact
	// about the binding and not about request timing, so it is saved, survives a
	// restart and a copy that comes and goes, and clears only on an answer of the
	// server or when the binding ends. While it is set nothing is sent and no
	// inbox is written.
	OwnerPending bool `json:"owner_pending,omitempty"`
	// Sources is the signature of each saved file that was read for its outbox.
	Sources map[string]FileSignature `json:"sources"`
	// Installs is the install ID of each saved file at its last read.
	Installs map[string]string `json:"installs"`
	// Queued is the command id of each saved file at its last read. A receipt
	// of an id that a save still lists is kept, so it cannot be sent again.
	Queued map[string][]string `json:"queued"`
	// Receipts is keyed by orders.Key.
	Receipts map[string]orders.Receipt `json:"receipts"`
	// SnapshotRevision is the revision of the last snapshot that was read. It
	// only grows, also across bindings and key changes, and it is saved, so a
	// restart or a clock that went back never gives the addon an older snapshot
	// with a newer number.
	SnapshotRevision int64            `json:"snapshot_revision,omitempty"`
	Snapshot         *orders.Snapshot `json:"snapshot,omitempty"`
	RetryAt          time.Time        `json:"retry_at,omitzero"`
	Failures         int              `json:"failures,omitempty"`
	Suspended        bool             `json:"suspended,omitempty"`
	LastError        string           `json:"last_error,omitempty"`
}

// NewOrdersState is the empty state of one member key.
func NewOrdersState(keyID string) OrdersState {
	return OrdersState{
		Version: orders.Version, KeyID: keyID,
		Sources: map[string]FileSignature{}, Installs: map[string]string{},
		Queued: map[string][]string{}, Receipts: map[string]orders.Receipt{},
	}
}

// ErrOrdersState is a private state file that cannot be used. The installer
// then sends nothing: an unknown or damaged file could hold the receipts that
// keep a settled command from being sent again.
var ErrOrdersState = errors.New("the work order state file cannot be used")

// LoadOrdersState reads the private state. A missing file is an empty state.
func (s *Store) LoadOrdersState() (OrdersState, error) {
	var state OrdersState
	err := s.readJSON(ordersStateName, &state)
	if errors.Is(err, os.ErrNotExist) {
		return NewOrdersState(""), nil
	}
	if err != nil {
		return OrdersState{}, fmt.Errorf("%w: %w", ErrOrdersState, err)
	}
	if state.Version != orders.Version {
		return OrdersState{}, fmt.Errorf("%w: version %d", ErrOrdersState, state.Version)
	}
	if state.Sources == nil {
		state.Sources = map[string]FileSignature{}
	}
	if state.Installs == nil {
		state.Installs = map[string]string{}
	}
	if state.Queued == nil {
		state.Queued = map[string][]string{}
	}
	if state.Receipts == nil {
		state.Receipts = map[string]orders.Receipt{}
	}
	return state, nil
}

// SaveOrdersState writes the private state with mode 0600 and one rename.
func (s *Store) SaveOrdersState(state OrdersState) error {
	return s.writeJSON(ordersStateName, state)
}

// DeleteOrdersState removes the private state. A missing file is not an error.
func (s *Store) DeleteOrdersState() error {
	return s.remove(ordersStateName)
}
