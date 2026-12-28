package app

import (
	"context"
	"errors"
	"fmt"
	"time"

	"tigerteam.gg/qm-uploader/internal/api"
	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/diagnostics"
	"tigerteam.gg/qm-uploader/internal/syncer"
	"tigerteam.gg/qm-uploader/internal/update"
	"tigerteam.gg/qm-uploader/internal/wow"
)

const maxBackoff = 10 * time.Minute

type runState struct {
	prev      map[string]fileSig // signature at the last poll
	synced    map[string]fileSig // signature at the last good sync
	nextFull  time.Time          // when the next full refresh is due
	retryAt   time.Time
	failures  int
	updateErr error

	recap     syncer.Recap // follows the combat log; its errors go to the log file only
	recapErr  string       // the last error that the log file got, so one fault is not logged on each tick
	ledgerErr string       // the same for the loot lists file

	diag    diagnostics.Reporter // sends the addon's diagnostic reports after the sync
	diagErr string               // the same for the diagnostic reports

	client      *api.Client
	clientBase  string
	clientToken string
}

func (a *App) cachedClient(rs *runState, cfg config.Config) (*api.Client, error) {
	base := apiBase(cfg)
	if rs.client != nil && rs.clientBase == base && rs.clientToken == cfg.Token {
		return rs.client, nil
	}

	c, err := a.NewClientFor(cfg)
	if err != nil {
		return nil, err
	}

	if rs.client != nil && rs.client.HTTP != nil {
		rs.client.HTTP.CloseIdleConnections()
	}

	rs.client, rs.clientBase, rs.clientToken = c, base, cfg.Token
	return c, nil
}

// Run watches the SavedVariables files until ctx ends. It returns ErrRestart
// after the program replaced itself.
func (a *App) Run(ctx context.Context) error {
	poll, refresh := a.Poll, a.Refresh

	if poll <= 0 {
		poll = 3 * time.Second
	}

	if refresh <= 0 {
		refresh = 15 * time.Minute
	}

	update.CleanupOld(a.Exe)
	a.MigrateNames()

	rs := &runState{prev: map[string]fileSig{}, synced: map[string]fileSig{}, nextFull: a.now(), diag: diagnostics.Reporter{Dir: a.Store.Dir, File: diagnostics.SentFile}}
	ticker := time.NewTicker(poll)

	defer ticker.Stop()

	for {
		if err := a.tick(ctx, rs, refresh); errors.Is(err, ErrRestart) {
			return err
		}

		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		}
	}
}

func (a *App) tick(ctx context.Context, rs *runState, refresh time.Duration) error {
	now := a.now()
	full := !now.Before(rs.nextFull)

	cfg, err := a.Store.LoadConfig() // read each time: a new link replaces the token

	if err != nil {
		if full {
			a.recordError(errors.New("not linked: run qm-uploader to set up"))
			rs.nextFull = now.Add(refresh)
		}

		return nil
	}

	// The recap and the diagnostic reports are optional. They run when the tick ends, the recap first, so they
	// never hold back a loot upload, and their errors never reach the saved state or the retry timers. The
	// reports are set only after the sync and MarkSynced.
	var diagClient *api.Client
	var diagFiles []string

	defer func() {
		a.syncRecap(rs, cfg.WoWPath, now)

		if diagClient != nil {
			a.syncDiagnostics(ctx, rs, diagClient, diagFiles, now)
		}
	}()

	files := wow.SavedVariablesFiles(cfg.WoWPath)
	sigs := map[string]fileSig{}

	for _, f := range files {
		if sig, ok := sigOf(f); ok {
			sigs[f] = sig
		}
	}

	var changed []string

	for f, sig := range sigs {
		previous, seen := rs.prev[f]
		last, synced := rs.synced[f]
		if seen && sig == previous && (!synced || sig != last) {
			changed = append(changed, f)
		}
	}

	rs.prev = sigs

	if !full && (len(changed) == 0 || now.Before(rs.retryAt)) {
		return nil
	}

	c, err := a.cachedClient(rs, cfg)

	if err != nil {
		a.recordError(err)
		rs.nextFull = now.Add(refresh)

		return nil
	}

	if full {
		restart, updateErr := a.CheckUpdates(ctx, c, cfg)

		rs.updateErr = updateErr
		if updateErr != nil {
			a.recordError(updateErr)
		}

		if restart {
			return ErrRestart
		}

		changed = changed[:0]

		for f := range sigs {
			changed = append(changed, f)
		}
	}

	sent, syncedFiles, err := a.syncFiles(ctx, c, cfg, changed)

	if full {
		a.syncLedger(ctx, rs, c, cfg.WoWPath, now)
	}

	for _, f := range syncedFiles {
		rs.synced[f] = sigs[f]
	}

	switch {
	case err == nil:
		a.MarkSynced(sent, rs.updateErr)

		rs.failures = 0
		rs.retryAt = time.Time{}
		rs.nextFull = now.Add(refresh)
	case api.IsPermanent(err):
		if api.IsRevoked(err) {
			a.recordError(errors.New(relinkHelp))
		} else {
			a.recordError(err)
		}
		rs.nextFull = now.Add(refresh)
		rs.retryAt = rs.nextFull
	case errors.Is(err, syncer.ErrNoAddon):
		a.recordError(fmt.Errorf("the addon folder is missing; it installs at the next check: %w", err))

		rs.nextFull = now.Add(refresh)
	case errors.Is(err, syncer.ErrSequenceGap) && len(syncedFiles) == len(changed):
		a.recordError(err)

		rs.nextFull = now.Add(refresh)
		rs.retryAt = rs.nextFull
	default:
		a.recordError(err)

		rs.failures++
		rs.retryAt = now.Add(backoff(rs.failures))
		rs.nextFull = rs.retryAt
	}

	if !api.IsRevoked(err) {
		diagClient, diagFiles = c, changed
	}

	return nil
}

// syncLedger writes LedgerData.lua, the loot lists that every member may read, on a full pass. The lists are optional: a fault
// goes to the log file once and never changes the state of the loot upload.
func (a *App) syncLedger(ctx context.Context, rs *runState, c *api.Client, wowPath string, now time.Time) {
	if wowPath == "" {
		return
	}

	err := syncer.SyncLedger(ctx, c, []string{wowPath}, now)
	a.logSyncError(&rs.ledgerErr, "loot lists", err)
}

// syncRecap writes RecapData.lua from the combat log. A fault goes to the log file once and nowhere else.
func (a *App) syncRecap(rs *runState, wowPath string, now time.Time) {
	if wowPath == "" {
		return
	}

	err := rs.recap.Sync([]string{wowPath}, now)
	a.logSyncError(&rs.recapErr, "recap", err)
}

// syncDiagnostics sends the diagnostic reports of the saved files that were just read. It runs last in a tick. They are optional: a fault goes to the
// log file once and never changes the state of the loot upload or its retry timers.
func (a *App) syncDiagnostics(ctx context.Context, rs *runState, c *api.Client, files []string, now time.Time) {
	err := rs.diag.Send(ctx, c, files, now)
	a.logSyncError(&rs.diagErr, "diagnostics", err)
}

func (a *App) logSyncError(previous *string, operation string, err error) {
	if err == nil {
		*previous = ""
	} else if err.Error() != *previous {
		*previous = err.Error()
		if a.Log != nil {
			a.Log.Printf("%s: %v", operation, err)
		}
	}
}

func backoff(failures int) time.Duration {
	d := 15 * time.Second

	for i := 1; i < failures && d < maxBackoff; i++ {
		d *= 2
	}

	return min(d, maxBackoff)
}
