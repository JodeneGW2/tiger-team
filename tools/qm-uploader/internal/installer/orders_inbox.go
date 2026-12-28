package installer

import (
	"errors"
	"path/filepath"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/lua"
	"tigerteam.gg/qm-uploader/internal/orders"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

// inboxEvidence records what this pass read from stable saves.
type inboxEvidence struct {
	// installs is the count of the saves of each install id across every
	// selected client, or nil when the pass could not count.
	installs map[string]int
	// locations records the current save path of each install. A path is
	// usable only when the install count is one.
	locations map[string]string
	// pairings records the binding ID of an opted-in save, by save path.
	pairings map[string]string
	// characters is the roster character that each save names now, by save path,
	// for a save that is read and has a current identity.
	characters map[string]string
}

// evidence reads what the saves say now. It runs on every pass, also while the
// order pass waits for a retry time, because a copy or a changed character is
// a fact of the files and needs no answer of the server.
func (w *watcher) evidence(stable map[string]config.FileSignature, now time.Time) inboxEvidence {
	installs, proved := w.installCounts(stable)
	if !proved {
		return inboxEvidence{}
	}
	ev := inboxEvidence{installs: installs, locations: map[string]string{}, pairings: map[string]string{}, characters: map[string]string{}}
	for path, read := range w.installSeen {
		outbox := read.outbox
		if outbox.InstallID != "" {
			ev.locations[outbox.InstallID] = path
		}
		if read.err == nil && outbox.OptIn {
			ev.pairings[path] = outbox.BindingID
		}
		if outbox.Identity != nil && outbox.Identity.Current(now) {
			ev.characters[path] = outbox.Identity.Name
		}
	}
	return ev
}

// moved reports whether the bound save of an automatic binding names another
// character than the binding was proved for, or none. The question about the
// new character is for the server. Until it answers, the binding is not
// trusted with an inbox.
func (ev inboxEvidence) moved(state *config.OrdersState, clients []string) bool {
	binding := state.Binding
	if ev.installs == nil || binding == nil || !binding.Auto || binding.Character == "" {
		return false
	}
	for _, client := range clients {
		save := filepath.Join(client, "WTF", "Account", binding.AccountID, "SavedVariables", wow.AddonName+".lua")
		if state.Installs[save] != binding.InstallID {
			continue
		}
		return !strings.EqualFold(ev.characters[save], binding.Character)
	}
	return false
}

// publishInbox is the one gate of the inbox of the current binding. It looks at
// the current evidence of the files, never at a cached proof alone, and it
// decides one of three things.
//
//   - Publish: the binding is valid, the key works, one client holds the save
//     that the last read proved, no other save of any client holds its install,
//     and the member's authority over the character is not in question. The
//     results document goes into the inbox of that account, and the cache of
//     every other account that names the install of the binding is emptied.
//   - Hold: the only doubt is a question to the server that has no answer yet
//     (state.OwnerPending). The inbox stays as it is. Nothing is added to it.
//   - Clear: anything else. The cache of the install of the binding, and of each
//     install that ended, is emptied, so an old document cannot reach the game.
//     That covers no binding, a binding of another key, a suspended key, a save
//     that is not proved or that changed, a copy of the save and a changed
//     character, also while the order pass waits for a retry time.
//
// The state is not changed. The inbox is a cache. It holds the same text as
// `orders export-string` and never the outbox, so the game can overwrite it with
// an older copy and nothing is lost: every pass compares the file with the
// document of the private state and writes it again when they differ. It runs
// under the installer lock of the caller, and the write itself runs under the
// lock of the client, which also merges the helper file of the add-on.
func publishInbox(state *config.OrdersState, clients []string, ev inboxEvidence) error {
	binding := state.Binding
	withdrawal := withdrawalOf(state)
	facts := inboxFacts{moved: ev.moved(state, clients)}
	client := ""
	if bindingCurrent(state) {
		proofPath := ev.locations[binding.InstallID]
		var proved bool
		client, proved = boundClient(state, binding, clients, proofPath)
		facts.proved, facts.installs, facts.pairing = proved, ev.installs[binding.InstallID], ev.pairings[proofPath]
	}
	switch decideInbox(state, facts) {
	case inboxHold:
		return nil
	case inboxClear:
		// The destination is not proved yet, or it is not one client, or a copy or
		// a changed character put it in doubt, or there is no binding. An earlier
		// cache, of an older binding, must not stay while the new one waits. The
		// withdrawal names only bindings that ended, and the cache of the install
		// of the binding is emptied without a marker: the binding itself did not
		// end.
		return clearInboxes(clients, "", "", withdrawal)
	}
	cache := map[string]any{"payload": resultsDocument(*state, binding)}
	if binding.Epoch > 0 {
		// The epoch of the binding is the order of the installer. The addon takes it
		// over from a binding that a paste started with the time of the paste.
		cache["binding_epoch"] = binding.Epoch
	}
	if binding.Auto {
		cache["pairing"] = pairingLine(binding.InstallID, binding.BindingID)
		if binding.Epoch > 0 {
			cache["pairing_epoch"] = binding.Epoch
		}
	}
	data, err := lua.Marshal(update.InboxGlobal, cache)
	if err != nil {
		return err
	}
	_, err = update.WriteInbox(client, binding.AccountID, data, withdrawal)
	return errors.Join(err, clearInboxes(clients, client, binding.AccountID, withdrawal))
}

// withdrawalOf is what the state has ended. A named withdrawal is scoped: the
// helper file names each install with its epoch, and only a cache that names one
// of them, or the install of the current binding, is changed. The installer
// cannot name the installs when it lost its state ("*"), or when the state is
// from before it recorded them. Once an install is known, the old wildcard
// stays in the helper at its original epoch and cache changes are scoped.
func withdrawalOf(state *config.OrdersState) update.Withdrawal {
	w := update.Withdrawal{Installs: state.Ended, Scoped: true}
	if len(state.Ended) == 0 {
		w.Epoch = state.Withdrawn
	} else if len(state.Ended) == 1 && state.Binding == nil {
		w.Epoch = state.Ended[update.AnyInstall]
	}
	if binding := state.Binding; binding != nil && orders.ValidInstallID(binding.InstallID) {
		w.Bound = binding.InstallID
	}
	return w
}

// clearAllInboxes empties every inbox cache of the selected clients. With a
// withdrawn epoch above zero the caches carry the withdrawal marker. The caller
// holds the installer lock. With no client there is no cache to empty.
func (i *Installer) clearAllInboxes(saved config.InstallerConfig, withdrawal update.Withdrawal) error {
	clients, err := i.selectedClients(saved)
	if err != nil {
		return nil
	}
	return clearInboxes(clients, "", "", withdrawal)
}

// clearInboxes empties the caches of every client, except the cache of the one
// account in the one client that is named.
func clearInboxes(clients []string, keepClient, keepAccount string, withdrawal update.Withdrawal) error {
	var err error
	for _, client := range clients {
		keep := ""
		if client == keepClient {
			keep = keepAccount
		}
		err = errors.Join(err, update.ClearInbox(client, keep, withdrawal))
	}
	return err
}

// boundClient is the one client that holds the save of the bound account. The
// save must be one that the last read proved to carry the install and the
// epoch of the binding. No client, or more than one, gets nothing.
func boundClient(state *config.OrdersState, binding *config.Binding, clients []string, proofPath string) (string, bool) {
	var found []string
	for _, client := range clients {
		save := filepath.Join(client, "WTF", "Account", binding.AccountID, "SavedVariables", wow.AddonName+".lua")
		if state.Installs[save] != binding.InstallID {
			continue
		}
		stamp, ok := sourceSignature(save)
		proof, proved := state.Sources[save]
		if save != proofPath || !ok || !proved || stamp != proof {
			return "", false
		}
		found = append(found, client)
	}
	if len(found) != 1 {
		return "", false
	}
	return found[0], true
}
