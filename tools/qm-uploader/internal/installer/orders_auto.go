package installer

import (
	"context"
	"errors"
	"maps"
	"strings"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/orders"
)

var errUnstableOrderIdentity = errors.New("work order account saves are not ready to verify")

const (
	// maxIdentityCandidates is the most accounts that one pass can ask about. A
	// member with more accounts that name a guild character binds by hand.
	maxIdentityCandidates = 8
	// identityAnswerAge is how long an answer of the server about a character
	// is used again, whether the member owns it or not. The memory is not
	// saved: a restart asks once.
	identityAnswerAge = 30 * time.Minute
)

// identityAnswer is what the server said about one character.
type identityAnswer struct {
	owned bool
	at    time.Time
}

// startBinding makes binding the current binding. Every open attempt and every
// queued command of the old binding ends as unconfirmed, and a save sends
// nothing until it carries the new epoch.
func startBinding(state *config.OrdersState, binding *config.Binding, now time.Time) {
	endBinding(state, "binding_changed", now)
	binding.Epoch = nextEpoch(state, now)
	state.Binding = binding
}

// nextEpoch gives the next binding epoch: the Unix second, and always above
// every epoch of this member that was given before. The floor is saved with the
// state, so the order holds for two bindings in one second, for a clock that
// went back, and after the binding ended or the member key changed.
func nextEpoch(state *config.OrdersState, now time.Time) int64 {
	floor := max(state.EpochFloor, state.Withdrawn)
	if binding := state.Binding; binding != nil {
		floor = max(floor, binding.Epoch)
	}
	state.EpochFloor = max(now.Unix(), floor+1, 1)
	return state.EpochFloor
}

// ensureBindingEpoch gives a binding from before the epoch field its epoch, and
// raises the floor to the epoch that a binding has. It reports whether it
// changed the state.
func ensureBindingEpoch(state *config.OrdersState, now time.Time) bool {
	binding := state.Binding
	if binding == nil {
		return false
	}
	if binding.Epoch > 0 {
		if state.EpochFloor >= binding.Epoch {
			return false
		}
		state.EpochFloor = binding.Epoch
		return true
	}
	binding.Epoch = nextEpoch(state, now)
	return true
}

// endBinding drops the binding with the same settlement as a new one. The epoch
// of the binding stays as the highest withdrawn epoch: the inbox names it, and
// the addon drops the private orders of a binding up to it.
func endBinding(state *config.OrdersState, reason string, now time.Time) {
	if binding := state.Binding; binding != nil {
		withdrawn := max(state.Withdrawn, state.EpochFloor, binding.Epoch)
		if withdrawn == 0 {
			withdrawn = max(now.Unix(), 1)
		}
		state.Withdrawn, state.EpochFloor = withdrawn, max(state.EpochFloor, withdrawn)
		if orders.ValidInstallID(binding.InstallID) {
			if state.Ended == nil {
				state.Ended = map[string]int64{}
			}
			state.Ended[binding.InstallID] = withdrawn
		}
	}
	settleOrdersState(state, reason, now)
	// Every save is read again under the next binding: its install and its
	// epoch decide what it is, and the saves may not change.
	state.Sources = map[string]config.FileSignature{}
	state.Installs = map[string]string{}
	state.Queued = map[string][]string{}
	state.Binding, state.OwnerPending = nil, false
}

// revokeOrders ends the binding because the server refused the key. The pass
// stays suspended until a new key replaces this one.
func revokeOrders(state *config.OrdersState, now time.Time) {
	endBinding(state, "key_revoked", now)
	state.Suspended, state.LastError = true, "unauthorized"
}

// awaitsPairing reports whether the save is the account of an automatic
// binding that has not imported the current epoch yet. The installer sends
// nothing of it, and the inbox can still hand it the pairing.
func awaitsPairing(state *config.OrdersState, path string, outbox orders.Outbox) bool {
	binding := state.Binding
	return binding != nil && binding.Auto && binding.KeyID == state.KeyID &&
		outbox.InstallID == binding.InstallID && accountOfSave(path) == binding.AccountID
}

