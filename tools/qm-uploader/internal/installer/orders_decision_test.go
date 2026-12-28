package installer

import (
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/orders"
)

func decisionState(edit func(*config.OrdersState)) *config.OrdersState {
	state := config.NewOrdersState("key-one")
	state.Binding = &config.Binding{
		InstallID: "valid-install-owner", AccountID: "OWNER", KeyID: "key-one", BindingID: testBinding,
	}
	if edit != nil {
		edit(&state)
	}
	return &state
}

func TestMayRequestTable(t *testing.T) {
	now := time.Unix(1795651210, 0)
	for name, tc := range map[string]struct {
		edit func(*config.OrdersState)
		want bool
	}{
		"bound and ready":         {nil, true},
		"no binding":              {func(s *config.OrdersState) { s.Binding = nil }, false},
		"binding of another key":  {func(s *config.OrdersState) { s.Binding.KeyID = "key-two" }, false},
		"suspended key":           {func(s *config.OrdersState) { s.Suspended = true }, false},
		"waiting for a retry":     {func(s *config.OrdersState) { s.RetryAt = now.Add(time.Minute) }, false},
		"retry time is over":      {func(s *config.OrdersState) { s.RetryAt = now.Add(-time.Minute) }, true},
		"owner question is open":  {func(s *config.OrdersState) { s.OwnerPending = true }, false},
		"retry exactly now":       {func(s *config.OrdersState) { s.RetryAt = now }, true},
		"suspended and pending":   {func(s *config.OrdersState) { s.Suspended, s.OwnerPending = true, true }, false},
		"automatic binding works": {func(s *config.OrdersState) { s.Binding.Auto = true }, true},
	} {
		if got := mayRequest(decisionState(tc.edit), now); got != tc.want {
			t.Errorf("%s: %t, want %t", name, got, tc.want)
		}
	}
}

func TestMayAutoBindTable(t *testing.T) {
	now := time.Unix(1795651210, 0)
	for name, tc := range map[string]struct {
		edit func(*config.OrdersState)
		want bool
	}{
		"no binding":               {func(s *config.OrdersState) { s.Binding = nil }, true},
		"automatic binding":        {func(s *config.OrdersState) { s.Binding.Auto = true }, true},
		"binding of the command":   {nil, false},
		"binding of another key":   {func(s *config.OrdersState) { s.Binding.KeyID = "key-two" }, true},
		"suspended key":            {func(s *config.OrdersState) { s.Binding = nil; s.Suspended = true }, false},
		"waiting for a retry":      {func(s *config.OrdersState) { s.Binding = nil; s.RetryAt = now.Add(time.Minute) }, false},
		"owner question is asked":  {func(s *config.OrdersState) { s.Binding.Auto, s.OwnerPending = true, true }, true},
		"manual binding is pinned": {func(s *config.OrdersState) { s.OwnerPending = true }, false},
	} {
		if got := mayAutoBind(decisionState(tc.edit), now); got != tc.want {
			t.Errorf("%s: %t, want %t", name, got, tc.want)
		}
	}
}

