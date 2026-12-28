package installer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/config"
)

func bumpFile(t *testing.T, path, content string, delta time.Duration) {
	t.Helper()
	var base time.Time
	if info, err := os.Stat(path); err == nil {
		base = info.ModTime()
	} else {
		base = time.Unix(1795651200, 0)
	}
	writeTestFile(t, path, content)
	next := base.Add(delta)
	if err := os.Chtimes(path, next, next); err != nil {
		t.Fatal(err)
	}
}

func guildSyncLua(members ...string) string {
	entries := make([]string, len(members))
	for i, member := range members {
		entries[i] = fmt.Sprintf(`[%q]=true`, member)
	}
	return fmt.Sprintf(`["guild_sync"]={["v"]=1,["guild"]="Tiger Team",["members"]={%s}},`, strings.Join(entries, ","))
}

func allSentCraftOps(s *craftServer) []map[string]any {
	var ops []map[string]any
	for _, req := range s.sent() {
		for _, raw := range req.Operations {
			var op map[string]any
			if err := json.Unmarshal(raw, &op); err == nil {
				ops = append(ops, op)
			}
		}
	}
	return ops
}

func allSentTalentChars(s *craftServer) []string {
	var chars []string
	for _, req := range sentTalents(s) {
		for _, raw := range req.Observations {
			var row struct {
				Character string `json:"character"`
			}
			if err := json.Unmarshal(raw, &row); err == nil {
				chars = append(chars, row.Character)
			}
		}
	}
	return chars
}