// identityCandidate is one account save that names a guild character.
type identityCandidate struct {
	path     string
	account  string
	install  string
	identity orders.Identity
}

func (c identityCandidate) memory() string {
	return c.account + "\t" + c.install + "\t" + strings.ToLower(c.identity.Name)
}

// autoBind keeps the automatic binding of the member. With no binding it binds
// the one account whose stable save names a current guild character that the
// server proves to be the member's. With an automatic binding it asks again
// when the bound save names another character, and drops the binding when the
// server does not accept that character. A binding of the bind command is
// never touched. It reports whether it changed the state.
func (i *Installer) autoBind(ctx context.Context, c *api.Client, w *watcher, state *config.OrdersState, stable map[string]config.FileSignature, now time.Time, full bool) (bool, error) {
	if !mayAutoBind(state, now) {
		return false, nil
	}
	binding := state.Binding
	if w.identityKey != state.KeyID || w.identitySeen == nil || w.identityAnswers == nil {
		// What the server said belongs to one member key.
		w.identityKey = state.KeyID
		w.identitySeen, w.identityAnswers = map[string]config.FileSignature{}, map[string]identityAnswer{}
		w.identityRetry = false
	}
	if !full && !w.identityRetry && !state.OwnerPending && maps.Equal(w.identitySeen, w.previous) {
		return false, nil
	}
	saves, installs, ok := w.readIdentities(stable, now)
	if !ok {
		// A save that is not stable or not readable could be a copy of another.
		if binding != nil && binding.Auto {
			return false, errUnstableOrderIdentity
		}
		return false, nil
	}
	var changed bool
	var err error
	if binding != nil && binding.KeyID == state.KeyID {
		changed, err = i.recheckBinding(ctx, c, w, state, saves, installs, now, full)
	} else {
		changed, err = i.bootstrapBinding(ctx, c, w, state, saves, now)
	}
	// A question that failed stays open until it is answered: it is asked again
	// once its retry time is up, also when no save changed and no full pass is due.
	// The open question is state.OwnerPending, which the state saves, so a restart
	// or a copy that comes and goes does not forget it.
	w.identityRetry = err != nil || now.Before(state.RetryAt)
	if !w.identityRetry {
		w.identitySeen = stable
	}
	return changed, err
}

// readIdentities reads every save of the clients. It reports false when a save
// is not stable, is reached through a link, or cannot be read as it was
// sampled: the check for a repeated install id needs all of them. A save with
// no install id is not an account of the addon and is left out. A save whose
// outbox could not be read as a whole, for example a queue above the bound of
// the installer, stays: its install id and its character come before its
// queue, so the binding must not end because of the queue. A save whose
// install id another save repeats is no candidate. The count of each install id
// is returned too, so a binding can tell a copy from a change of character.
func (w *watcher) readIdentities(stable map[string]config.FileSignature, now time.Time) ([]identityCandidate, map[string]int, bool) {
	var saves []identityCandidate
	installs := map[string]int{}
	for _, path := range w.files {
		if _, exists := w.previous[path]; !exists {
			continue
		}
		stamp, ok := stable[path]
		if !ok || !plainSave(path) {
			return nil, nil, false
		}
		s, err := w.load(path, stamp, false)
		if err != nil {
			return nil, nil, false
		}
		outbox, err := s.read.outbox, s.read.err
		if err != nil && outbox.InstallID == "" {
			continue
		}
		installs[outbox.InstallID]++
		account := accountOfSave(path)
		if outbox.Identity == nil || !outbox.Identity.Current(now) || account == "" {
			continue
		}
		saves = append(saves, identityCandidate{path: path, account: account, install: outbox.InstallID, identity: *outbox.Identity})
	}
	kept := saves[:0]
	for _, save := range saves {
		if installs[save.install] == 1 {
			kept = append(kept, save)
		}
	}
	return kept, installs, true
}

