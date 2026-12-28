package installer

import (
	"time"

	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/orders"
)

// The decisions about the binding of one member key live here, as functions of
// the private state and of the evidence of the files. They do no IO and they
// change nothing. The sender, the reader of the saves, the question about the
// character and the writer of the inbox each ask them, so no part of the
// installer reads the binding, the suspension, the pending question or the
// evidence of a save in its own way. The callers gather the evidence first.

// bindingCurrent reports whether the state holds a binding of the current
// member key with ids that can go on the wire.
func bindingCurrent(state *config.OrdersState) bool {
	binding := state.Binding
	return binding != nil && binding.KeyID == state.KeyID
}

// mayRequest reports whether the pass may send commands and read the lists. It
// needs a binding of the current key, a key that works, no wait for a retry
// time, and the proof of the server that the member owns the bound character.
func mayRequest(state *config.OrdersState, now time.Time) bool {
	return !state.Suspended && !now.Before(state.RetryAt) && bindingCurrent(state) && !state.OwnerPending
}

// mayAutoBind reports whether the pass may ask the server about the characters
// of the saves. A binding of the bind command is never touched.
func mayAutoBind(state *config.OrdersState, now time.Time) bool {
	if state.Suspended || now.Before(state.RetryAt) {
		return false
	}
	binding := state.Binding
	return binding == nil || binding.KeyID != state.KeyID || binding.Auto
}

// saveRole is what one save is to the binding.
type saveRole int

const (
	// saveCopied is a save whose install another save of any client repeats. It
	// is never read as the bound account and its last known commands stay.
	saveCopied saveRole = iota
	// saveBound is the one physical save of the bound account, at the epoch of
	// the binding. Its commands are queued.
	saveBound
	// saveAwaitsPairing is the account of an automatic binding that has not
	// imported the epoch yet. Nothing of it is sent, and the inbox can hand it
	// the pairing.
	saveAwaitsPairing
	// saveForeign is any other save. Nothing of it is queued.
	saveForeign
)

// classifySave decides what a save is to the current binding. installs is the
// count of the saves that hold the install id of the outbox.
func classifySave(state *config.OrdersState, path string, outbox orders.Outbox, installs int) saveRole {
	if installs > 1 {
		return saveCopied
	}
	sole := accountOfSave(path) == state.Binding.AccountID
	switch {
	case sole && boundTo(state, outbox):
		return saveBound
	case sole && awaitsPairing(state, path, outbox):
		return saveAwaitsPairing
	}
	return saveForeign
}

// inboxVerdict is the one decision about the inbox of the current binding.
type inboxVerdict int

const (
	// inboxClear empties the cache of the install of the binding and of each
	// install that ended, so an old document cannot reach the game.
	inboxClear inboxVerdict = iota
	// inboxHold keeps the inbox as it is. The only doubt is a question to the
	// server that has no answer yet.
	inboxHold
	// inboxPublish writes the results document into the inbox of the account.
	inboxPublish
)

// inboxFacts is the evidence of the files for the decision about the inbox.
type inboxFacts struct {
	// installs is the count of the saves that hold the install of the binding,
	// across every selected client. Zero means none, or that the pass could not
	// count.
	installs int
	// proved reports that exactly one client holds the save that the last read
	// proved to carry the install and the epoch of the binding, and that the
	// file is the one that was proved.
	proved bool
	// pairing is the binding id that the opted-in save carries, or "".
	pairing string
	// moved reports that the bound save of an automatic binding names another
	// character than the binding was proved for.
	moved bool
}

// decideInbox looks at the state and the evidence of now, never at a cached
// proof alone. See publishInbox for what each verdict means.
func decideInbox(state *config.OrdersState, facts inboxFacts) inboxVerdict {
	binding := state.Binding
	if state.Suspended || !bindingCurrent(state) ||
		!orders.ValidInstallID(binding.InstallID) || !wireBindingID.MatchString(binding.BindingID) {
		return inboxClear
	}
	if !facts.proved || facts.installs != 1 || (!binding.Auto && facts.pairing != binding.BindingID) || facts.moved {
		return inboxClear
	}
	if state.OwnerPending {
		return inboxHold
	}
	return inboxPublish
}
