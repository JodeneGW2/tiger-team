package membercraft

import (
	"fmt"
	"strings"
	"testing"
)

const validGuildSync = `["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = { ["alder-forever"] = true } },`

func guildSyncCraftSave(guildSync string) string {
	return `TigerQuartermasterDB = {
  ["install_id"] = "member-test-install",
  ` + guildSync + `
  ["crafts"] = {
    ["v"] = 1,
    ["reagents"] = {
      [18405] = { { ["name"] = "Test thread", ["count"] = 1 } },
    },
    ["guilds"] = {
      ["forever:tiger team"] = {
        ["alder-forever"] = {
          ["tailoring"] = {
            ["book"] = {
              ["character"] = "Alder-Forever", ["op"] = "book", ["profession"] = "tailoring",
              ["scanned_at"] = 1795651201, ["hash"] = "11111111", ["source"] = "self",
              ["recipes"] = { { ["recipe_name"] = "Craft record", ["recipe_id"] = 18405 } },
            },
            ["rank"] = {
              ["character"] = "Alder-Forever", ["op"] = "rank", ["profession"] = "tailoring",
              ["scanned_at"] = 1795651201, ["hash"] = "22222222", ["source"] = "self",
              ["skill"] = 275, ["max_skill"] = 300,
            },
          },
          ["alchemy"] = {
            ["remove"] = {
              ["character"] = "Alder-Forever", ["op"] = "remove", ["profession"] = "alchemy",
              ["scanned_at"] = 1795651202, ["hash"] = "33333333", ["source"] = "self",
            },
          },
          ["cooking"] = {
            ["remove"] = {
              ["character"] = "Alder-Forever", ["op"] = "remove", ["profession"] = "cooking",
              ["scanned_at"] = 1795651202, ["hash"] = "44444444", ["source"] = "download",
            },
          },
        },
      },
    },
    ["own"] = {
      ["alder-forever"] = {
        ["share_crafts"] = true,
        ["shared"] = {
          ["forever:tiger team"] = { ["tailoring"] = 1795651201, ["alchemy"] = 1795651201, ["cooking"] = 1795651201 },
        },
        ["withdrawals"] = {
          ["forever:tiger team"] = {
            ["mining"] = {
              ["character"] = "Alder-Forever", ["op"] = "remove", ["profession"] = "mining",
              ["scanned_at"] = 1795651200, ["hash"] = "55555555",
            },
          },
          ["forever:other guild"] = {
            ["mining"] = {
              ["character"] = "Alder-Forever", ["op"] = "remove", ["profession"] = "mining",
              ["scanned_at"] = 1795651205, ["hash"] = "66666666",
            },
          },
          ["elsewhere:tiger team"] = {
            ["mining"] = {
              ["character"] = "Alder-Forever", ["op"] = "remove", ["profession"] = "mining",
              ["scanned_at"] = 1795651206, ["hash"] = "77777777",
            },
          },
        },
      },
    },
  },
}`
}

func guildSyncTalentSave(guildSync string, version int) string {
	return fmt.Sprintf(`TigerQuartermasterDB = {
  ["install_id"] = "member-test-install",
  %s
  ["talents"] = {
    ["v"] = %d,
    ["own"] = {
      ["alder-forever"] = {
        ["character"] = "Alder-Forever", ["class"] = "paladin", ["scanned_at"] = 1795651200, ["active_group"] = 1,
        ["groups"] = { { ["group"] = 1, ["trees"] = { { ["name"] = "Holy", ["points"] = 31 } } } },
      },
    },
  },
}`, guildSync, version)
}

func invalidGuildSyncCases() map[string]string {
	return map[string]string{
		"missing":       "",
		"nil":           `["guild_sync"] = nil,`,
		"not table":     `["guild_sync"] = true,`,
		"empty":         `["guild_sync"] = {},`,
		"missing v":     `["guild_sync"] = { ["guild"] = "Tiger Team", ["members"] = { ["alder-forever"] = true } },`,
		"old v":         `["guild_sync"] = { ["v"] = 0, ["guild"] = "Tiger Team", ["members"] = { ["alder-forever"] = true } },`,
		"future v":      `["guild_sync"] = { ["v"] = 2, ["guild"] = "Tiger Team", ["members"] = { ["alder-forever"] = true } },`,
		"string v":      `["guild_sync"] = { ["v"] = "1", ["guild"] = "Tiger Team", ["members"] = { ["alder-forever"] = true } },`,
		"float v":       `["guild_sync"] = { ["v"] = 1.0, ["guild"] = "Tiger Team", ["members"] = { ["alder-forever"] = true } },`,
		"missing guild": `["guild_sync"] = { ["v"] = 1, ["members"] = { ["alder-forever"] = true } },`,
		"wrong guild":   `["guild_sync"] = { ["v"] = 1, ["guild"] = "Other Guild", ["members"] = { ["alder-forever"] = true } },`,
		"lower guild":   `["guild_sync"] = { ["v"] = 1, ["guild"] = "tiger team", ["members"] = { ["alder-forever"] = true } },`,
		"padded guild":  `["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team ", ["members"] = { ["alder-forever"] = true } },`,
		"bool guild":    `["guild_sync"] = { ["v"] = 1, ["guild"] = true, ["members"] = { ["alder-forever"] = true } },`,
		"no members":    `["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team" },`,
		"bool members":  `["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = true },`,
		"empty members": `["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = {} },`,
		"array members": `["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = { "alder-forever" } },`,
		"member false":  `["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = { ["alder-forever"] = false } },`,
		"member string": `["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = { ["alder-forever"] = "true" } },`,
		"member int":    `["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = { ["alder-forever"] = 1 } },`,
		"member table":  `["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = { ["alder-forever"] = {} } },`,
		"member nil":    `["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = { ["alder-forever"] = nil } },`,
		"upper owner":   `["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = { ["Alder-Forever"] = true } },`,
		"short owner":   `["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = { ["alder"] = true } },`,
		"wrong realm":   `["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = { ["alder-elsewhere"] = true } },`,
		"other member":  `["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = { ["blair-forever"] = true } },`,
	}
}

