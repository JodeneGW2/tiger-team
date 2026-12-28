TigerQuartermasterStrategies = {
  ["generated_at"] = 1795651200,
  ["my_nights"] = {
    "sunday",
  },
  ["nights"] = {
    {
      ["key"] = "wednesday",
      ["label"] = "Wednesday",
    },
    {
      ["key"] = "sunday",
      ["label"] = "Sun\"day",
    },
  },
  ["revision"] = "s1-0000000000000000000000000000000000000000000000000000000000000001",
  ["schema"] = 1,
  ["strategies"] = {
    {
      ["boss"] = "Kael'thas",
      ["boss_key"] = "kael'thas",
      ["confirmed_at"] = "2026-12-05T18:00:00.000Z",
      ["cooldowns"] = {
        {
          ["ability"] = "Heroism",
          ["player"] = "Brindle",
          ["when"] = "Pull",
        },
        {
          ["ability"] = "Bloodlust",
          ["note"] = "after the first ||cff00ff00 text",
          ["player"] = "Cassia",
          ["when"] = "30%",
        },
      },
      ["id"] = 2,
      ["night"] = "sunday",
      ["phases"] = {
        {
          ["lines"] = {
            "Face away.",
            "Kill {star} first.",
          },
          ["name"] = "Phase 1",
        },
      },
      ["pull_check"] = {
        ["buffs"] = {
          "Fortitude",
        },
        ["consumables"] = {},
        ["min_durability_pct"] = 80,
        ["resistances"] = {
          {
            ["min"] = 120,
            ["school"] = "fire",
          },
        },
      },
      ["summary"] = "A \"quote\", a \\ backslash and a || pipe.",
    },
    {
      ["boss"] = "Vashj",
      ["boss_key"] = "vashj",
      ["confirmed_at"] = "2026-12-04T18:00:00.000Z",
      ["cooldowns"] = {},
      ["id"] = 1,
      ["night"] = "wednesday",
      ["phases"] = {
        {
          ["lines"] = {
            "Face away.",
            "Kill {star} first.",
          },
          ["name"] = "Phase 1",
        },
      },
      ["pull_check"] = {
        ["buffs"] = {},
        ["consumables"] = {},
        ["resistances"] = {},
      },
    },
  },
}