func TestGuildSyncWatcherBlocksLegacyAndMixedNonMembersAndKeepsStateClean(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	w := setupWatcher()
	now := time.Unix(1795651210, 0)

	legacy := `TigerQuartermasterDB={["install_id"]="valid-install-legacy",
		["talents"]={["v"]=1,["own"]={["legacy-forever"]={["character"]="Legacy-Forever",["class"]="paladin",["scanned_at"]=1795651200,["active_group"]=1,["groups"]={{["group"]=1,["trees"]={{["name"]="Holy",["points"]=31}}}}}}},
		["crafts"]={["v"]=1,
			["guilds"]={["forever:tiger team"]={["legacy-forever"]={["tailoring"]={["book"]={["character"]="Legacy-Forever",["profession"]="tailoring",["op"]="book",["source"]="self",["scanned_at"]=1795651200,["hash"]="12345678",["recipes"]={{["recipe_name"]="Legacy recipe"}}}}}}},
			["own"]={["legacy-forever"]={["share_crafts"]=true,["shared"]={["forever:tiger team"]={["tailoring"]=1795651200}}}}}}`

	mixed := `TigerQuartermasterDB={["install_id"]="valid-install-mixed",
		["guild_sync"]={["v"]=1,["guild"]="Tiger Team",["members"]={["alder-forever"]=true,["blair-forever"]=false,["cedar-elsewhere"]=true,["dune-forever"]=true}},
		["talents"]={["v"]=2,["own"]={
			["alder-forever"]={["character"]="Alder-Forever",["class"]="paladin",["scanned_at"]=1795651200,["active_group"]=1,["groups"]={{["group"]=1,["trees"]={{["name"]="Holy",["points"]=31}}}}},
			["blair-forever"]={["character"]="Blair-Forever",["class"]="deathknight",["scanned_at"]=1795651200,["active_group"]=9},
			["cedar-forever"]={["character"]="Cedar-Forever",["class"]="mage",["scanned_at"]=1795651200,["active_group"]=1,["groups"]={{["group"]=1,["trees"]={{["name"]="Arcane",["points"]=10}}}}},
			["dune-forever"]={["character"]="Dune-Forever",["class"]="priest",["scanned_at"]=1795651200,["active_group"]=1,["groups"]={{["group"]=1,["trees"]={{["name"]="Discipline",["points"]=20}}}}},
		}},
		["crafts"]={["v"]=1,
			["guilds"]={["forever:tiger team"]={
				["alder-forever"]={["tailoring"]={["rank"]={["character"]="Alder-Forever",["profession"]="tailoring",["op"]="rank",["source"]="self",["scanned_at"]=1795651201,["hash"]="11111111",["skill"]=200,["max_skill"]=300}}},
				["blair-forever"]={["tailoring"]={["book"]={["character"]="Blair-Forever",["profession"]="tailoring",["op"]="book",["source"]="self",["scanned_at"]=1795651201,["hash"]="22222222",["recipes"]={{["recipe_name"]=99}}}}},
				["cedar-forever"]={["tailoring"]={["rank"]={["character"]="Cedar-Forever",["profession"]="tailoring",["op"]="rank",["source"]="self",["scanned_at"]=1795651201,["hash"]="33333333",["skill"]=100,["max_skill"]=300}}},
				["dune-forever"]={["tailoring"]={["rank"]={["character"]="Dune-Forever",["profession"]="tailoring",["op"]="rank",["source"]="self",["scanned_at"]=1795651201,["hash"]="44444444",["skill"]=100,["max_skill"]=300}}},
			}},
			["own"]={
				["alder-forever"]={["share_crafts"]=true,["shared"]={["forever:tiger team"]={["tailoring"]=1795651201}}},
				["blair-forever"]={["share_crafts"]=true,["shared"]={["forever:tiger team"]={["tailoring"]=1795651201}},
					["withdrawals"]={["forever:tiger team"]={["alchemy"]={["character"]="Blair-Forever",["profession"]="alchemy",["op"]="remove",["scanned_at"]=1795651202,["hash"]="55555555"}}}},
				["cedar-forever"]={["share_crafts"]=true,["shared"]={["forever:tiger team"]={["tailoring"]=1795651201}}},
				["dune-forever"]={["share_crafts"]=false,["shared"]={["forever:tiger team"]={["tailoring"]=1795651201}},
					["withdrawals"]={["forever:tiger team"]={["tailoring"]={["character"]="Dune-Forever",["profession"]="tailoring",["op"]="remove",["scanned_at"]=1795651202,["hash"]="66666666"}}}},
			}}}`

	// A separate account without guild_sync cannot borrow alder-forever's membership from the mixed account.
	otherAccount := `TigerQuartermasterDB={["install_id"]="valid-install-other-acc",
		["talents"]={["v"]=2,["own"]={["alder-forever"]={["character"]="Alder-Forever",["class"]="warrior",["scanned_at"]=1795651250,["active_group"]=1,["groups"]={{["group"]=1,["trees"]={{["name"]="Arms",["points"]=31}}}}}}},
		["crafts"]={["v"]=1,
			["guilds"]={["forever:tiger team"]={["alder-forever"]={["cooking"]={["rank"]={["character"]="Alder-Forever",["profession"]="cooking",["op"]="rank",["source"]="self",["scanned_at"]=1795651250,["hash"]="77777777",["skill"]=50,["max_skill"]=75}}}}},
			["own"]={["alder-forever"]={["share_crafts"]=true,["shared"]={["forever:tiger team"]={["cooking"]=1795651250}}}}}}`

	writeTestFile(t, savedFile(clients[0], "legacy"), legacy)
	writeTestFile(t, savedFile(clients[0], "mixed"), mixed)
	writeTestFile(t, savedFile(clients[0], "other"), otherAccount)

	step(t, i, w, now)
	if len(allSentCraftOps(s)) != 0 || len(allSentTalentChars(s)) != 0 {
		t.Fatal("unstable first sample sent operations")
	}
	step(t, i, w, now.Add(sampleEvery))

	craftOps := allSentCraftOps(s)
	gotCrafts := map[string]bool{}
	for _, op := range craftOps {
		gotCrafts[fmt.Sprintf("%s/%s/%s", op["character"], op["profession"], op["op"])] = true
	}
	wantCrafts := map[string]bool{
		"Alder/tailoring/rank":  true,
		"Dune/tailoring/remove": true,
	}
	if len(craftOps) != len(wantCrafts) {
		t.Fatalf("sent craft ops = %v, want %v", craftOps, wantCrafts)
	}
	for key := range wantCrafts {
		if !gotCrafts[key] {
			t.Fatalf("missing craft op %s in %v", key, gotCrafts)
		}
	}

	talentChars := allSentTalentChars(s)
	gotTalents := map[string]bool{}
	for _, ch := range talentChars {
		gotTalents[ch] = true
	}
	if len(talentChars) != 2 || !gotTalents["Alder"] || !gotTalents["Dune"] {
		t.Fatalf("sent talent characters = %v, want Alder and Dune only", talentChars)
	}

	state := i.Store.LoadInstallerState()
	if state.LastError != "" {
		t.Fatalf("blocked non-member caused LastError %q", state.LastError)
	}
	rawState, err := os.ReadFile(filepath.Join(i.Store.Dir, "installer-state.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"guild_sync", "legacy-forever", "cedar-forever", "cedar-elsewhere", "blair-forever", "Legacy recipe"} {
		if strings.Contains(string(rawState), forbidden) {
			t.Fatalf("installer-state.json leaked %q", forbidden)
		}
	}
}

func TestGuildSyncWatcherBlocksRetriesAfterLeavingGuild(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	file := savedFile(clients[0], "one")
	now := time.Unix(1795651210, 0)

	saveWith := func(guildSync string, withdraw bool) string {
		removal := ""
		if withdraw {
			removal = `["withdrawals"]={["forever:tiger team"]={["tailoring"]={["character"]="Alder-Forever",["profession"]="tailoring",["op"]="remove",["scanned_at"]=1795651260,["hash"]="ffffffff"}}},`
		}
		return `TigerQuartermasterDB={["install_id"]="valid-install-leave",` + guildSync + `
			["talents"]={["v"]=2,["own"]={["alder-forever"]={["character"]="Alder-Forever",["class"]="paladin",["scanned_at"]=1795651200,["active_group"]=1,["groups"]={{["group"]=1,["trees"]={{["name"]="Holy",["points"]=31}}}}}}},
			["crafts"]={["v"]=1,
				["guilds"]={["forever:tiger team"]={["alder-forever"]={["tailoring"]={["book"]={["character"]="Alder-Forever",["profession"]="tailoring",["op"]="book",["source"]="self",["scanned_at"]=1795651200,["hash"]="12345678",["recipes"]={{["recipe_name"]="Craft record"}}}}}}},
				["own"]={["alder-forever"]={["share_crafts"]=true,` + removal + `["shared"]={["forever:tiger team"]={["tailoring"]=1795651200}}}}}}`
	}

	writeTestFile(t, file, saveWith(guildSyncLua("alder-forever"), false))
	w := setupWatcher()
	step(t, i, w, now)

	// Fail both craft and talent uploads with 503 to schedule retries.
	s.edit(func(s *craftServer) { s.status, s.talentStatus = 503, 503 })
	if _, err := i.watchStep(context.Background(), w, now.Add(sampleEvery)); err == nil {
		t.Fatal("expected 503 craft error")
	}
	if len(allSentCraftOps(s)) != 1 || len(allSentTalentChars(s)) != 1 {
		t.Fatalf("initial attempt got crafts=%d talents=%d, want 1 each", len(allSentCraftOps(s)), len(allSentTalentChars(s)))
	}

	// Remove the character from guild_sync before the retry, leaving only an explicit removal.
	bumpFile(t, file, saveWith(guildSyncLua(), true), time.Minute)
	s.edit(func(s *craftServer) { s.status, s.talentStatus = 0, 0 })
	retry := now.Add(20 * time.Minute)
	w = setupWatcher()
	step(t, i, w, retry)
	step(t, i, w, retry.Add(sampleEvery))
	step(t, i, w, retry.Add(2*sampleEvery))

	if len(allSentTalentChars(s)) != 1 {
		t.Fatalf("talent retry sent after leaving guild: %v", allSentTalentChars(s))
	}
	ops := allSentCraftOps(s)
	if len(ops) != 1 || ops[0]["op"] != "book" {
		t.Fatalf("craft retry after leaving sent %v, want only the initial book", ops)
	}
	if state := i.Store.LoadInstallerState(); state.LastError != "" {
		t.Fatalf("expected cleared LastError after leaving, got %q", state.LastError)
	}

	// Also verify 30-minute ownership retries stop when the member leaves without adding a withdrawal.
	s2 := startCraftServer(t)
	i2, clients2 := craftPC(t, s2)
	file2 := savedFile(clients2[0], "two")
	writeTestFile(t, file2, saveWith(guildSyncLua("alder-forever"), false))
	w2 := setupWatcher()
	step(t, i2, w2, now)
	s2.edit(func(s *craftServer) { s.result, s.talentReason = "unregistered", "not_owned" })
	step(t, i2, w2, now.Add(sampleEvery))
	if len(allSentCraftOps(s2)) != 1 || len(allSentTalentChars(s2)) != 1 {
		t.Fatalf("ownership retry setup got crafts=%d talents=%d, want 1 each", len(allSentCraftOps(s2)), len(allSentTalentChars(s2)))
	}
	bumpFile(t, file2, saveWith(guildSyncLua(), false), time.Minute)
	s2.edit(func(s *craftServer) { s.result, s.talentReason = "", "" })
	w2 = setupWatcher()
	later := now.Add(40 * time.Minute)
	step(t, i2, w2, later)
	step(t, i2, w2, later.Add(sampleEvery))
	if len(allSentCraftOps(s2)) != 1 || len(allSentTalentChars(s2)) != 1 {
		t.Fatalf("ownership retries fired after leaving without withdrawal: crafts=%v talents=%v", allSentCraftOps(s2), allSentTalentChars(s2))
	}
	if state := i2.Store.LoadInstallerState(); len(state.Sources[file2].Observations) != 0 || state.LastError != "" {
		t.Fatalf("stale ownership retry remained after leaving: %+v", state.Sources[file2])
	}
}

func TestGuildSyncWatcherDropsCachedOwnershipRetriesForLegacyOrDepartedSave(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	file := savedFile(clients[0], "legacy")
	now := time.Unix(1795651210, 0)

	legacy := `TigerQuartermasterDB={["install_id"]="valid-install-cached",
		["talents"]={["v"]=2,["own"]={["alder-forever"]={["character"]="Alder-Forever",["class"]="paladin",["scanned_at"]=1795651200,["active_group"]=1,["groups"]={{["group"]=1,["trees"]={{["name"]="Holy",["points"]=31}}}}}}},
		["crafts"]={["v"]=1,
			["guilds"]={["forever:tiger team"]={["alder-forever"]={["tailoring"]={["book"]={["character"]="Alder-Forever",["profession"]="tailoring",["op"]="book",["source"]="self",["scanned_at"]=1795651200,["hash"]="12345678",["recipes"]={{["recipe_name"]="Craft record"}}}}}}},
			["own"]={["alder-forever"]={["share_crafts"]=true,["shared"]={["forever:tiger team"]={["tailoring"]=1795651200}}}}}}`
	stamp := writeSave(t, file, legacy)

	legacyV1File := savedFile(clients[0], "legacy-v1")
	legacyV1 := `TigerQuartermasterDB={["install_id"]="valid-install-cached-v1",` + guildSyncLua("alder-forever") + `
		["talents"]={["v"]=1,["own"]={["alder-forever"]={["character"]="Alder-Forever",["class"]="paladin",["scanned_at"]=1795651200,["active_group"]=1,["groups"]={{["group"]=1,["trees"]={{["name"]="Holy",["points"]=31}}}}}}}}`
	legacyV1Stamp := writeSave(t, legacyV1File, legacyV1)

	state := i.stateFor(testKey)
	due := now.Add(30 * time.Minute)
	state.Sources[file] = config.InstallerSource{
		InstallID: "valid-install-cached",
		Signature: stamp,
		Observations: map[string]config.InstallerObservation{
			"alder-forever\ttailoring\tbook": {At: 1795651200, Hash: "12345678", Reason: "unregistered", RetryAt: due},
			"alder-forever\t\ttalents":       {At: 1795651200, Hash: "deadbeef", Reason: "not_owned", RetryAt: due},
		},
	}
	state.Sources[legacyV1File] = config.InstallerSource{
		InstallID: "valid-install-cached-v1",
		Signature: legacyV1Stamp,
		Observations: map[string]config.InstallerObservation{
			"alder-forever\t\ttalents": {At: 1795651200, Hash: "cafebabe", Reason: "sync_failed", RetryAt: due},
		},
	}
	if err := i.Store.SaveInstallerState(state); err != nil {
		t.Fatal(err)
	}

	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	step(t, i, w, due.Add(time.Minute))
	step(t, i, w, due.Add(2*time.Minute))

	if len(allSentCraftOps(s)) != 0 || len(allSentTalentChars(s)) != 0 {
		t.Fatalf("cached retries leaked: crafts=%v talents=%v", allSentCraftOps(s), allSentTalentChars(s))
	}
	loaded := i.Store.LoadInstallerState()
	if len(loaded.Sources[file].Observations) != 0 || len(loaded.Sources[legacyV1File].Observations) != 0 || loaded.LastError != "" {
		t.Fatalf("stale cached retries remained: %+v %+v", loaded.Sources[file], loaded.Sources[legacyV1File])
	}
}

func TestGuildSyncWatcherStopsNextTalentBatchWhenSaveChangesMidPass(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	file := savedFile(clients[0], "many")
	now := time.Unix(1795651210, 0)

	var rows, members []string
	for n := range 12 {
		owner := fmt.Sprintf("Member%c", 'A'+n)
		key := strings.ToLower(owner) + "-forever"
		members = append(members, key)
		rows = append(rows, fmt.Sprintf(`[%q]={["character"]=%q,["class"]="paladin",["scanned_at"]=1795651200,["active_group"]=1,["groups"]={{["group"]=1,["trees"]={{["name"]="Holy",["points"]=31}}}}}`, key, owner+"-Forever"))
	}
	withMembers := fmt.Sprintf(`TigerQuartermasterDB={["install_id"]="valid-install-many",%s["talents"]={["v"]=2,["own"]={%s}}}`, guildSyncLua(members...), strings.Join(rows, ","))
	withoutMembers := fmt.Sprintf(`TigerQuartermasterDB={["install_id"]="valid-install-many",%s["talents"]={["v"]=2,["own"]={%s}}}`, guildSyncLua(), strings.Join(rows, ","))

	writeTestFile(t, file, withMembers)
	w := setupWatcher()
	step(t, i, w, now)

	// Rewrite the save removing guild_sync right after the first batch of 10 rows is received.
	s.edit(func(s *craftServer) {
		s.onTalent = func(call int) {
			if call == 1 {
				bumpFile(t, file, withoutMembers, time.Minute)
			}
		}
	})
	_, err := i.watchStep(context.Background(), w, now.Add(sampleEvery))
	if !errors.Is(err, errSaveChanged) {
		t.Fatalf("expected errSaveChanged when save moved mid-talent sync, got %v", err)
	}
	if len(sentTalents(s)) != 1 || len(allSentTalentChars(s)) != 10 {
		t.Fatalf("expected only first batch of 10, got %d requests (%d rows)", len(sentTalents(s)), len(allSentTalentChars(s)))
	}
	// Stabilize the updated save and confirm the remaining 2 rows are never sent.
	step(t, i, w, now.Add(2*sampleEvery))
	step(t, i, w, now.Add(3*sampleEvery))
	if len(sentTalents(s)) != 1 {
		t.Fatalf("remaining talent rows were sent after membership was cleared: %d requests", len(sentTalents(s)))
	}
}

func TestGuildSyncWatcherFilePollingAndMidPassCraftChange(t *testing.T) {
	s := startCraftServer(t)
	i, clients := craftPC(t, s)
	now := time.Unix(1795651210, 0)
	file := savedFile(clients[0], "poll")

	saveFor := func(owner, install, guildSync string) string {
		key := strings.ToLower(owner) + "-forever"
		return fmt.Sprintf(`TigerQuartermasterDB={["install_id"]=%q,%s["crafts"]={["v"]=1,
			["guilds"]={["forever:tiger team"]={[%q]={["tailoring"]={["rank"]={["character"]=%q,["profession"]="tailoring",["op"]="rank",["source"]="self",["scanned_at"]=1795651200,["hash"]="12345678",["skill"]=150,["max_skill"]=300}}}}},
			["own"]={[%q]={["share_crafts"]=true,["shared"]={["forever:tiger team"]={["tailoring"]=1795651200}}}}}}`,
			install, guildSync, key, owner+"-Forever", key)
	}

	writeTestFile(t, file, saveFor("Alder", "valid-install-poll", ""))
	w := setupWatcher()
	step(t, i, w, now)
	step(t, i, w, now.Add(sampleEvery))
	if len(allSentCraftOps(s)) != 0 || w.moved() {
		t.Fatalf("expected no ops and settled poll, got ops=%d moved=%t", len(allSentCraftOps(s)), w.moved())
	}

	// Adding guild_sync marks the poll moved, waits one unstable sample, and uploads on the second sample.
	bumpFile(t, file, saveFor("Alder", "valid-install-poll", guildSyncLua("alder-forever")), time.Minute)
	if !w.moved() {
		t.Fatal("watcher did not notice updated save with guild_sync")
	}
	step(t, i, w, now.Add(2*sampleEvery))
	if len(allSentCraftOps(s)) != 0 || !w.moved() {
		t.Fatalf("first unstable sample uploaded or cleared moved: ops=%d moved=%t", len(allSentCraftOps(s)), w.moved())
	}
	step(t, i, w, now.Add(3*sampleEvery))
	if len(allSentCraftOps(s)) != 1 {
		t.Fatalf("stable save with guild_sync did not upload: %v", allSentCraftOps(s))
	}

	// Prepare 17 new saves so the watcher splits craft uploads into batches of 16 and 1.
	s2 := startCraftServer(t)
	i2, clients2 := craftPC(t, s2)
	w2 := setupWatcher()
	var lastFile string
	var lastOwner, lastInstall string
	for n := range 17 {
		owner := fmt.Sprintf("Crafter%c", 'A'+n)
		install := fmt.Sprintf("valid-install-b%02d", n)
		path := savedFile(clients2[0], fmt.Sprintf("acct-%02d", n))
		writeTestFile(t, path, saveFor(owner, install, guildSyncLua(strings.ToLower(owner)+"-forever")))
		lastFile, lastOwner, lastInstall = path, owner, install
	}
	step(t, i2, w2, now)
	s2.edit(func(s *craftServer) {
		s.onCraft = func(call int) {
			if call == 2 {
				bumpFile(t, lastFile, saveFor(lastOwner, lastInstall, guildSyncLua()), time.Minute)
			}
		}
	})
	if _, err := i2.watchStep(context.Background(), w2, now.Add(sampleEvery)); !errors.Is(err, errSaveChanged) {
		t.Fatalf("expected errSaveChanged when 17th save changed mid-craft sync, got %v", err)
	}
	step(t, i2, w2, now.Add(2*sampleEvery))
	step(t, i2, w2, now.Add(3*sampleEvery))
	if ops := allSentCraftOps(s2); len(ops) != 16 {
		t.Fatalf("expected 16 craft ops after 17th save lost guild_sync, got %d", len(ops))
	}
}