func TestGuildSyncMatchesLatinNamesFromCraftsIdentity(t *testing.T) {
	accent := strings.NewReplacer("Alder-Forever", "Élan-Forever", "alder-forever", "élan-forever")
	for _, tc := range []struct {
		save  string
		count int
	}{
		{guildSyncTalentSave(validGuildSync, 2), 1},
		{guildSyncCraftSave(validGuildSync), 4},
	} {
		source, err := Read([]byte(accent.Replace(tc.save)))
		if err != nil || len(source.Observations) != tc.count {
			t.Fatalf("expected %d records for Élan, got %v, %v", tc.count, source.Observations, err)
		}
		for _, item := range source.Observations {
			if item.Owner != "élan-forever" || item.Problem != "" || !strings.Contains(string(item.Raw), "Élan") {
				t.Errorf("incorrect record for Élan: %v", item)
			}
		}
	}
}

func TestGuildSyncGatesCraftBooksRanksAndRemovals(t *testing.T) {
	control, err := Read([]byte(guildSyncCraftSave(validGuildSync)))
	if err != nil {
		t.Fatal(err)
	}
	gotControl := map[string]int64{}
	for _, ob := range control.Observations {
		gotControl[ob.Profession+"/"+ob.Op] = ob.At
	}
	if len(gotControl) != 4 || gotControl["tailoring/book"] != 1795651201 || gotControl["tailoring/rank"] != 1795651201 ||
		gotControl["alchemy/remove"] != 1795651202 || gotControl["mining/remove"] != 1795651200 {
		t.Fatalf("valid guild_sync control got %v", gotControl)
	}

	for name, guildSync := range invalidGuildSyncCases() {
		t.Run(name, func(t *testing.T) {
			source, err := Read([]byte(guildSyncCraftSave(guildSync)))
			if err != nil {
				t.Fatal(err)
			}
			if len(source.Observations) != 0 {
				t.Fatalf("blocked guild_sync %s admitted %+v", name, source.Observations)
			}
		})
	}
}

func TestGuildSyncGatesTalentsAndRequiresVersionTwo(t *testing.T) {
	control := talentRows(t, guildSyncTalentSave(validGuildSync, 2))
	if len(control) != 1 || control["alder-forever"].Problem != "" {
		t.Fatalf("valid v2 talent control got %+v", control)
	}
	for _, version := range []int{0, 1, 3} {
		if rows := talentRows(t, guildSyncTalentSave(validGuildSync, version)); len(rows) != 0 {
			t.Fatalf("talent version %d admitted %+v", version, rows)
		}
	}
	for name, guildSync := range invalidGuildSyncCases() {
		t.Run(name, func(t *testing.T) {
			if rows := talentRows(t, guildSyncTalentSave(guildSync, 2)); len(rows) != 0 {
				t.Fatalf("blocked guild_sync %s admitted %+v", name, rows)
			}
		})
	}
}