func TestClassifySaveTable(t *testing.T) {
	const bound = "/c/WTF/Account/OWNER/SavedVariables/TigerQuartermaster.lua"
	const other = "/c/WTF/Account/OTHER/SavedVariables/TigerQuartermaster.lua"
	outbox := func(install, binding string, optIn bool) orders.Outbox {
		return orders.Outbox{InstallID: install, BindingID: binding, OptIn: optIn}
	}
	for name, tc := range map[string]struct {
		edit     func(*config.OrdersState)
		path     string
		outbox   orders.Outbox
		installs int
		want     saveRole
	}{
		"the bound save":              {nil, bound, outbox("valid-install-owner", testBinding, true), 1, saveBound},
		"a copy of the install":       {nil, bound, outbox("valid-install-owner", testBinding, true), 2, saveCopied},
		"another account":             {nil, other, outbox("valid-install-owner", testBinding, true), 1, saveForeign},
		"another install":             {nil, bound, outbox("valid-install-other", testBinding, true), 1, saveForeign},
		"an old epoch of the save":    {nil, bound, outbox("valid-install-owner", "ffffffffffffffffffffffffffffffff", true), 1, saveForeign},
		"no marker":                   {nil, bound, outbox("valid-install-owner", testBinding, false), 1, saveForeign},
		"manual binding, old epoch":   {nil, bound, outbox("valid-install-owner", "", true), 1, saveForeign},
		"automatic, epoch not yet in": {func(s *config.OrdersState) { s.Binding.Auto = true }, bound, outbox("valid-install-owner", "", false), 1, saveAwaitsPairing},
		"automatic, other account":    {func(s *config.OrdersState) { s.Binding.Auto = true }, other, outbox("valid-install-owner", "", false), 1, saveForeign},
		"binding of another key":      {func(s *config.OrdersState) { s.Binding.KeyID = "key-two"; s.Binding.Auto = true }, bound, outbox("valid-install-owner", testBinding, true), 1, saveForeign},
	} {
		if got := classifySave(decisionState(tc.edit), tc.path, tc.outbox, tc.installs); got != tc.want {
			t.Errorf("%s: %d, want %d", name, got, tc.want)
		}
	}
}

func TestDecideInboxTable(t *testing.T) {
	good := inboxFacts{installs: 1, proved: true, pairing: testBinding}
	for name, tc := range map[string]struct {
		edit  func(*config.OrdersState)
		facts func(*inboxFacts)
		want  inboxVerdict
	}{
		"proved and paired":        {nil, nil, inboxPublish},
		"no binding":               {func(s *config.OrdersState) { s.Binding = nil }, nil, inboxClear},
		"binding of another key":   {func(s *config.OrdersState) { s.Binding.KeyID = "key-two" }, nil, inboxClear},
		"suspended key":            {func(s *config.OrdersState) { s.Suspended = true }, nil, inboxClear},
		"install id not valid":     {func(s *config.OrdersState) { s.Binding.InstallID = "short" }, nil, inboxClear},
		"binding id not valid":     {func(s *config.OrdersState) { s.Binding.BindingID = "XYZ" }, nil, inboxClear},
		"save not proved":          {nil, func(f *inboxFacts) { f.proved = false }, inboxClear},
		"a copy exists":            {nil, func(f *inboxFacts) { f.installs = 2 }, inboxClear},
		"the save was not counted": {nil, func(f *inboxFacts) { f.installs = 0 }, inboxClear},
		"manual, save not paired":  {nil, func(f *inboxFacts) { f.pairing = "" }, inboxClear},
		"manual, other epoch":      {nil, func(f *inboxFacts) { f.pairing = "ffffffffffffffffffffffffffffffff" }, inboxClear},
		"automatic, not paired":    {func(s *config.OrdersState) { s.Binding.Auto = true }, func(f *inboxFacts) { f.pairing = "" }, inboxPublish},
		"character moved":          {func(s *config.OrdersState) { s.Binding.Auto = true }, func(f *inboxFacts) { f.moved = true }, inboxClear},
		"owner question is open":   {func(s *config.OrdersState) { s.OwnerPending = true }, nil, inboxHold},
		"open question, no proof":  {func(s *config.OrdersState) { s.OwnerPending = true }, func(f *inboxFacts) { f.proved = false }, inboxClear},
		"open question, moved":     {func(s *config.OrdersState) { s.Binding.Auto, s.OwnerPending = true, true }, func(f *inboxFacts) { f.moved = true }, inboxClear},
	} {
		facts := good
		if tc.facts != nil {
			tc.facts(&facts)
		}
		if got := decideInbox(decisionState(tc.edit), facts); got != tc.want {
			t.Errorf("%s: %d, want %d", name, got, tc.want)
		}
	}
}
