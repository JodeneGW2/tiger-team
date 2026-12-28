package main

import "testing"

func TestSetupArgs(t *testing.T) {
	cmd, opt, err := setupArgs([]string{"--wow", "/games/wow", "--name", "Desk"})
	if err != nil || cmd != "" || opt.WoWPath != "/games/wow" || opt.InstallName != "Desk" {
		t.Errorf("plain setup: %q %v %v", cmd, opt, err)
	}
	for _, args := range [][]string{{"link", "--wow", "/games/wow", "ABC123"}, {"link", "ABC123", "--wow", "/games/wow"}} {
		cmd, opt, err = setupArgs(args)
		if err != nil || cmd != "link" || !opt.Relink || opt.Code != "ABC123" || opt.WoWPath != "/games/wow" {
			t.Errorf("link: %q %v %v", cmd, opt, err)
		}
	}
}