func TestGuildSyncSkipsNonMemberBeforeDecodingTalentsOrCrafts(t *testing.T) {
	src := `TigerQuartermasterDB = {
  ["install_id"] = "member-test-install",
  ["guild_sync"] = { ["v"] = 1, ["guild"] = "Tiger Team", ["members"] = { ["alder-forever"] = true, ["blair-forever"] = false } },
  ["talents"] = {
    ["v"] = 2,
    ["own"] = {
      ["blair-forever"] = { ["character"] = "Blair-Forever", ["class"] = "deathknight", ["scanned_at"] = 1795651200, ["active_group"] = 9 },
      ["cedar-elsewhere"] = { ["character"] = "Cedar-Elsewhere", ["class"] = "deathknight", ["scanned_at"] = 1795651200, ["active_group"] = 9 },
      ["alder-elsewhere"] = { ["character"] = "Alder-Forever", ["class"] = "paladin", ["scanned_at"] = 1795651200, ["active_group"] = 1,
        ["groups"] = { { ["group"] = 1, ["trees"] = { { ["name"] = "Holy", ["points"] = 10 } } } } },
    },
  },
  ["crafts"] = {
    ["v"] = 1,
    ["guilds"] = {
      ["forever:tiger team"] = {
        ["blair-forever"] = {
          ["tailoring"] = {
            ["rank"] = {
              ["character"] = "Blair-Forever", ["op"] = "rank", ["profession"] = "tailoring",
              ["scanned_at"] = 1795651201, ["hash"] = "11111111", ["source"] = "self",
              ["skill"] = "bad", ["max_skill"] = "bad",
            },
            ["book"] = {
              ["character"] = "Blair-Forever", ["op"] = "book", ["profession"] = "tailoring",
              ["scanned_at"] = 1795651201, ["hash"] = "22222222", ["source"] = "self",
              ["recipes"] = { { ["recipe_name"] = 123 } },
            },
          },
        },
      },
    },
    ["own"] = {
      ["blair-forever"] = {
        ["share_crafts"] = true,
        ["shared"] = { ["forever:tiger team"] = { ["tailoring"] = 1795651201 } },
      },
    },
  },
}`
	source, err := Read([]byte(src))
	if err != nil {
		t.Fatal(err)
	}
	if len(source.Observations) != 0 {
		t.Fatalf("non-member rows were decoded into observations: %+v", source.Observations)
	}
}

func TestGuildSyncNonMembersDoNotConsumeTalentRowLimit(t *testing.T) {
	var rows strings.Builder
	for i := range maxTalentRows + 10 {
		fmt.Fprintf(&rows, `["alt%03d-forever"] = { ["character"] = "Alt%03d-Forever", ["class"] = "mage", ["scanned_at"] = 1795651200, ["active_group"] = 1, ["groups"] = { { ["group"] = 1, ["trees"] = { { ["name"] = "Arcane", ["points"] = 1 } } } } },`, i, i)
	}
	rows.WriteString(`["alder-forever"] = { ["character"] = "Alder-Forever", ["class"] = "paladin", ["scanned_at"] = 1795651200, ["active_group"] = 1, ["groups"] = { { ["group"] = 1, ["trees"] = { { ["name"] = "Holy", ["points"] = 31 } } } } }`)
	src := `TigerQuartermasterDB = { ["install_id"] = "member-test-install", ` + validGuildSync + ` ["talents"] = { ["v"] = 2, ["own"] = { ` + rows.String() + ` } } }`
	got := talentRows(t, src)
	if len(got) != 1 || got["alder-forever"].Problem != "" {
		t.Fatalf("non-member rows starved the allowed member: %+v", got)
	}
}

func TestGuildSyncKeepsCraftConsentSeparate(t *testing.T) {
	src := `TigerQuartermasterDB = {
  ["install_id"] = "member-test-install",
  ` + validGuildSync + `
  ["talents"] = {
    ["v"] = 2,
    ["own"] = {
      ["alder-forever"] = {
        ["character"] = "Alder-Forever", ["class"] = "paladin", ["scanned_at"] = 1795651200, ["active_group"] = 1,
        ["groups"] = { { ["group"] = 1, ["trees"] = { { ["name"] = "Holy", ["points"] = 31 } } } },
      },
    },
  },
  ["crafts"] = {
    ["v"] = 1,
    ["guilds"] = {
      ["forever:tiger team"] = {
        ["alder-forever"] = {
          ["tailoring"] = {
            ["rank"] = {
              ["character"] = "Alder-Forever", ["op"] = "rank", ["profession"] = "tailoring",
              ["scanned_at"] = 1795651201, ["hash"] = "22222222", ["source"] = "self",
              ["skill"] = 275, ["max_skill"] = 300,
            },
          },
        },
      },
    },
    ["own"] = {
      ["alder-forever"] = {
        ["share_crafts"] = false,
        ["shared"] = { ["forever:tiger team"] = { ["tailoring"] = 1795651201 } },
        ["withdrawals"] = {
          ["forever:tiger team"] = {
            ["tailoring"] = {
              ["character"] = "Alder-Forever", ["op"] = "remove", ["profession"] = "tailoring",
              ["scanned_at"] = 1795651200, ["hash"] = "55555555",
            },
          },
        },
      },
    },
  },
}`
	source, err := Read([]byte(src))
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]bool{}
	for _, ob := range source.Observations {
		got[ob.Key()] = true
	}
	if len(got) != 2 || !got["alder-forever\t\ttalents"] || !got["alder-forever\ttailoring\tremove"] {
		t.Fatalf("share_crafts=false with guild_sync got %v", got)
	}
}