// owns asks the server whether the member owns the character of one candidate,
// unless it answered that question lately. An owned character is remembered as
// well as a refused one, so a candidate that was counted once is counted again.
func (w *watcher) owns(ctx context.Context, c *api.Client, save identityCandidate, now time.Time) (bool, error) {
	if answer, known := w.identityAnswers[save.memory()]; known && now.Sub(answer.at) < identityAnswerAge {
		return answer.owned, nil
	}
	yes, err := c.OwnsCharacter(ctx, save.identity.Name)
	if err != nil {
		return false, err
	}
	w.identityAnswers[save.memory()] = identityAnswer{owned: yes, at: now}
	return yes, nil
}

// bootstrapBinding asks the server about each candidate and binds the one that
// the member owns. Every eligible candidate counts, also one that was asked
// about before. Two owned accounts, or more candidates than the bound, bind
// nothing.
func (i *Installer) bootstrapBinding(ctx context.Context, c *api.Client, w *watcher, state *config.OrdersState, saves []identityCandidate, now time.Time) (bool, error) {
	if len(saves) > maxIdentityCandidates {
		return false, nil
	}
	var owned []identityCandidate
	for _, save := range saves {
		started := time.Now()
		yes, err := w.owns(ctx, c, save, now)
		if err != nil {
			orderFailure(state, now.Add(time.Since(started)), err)
			return true, nil
		}
		if yes {
			owned = append(owned, save)
		}
	}
	if len(owned) != 1 {
		return false, nil
	}
	// An answer can be 30 minutes old, and a character can change its owner in
	// that time. A new binding needs the answer of the server now, for the target
	// and for every other candidate, so a moved character decides nothing.
	var target identityCandidate
	live := 0
	for _, save := range saves {
		yes := w.identityAnswers[save.memory()].owned
		if !w.identityAnswers[save.memory()].at.Equal(now) {
			started := time.Now()
			var err error
			if yes, err = c.OwnsCharacter(ctx, save.identity.Name); err != nil {
				orderFailure(state, now.Add(time.Since(started)), err)
				return true, nil
			}
			w.identityAnswers[save.memory()] = identityAnswer{owned: yes, at: now}
		}
		if yes {
			live++
			target = save
		}
	}
	if live != 1 {
		return false, nil
	}
	id, err := newBindingID()
	if err != nil {
		return false, err
	}
	startBinding(state, &config.Binding{
		InstallID: target.install, AccountID: target.account, KeyID: state.KeyID, BindingID: id,
		Auto: true, Character: target.identity.Name,
	}, now)
	state.LastError = ""
	return true, nil
}

// recheckBinding verifies a new character and refreshes ownership on full passes.
// An answer that failed sets state.OwnerPending and is asked again on any pass
// once the retry time is over, also after a restart. A copy of the bound save
// only suspends the binding: nothing about it is decided while the copy hides
// the save, the pairing and the open attempts stay, and a pending question stays
// pending. Only an answer of the server, or the end of the binding, clears it.
func (i *Installer) recheckBinding(ctx context.Context, c *api.Client, w *watcher, state *config.OrdersState, saves []identityCandidate, installs map[string]int, now time.Time, full bool) (bool, error) {
	binding := state.Binding
	if installs[binding.InstallID] > 1 {
		return false, nil
	}
	for _, save := range saves {
		if save.account != binding.AccountID || save.install != binding.InstallID {
			continue
		}
		if !full && !w.identityRetry && !state.OwnerPending && strings.EqualFold(save.identity.Name, binding.Character) {
			return false, nil
		}
		started := time.Now()
		yes, err := c.OwnsCharacter(ctx, save.identity.Name)
		if err != nil {
			orderFailure(state, now.Add(time.Since(started)), err)
			state.OwnerPending = true
			return true, nil
		}
		w.identityAnswers[save.memory()] = identityAnswer{owned: yes, at: now}
		if !yes {
			endBinding(state, "identity_changed", now)
			return true, nil
		}
		changed := binding.Character != save.identity.Name || state.OwnerPending
		binding.Character, state.OwnerPending = save.identity.Name, false
		return changed, nil
	}
	endBinding(state, "identity_changed", now)
	return true, nil
}
