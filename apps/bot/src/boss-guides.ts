import type { BossGuide } from "./capabilities/player-review.ts";

function guide(boss: string, updatedOn: string, abilities: BossGuide["abilities"], ...aliases: string[]) {
  const slug = boss.toLowerCase().replaceAll(" ", "-");

  return {
    boss,
    encounterNames: [boss, ...aliases],
    checkedOn: "2026-12-24",
    sources: [
      { name: "Umbral Market", url: `https://umbralmarket.com/forever/guides/hyjal-summit/${slug}`, updatedOn: "2026-12-22" },
      { name: "Method", url: `https://www.method.gg/wow-forever/raids/hyjal-summit/${slug}`, updatedOn },
    ],
    abilities,
  };
}

export const BOSS_GUIDES = [
  guide("Bandalar", "2026-12-07", [
      {
        "name": "Wild Slash",
        "does": "Frontal Nature cone and the heaviest tank hit.",
        "jobs": {
          "tank": "Face the boss away from the raid.",
          "healer": "Keep the tank high.",
          "damage": "Stay behind the boss."
        }
      },
      {
        "name": "Force of Nature",
        "does": "Summons Treants that chase healers and ranged.",
        "jobs": {
          "tank": "The off-tank gathers them and brings them to the boss.",
          "healer": "If chased, run to the off-tank.",
          "damage": "Hit them together once the tank has them."
        },
        "disputed": "Method kills Treants first; Umbral Market hits them beside the boss."
      },
      {
        "name": "Entangling Roots",
        "does": "Magic root on random players just before Heaven's Wrath.",
        "jobs": {
          "healer": "Dispel at once."
        }
      },
      {
        "name": "Heaven's Wrath",
        "does": "Marked players explode after a delay and hurt anyone near.",
        "jobs": {
          "healer": "Heal marked players before the blast.",
          "damage": "If marked, move out, then return."
        },
        "disputed": "Umbral Market says the mark cannot be dispelled; some plans call for a dispel."
      },
      {
        "name": "Thorns Aura",
        "does": "Hurts players who hit the boss in melee.",
        "jobs": {
          "healer": "Keep group heals on melee."
        }
      }
    ]),
  guide("Ancient of Decay", "2026-12-11", [
      {
        "name": "Mycosis",
        "does": "Disease that ticks; its removal leaves a fungus patch that can infect others.",
        "jobs": {
          "healer": "Dispel only when the player is at the agreed spot.",
          "damage": "Take it to the agreed spot, then come back around the fungus."
        }
      },
      {
        "name": "Spore-Scarred",
        "does": "Stacking Nature weakness from Mycosis removal and fungus.",
        "jobs": {
          "tank": "Stay off fungus.",
          "healer": "Watch players with high stacks."
        }
      },
      {
        "name": "Putrefaction",
        "does": "The boss stops attacking while mushrooms grow under players.",
        "jobs": {
          "tank": "Move with the group, then collect the boss.",
          "healer": "Move with the group.",
          "damage": "Move with the group."
        }
      },
      {
        "name": "Spore Explosion",
        "does": "Mushrooms explode and hurt anyone close."
      },
      {
        "name": "Rotting Breath",
        "does": "Frontal cone that stacks a healing reduction.",
        "jobs": {
          "tank": "Face it away and swap.",
          "damage": "Stay behind the boss."
        },
        "disputed": "Umbral Market swaps after every breath; Method swaps at 1 or 2 stacks."
      },
      {
        "name": "Putrid Strike",
        "does": "Heavy physical tank hit.",
        "jobs": {
          "tank": "Use a defensive when healing is reduced.",
          "healer": "Keep the tank high."
        }
      }
    ]),
  guide("Time-Lost Battalion", "2026-12-11", [
      {
        "name": "Fel Kindling",
        "does": "Vaelorian: magic burn on several players that hurts those near them.",
        "jobs": {
          "healer": "Dispel at once."
        }
      },
      {
        "name": "Chaos Brand",
        "does": "Vaelorian: the branded tank drops Fel Fire on the ground.",
        "jobs": {
          "tank": "Keep moving away from the group.",
          "damage": "Stay off the fire."
        }
      },
      {
        "name": "Metamorphosis",
        "does": "Vaelorian: demon form with splashing Chaotic Attacks on random players.",
        "jobs": {
          "tank": "Be ready to taunt when it ends.",
          "healer": "Heal the targets.",
          "damage": "Spread out."
        }
      },
      {
        "name": "Curse of the Mountain",
        "does": "Basaltus: curse that roots and ticks.",
        "jobs": {
          "healer": "Remove the curse fast; mages and druids can help."
        }
      },
      {
        "name": "Boulder Toss",
        "does": "Basaltus: rolling rock in the direction the boss faces.",
        "jobs": {
          "tank": "Sidestep.",
          "healer": "Sidestep.",
          "damage": "Sidestep."
        }
      },
      {
        "name": "Avalanche Wave",
        "does": "Basaltus: raid damage and a knock-up.",
        "jobs": {
          "healer": "Top everyone up first."
        }
      },
      {
        "name": "Arcane Bloom",
        "does": "Astraea: bomb on a player that goes off when removed.",
        "jobs": {
          "healer": "Dispel only away from the group.",
          "damage": "If targeted, run out."
        },
        "disputed": "Umbral Market says a dispel makes it jump to another player."
      },
      {
        "name": "Prismatic Aegis",
        "does": "Astraea: absorb shield with raid damage and missiles.",
        "jobs": {
          "healer": "Heal the raid.",
          "damage": "Break the shield."
        }
      },
      {
        "name": "Phasic Rend",
        "does": "Astraea: stacking tank mark that hurts the raid when it ends.",
        "jobs": {
          "tank": "Watch the stacks.",
          "healer": "Prepare for the end of the mark."
        },
        "disputed": "Umbral Market swaps at 2 stacks; Method says a swap is rarely needed."
      },
      {
        "name": "Poison Spear",
        "does": "Dryad add: splashing poison and slow.",
        "jobs": {
          "healer": "Cleanse.",
          "damage": "Kill the add."
        }
      }
    ]),
  guide("Sylvestris Dusksong", "2026-12-13", [
      {
        "name": "Elune's Grace",
        "does": "Makes one of the two bosses nearly immune.",
        "jobs": {
          "tank": "Pick up Stormwraith when he lands.",
          "damage": "Hit the boss without it."
        }
      },
      {
        "name": "Charged Shot",
        "does": "Heavy tank hit with a knockback; it clears the tank's threat.",
        "jobs": {
          "tank": "The off-tank taunts at the hit.",
          "healer": "Top up the tank."
        }
      },
      {
        "name": "Ricochet",
        "does": "Arrow that jumps between nearby players.",
        "jobs": {
          "healer": "Spread, then heal the raid.",
          "damage": "Spread."
        }
      },
      {
        "name": "Rain of Arrows",
        "does": "Lasting damage area on the ground.",
        "jobs": {
          "tank": "Move the boss out of it.",
          "healer": "Leave it.",
          "damage": "Leave it."
        }
      },
      {
        "name": "Storm Leap",
        "does": "Stormwraith jumps to a random player with area damage and a slow.",
        "jobs": {
          "tank": "Collect him again.",
          "healer": "Heal the landing spot.",
          "damage": "Stay spread."
        }
      },
      {
        "name": "Ruination",
        "does": "Curse that kills if it stays.",
        "jobs": {
          "healer": "Remove the curse at once; mages and druids can help."
        }
      },
      {
        "name": "Rupture",
        "does": "Bleed on Stormwraith's tank.",
        "jobs": {
          "healer": "Heal through it."
        },
        "disputed": "Method swaps at 2 to 3 stacks; Umbral Market lists no stack swap."
      },
      {
        "name": "Lightning Aura",
        "does": "Constant pulse around Stormwraith in the final phase.",
        "jobs": {
          "healer": "Save cooldowns for it.",
          "damage": "Ranged stay out."
        }
      }
    ]),
  guide("Old Gloomlurker", "2026-12-07", [
      {
        "name": "Beseech the Mists",
        "does": "Summons a Mist-Forgotten Horror away from the boss.",
        "jobs": {
          "damage": "Find the Horror and kill it."
        },
        "disputed": "Umbral Market says raids with a very fast kill can ignore some Horrors."
      },
      {
        "name": "Writhing Agony",
        "does": "Raid-wide Nature damage for as long as a Horror lives.",
        "jobs": {
          "healer": "Group heals until the Horror dies.",
          "damage": "Kill the Horror."
        }
      },
      {
        "name": "Renewing Fog",
        "does": "A Horror heals while the boss is near it.",
        "jobs": {
          "tank": "Move the boss away from the Horror."
        }
      },
      {
        "name": "Gruesome Wail",
        "does": "Physical damage to everyone near the boss.",
        "jobs": {
          "healer": "Group heals after each cast."
        }
      },
      {
        "name": "Mournful Blow",
        "does": "Heavy physical hit that knocks the active tank far back.",
        "jobs": {
          "tank": "Put your back against a tree."
        },
        "disputed": "Method (before the December hotfixes) says it clears threat and needs a taunt swap; Umbral Market says threat stays and no swap is needed."
      },
      {
        "name": "Foglurker",
        "does": "Extra large mob that can join the fight.",
        "jobs": {
          "tank": "The second tank holds it.",
          "damage": "Do not attack it."
        }
      }
    ]),
  guide("Gharalis the Abyssal", "2026-12-13", [
      {
        "name": "Reeking Miasma",
        "does": "Slow and Nature damage to the carrier and those near; only the lake removes it.",
        "jobs": {
          "tank": "Let the other tank cover you.",
          "healer": "Heal carriers; it cannot be dispelled.",
          "damage": "Stay apart and wash it off."
        }
      },
      {
        "name": "Boiling Scream",
        "does": "Raid hit plus a bleed.",
        "jobs": {
          "healer": "Group heals."
        }
      },
      {
        "name": "Boiling Water",
        "does": "The lake is deadly for a short time after each Boiling Scream.",
        "jobs": {
          "tank": "Wait for it to stop.",
          "healer": "Wait for it to stop.",
          "damage": "Wait for it to stop."
        }
      },
      {
        "name": "Rotting Spit",
        "does": "Globs that leave damage pools.",
        "jobs": {
          "tank": "Move the boss off pools.",
          "healer": "Step out.",
          "damage": "Step out."
        }
      },
      {
        "name": "Vicious Bite",
        "does": "Heavy tank hit plus a bleed.",
        "jobs": {
          "healer": "Heal the bitten tank."
        },
        "disputed": "Method swaps after every bite; Umbral Market says one tank can take them all."
      },
      {
        "name": "Unstable Possession",
        "does": "Kathris revives Gharalis; he deals and takes more damage.",
        "jobs": {
          "tank": "Pick up each boss at once.",
          "healer": "Expect harder hits.",
          "damage": "Use cooldowns on Kathris when she appears."
        }
      }
    ], "Ghalralis the Abyssal"),
  guide("Kathris the Haunted", "2026-12-12", [
      {
        "name": "Shrouding Bolt",
        "does": "Heavy Shadow hit on the tank that also makes the next one stronger.",
        "jobs": {
          "tank": "Be at high health for it."
        },
        "disputed": "Method swaps at 1 stack; Umbral Market says the debuff ends before the next bolt and no swap is needed."
      },
      {
        "name": "Shriek",
        "does": "Raid damage and a silence.",
        "jobs": {
          "tank": "Help with interrupts.",
          "damage": "Interrupt every cast in a set order."
        }
      },
      {
        "name": "Tortured Mind",
        "does": "Curse that ends in mind control.",
        "jobs": {
          "healer": "Remove the curse at once; mages and druids can help."
        }
      },
      {
        "name": "Haunt",
        "does": "Raid-wide damage over time.",
        "jobs": {
          "healer": "Group heals."
        }
      },
      {
        "name": "Soul Tether",
        "does": "She channels in the middle while ghosts appear, and fears players near her.",
        "jobs": {
          "tank": "Move out as it starts.",
          "damage": "Move out and switch to ghosts."
        }
      },
      {
        "name": "Soul Rip",
        "does": "Marks random players; each mark bursts, leaves a pool and a ghost.",
        "jobs": {
          "healer": "Heal marked players first.",
          "damage": "If marked, run far from the raid."
        }
      },
      {
        "name": "Malady",
        "does": "Each ghost that reaches her gives stacking raid damage.",
        "jobs": {
          "healer": "Heal through one leak.",
          "damage": "Stun and kill the closest ghost first; slows do not work."
        }
      }
    ]),
  guide("Anara Chillwind", "2026-12-07", [
      {
        "name": "Lunar Fire",
        "does": "Burn on the active tank that explodes when it ends; Umbral Fire is the Shadow version.",
        "jobs": {
          "tank": "Swap on each cast; the burning tank moves away.",
          "healer": "Dispel when the tank is away from others.",
          "damage": "Stay away from the burning tank."
        }
      },
      {
        "name": "Lunar Mark",
        "does": "Magic damage on random players that leaves a burning star when removed.",
        "jobs": {
          "healer": "Dispel only outside the raid.",
          "damage": "Carry it out."
        }
      },
      {
        "name": "Umbral Mark",
        "does": "Shadow version of Lunar Mark that leaves a void with a pull.",
        "jobs": {
          "healer": "Dispel only outside the raid.",
          "damage": "Carry it out and keep a path open."
        }
      },
      {
        "name": "Starfall",
        "does": "Stars fall where players stood.",
        "jobs": {
          "tank": "Move the boss the same way each time.",
          "healer": "Move together after the cast.",
          "damage": "Move together after the cast."
        }
      },
      {
        "name": "Lunar Cascade",
        "does": "Repeated raid hits with a knockback.",
        "jobs": {
          "healer": "Top everyone up first."
        }
      },
      {
        "name": "Astral Bulwark",
        "does": "Shield against physical damage.",
        "jobs": {
          "damage": "Casters continue; melee hold cooldowns."
        }
      },
      {
        "name": "Singularity",
        "does": "Pulls the raid to a deadly centre near the end.",
        "jobs": {
          "tank": "Run out.",
          "healer": "Run out.",
          "damage": "Run out, or kill her first."
        }
      }
    ]),
  guide("Elder Minderel", "2026-12-15", [
      {
        "name": "Lunar Rage",
        "does": "Deadly pulse around a Huntress at half health.",
        "jobs": {
          "tank": "Leave her, then pick her up again.",
          "healer": "Stay out.",
          "damage": "Run out and hit the other target."
        }
      },
      {
        "name": "Lucent Beam",
        "does": "Burning ground under a random player.",
        "jobs": {
          "tank": "Move the Huntress off it.",
          "healer": "Move off.",
          "damage": "Move off."
        }
      },
      {
        "name": "Glaive",
        "does": "Bounces from the tank to players near.",
        "jobs": {
          "healer": "Stay away from the tank."
        }
      },
      {
        "name": "Berserk",
        "does": "Druid of the Claw: very strong melee hits.",
        "jobs": {
          "damage": "Stun and kill him first."
        },
        "disputed": "Umbral Market says tanks never hold him; Method has tanks hold threat and kite."
      },
      {
        "name": "Debilitate",
        "does": "Druid of the Talon: drains Ala'ro.",
        "jobs": {
          "healer": "Keep healing Ala'ro.",
          "damage": "Ranged kill them fast."
        }
      },
      {
        "name": "Thorns Aura",
        "does": "Minderel is nearly immune and reflects damage until Ala'ro is at full health.",
        "jobs": {
          "healer": "Finish healing Ala'ro when the adds are under control.",
          "damage": "Do not hit Minderel."
        }
      },
      {
        "name": "Crystallize",
        "does": "Ala'ro freezes Minderel and raises the fire damage he takes.",
        "jobs": {
          "tank": "Bring adds in.",
          "damage": "Burn the boss; fire is best."
        }
      },
      {
        "name": "Cyclone",
        "does": "Moving storm that stuns and reduces healing.",
        "jobs": {
          "tank": "Dodge it.",
          "healer": "Dodge it.",
          "damage": "Dodge it."
        }
      },
      {
        "name": "Moonfire",
        "does": "Raid burn that cannot be dispelled.",
        "jobs": {
          "healer": "Save mana for it."
        }
      },
      {
        "name": "Prismatic Affliction",
        "does": "Curse, poison and disease on players.",
        "jobs": {
          "healer": "Remove them, the curse first."
        }
      },
      {
        "name": "Faerie Fire",
        "does": "Reduces the tank's armor.",
        "disputed": "Method swaps after every cast; Umbral Market says no swap is needed."
      }
    ]),
  guide("Tracker Stillwind", "2026-12-15", [
      {
        "name": "Serrated Barb",
        "does": "Heavy bleed on several random players.",
        "jobs": {
          "healer": "Top everyone up first, then split the targets."
        }
      },
      {
        "name": "Howling Wind",
        "does": "A gentle push, then a very strong one.",
        "jobs": {
          "tank": "Take position on the ice early.",
          "healer": "Take position on the ice early.",
          "damage": "Take position on the ice early."
        }
      },
      {
        "name": "Multi-Shot",
        "does": "Cone at a random player in the fire phase.",
        "jobs": {
          "tank": "Sidestep.",
          "healer": "Sidestep.",
          "damage": "Sidestep."
        }
      },
      {
        "name": "Fiery Armaments",
        "does": "Fire phase: tank hits burn players near the tank.",
        "jobs": {
          "tank": "Face the boss away.",
          "damage": "Melee stay behind."
        }
      },
      {
        "name": "Frosted Armaments",
        "does": "Frost phase: stacking frost damage and slow on the tank.",
        "jobs": {
          "tank": "Swap.",
          "healer": "Keep healing the tank who swapped out."
        },
        "disputed": "Umbral Market swaps at about 3 stacks; Method lets the Pierce Armor swaps cover it."
      },
      {
        "name": "Freezing Arrow",
        "does": "Places Freezing Traps under players.",
        "jobs": {
          "tank": "Move the boss clear.",
          "healer": "Avoid traps.",
          "damage": "Avoid traps unless you are assigned one."
        }
      },
      {
        "name": "Pierce Armor",
        "does": "Reduces the tank's armor.",
        "jobs": {
          "tank": "Use a defensive."
        },
        "disputed": "Method swaps after each hit; Umbral Market swaps only when the tank already has frost stacks."
      },
      {
        "name": "Enrage",
        "does": "Faster and harder hits at low health.",
        "jobs": {
          "tank": "Use cooldowns.",
          "damage": "Burn the boss."
        }
      }
    ]),
  guide("Council of Thorns", "2026-12-16", [
      {
        "name": "Force of Nature",
        "does": "Sendariel: Treants that chase players.",
        "jobs": {
          "tank": "Gather them.",
          "healer": "If chased, run to the tank.",
          "damage": "Hit them together when gathered."
        }
      },
      {
        "name": "Hurricane",
        "does": "Sendariel: lasting storm that damages and slows.",
        "jobs": {
          "tank": "Move the bosses out.",
          "healer": "Leave it.",
          "damage": "Leave it."
        }
      },
      {
        "name": "Barkskin",
        "does": "Sendariel: strong shield on one ally.",
        "jobs": {
          "damage": "Switch target."
        }
      },
      {
        "name": "Tranquility",
        "does": "Mave: heals the council and Treants.",
        "jobs": {
          "tank": "Interrupt it.",
          "damage": "Interrupt it."
        }
      },
      {
        "name": "Moonfire",
        "does": "Starsong: burn on her tank that leaves a pool when removed.",
        "jobs": {
          "tank": "Step off the pool.",
          "healer": "Dispel."
        }
      },
      {
        "name": "Mass Insect Swarm",
        "does": "Starsong: poison on several players.",
        "jobs": {
          "healer": "Cure it fast."
        }
      },
      {
        "name": "Starsurge",
        "does": "Starsong: heavy tank hit.",
        "jobs": {
          "healer": "Top up her tank during the cast."
        }
      },
      {
        "name": "Maul",
        "does": "Baelin: heavy hits in bear form.",
        "jobs": {
          "tank": "Use cooldowns.",
          "healer": "Keep his tank high."
        }
      },
      {
        "name": "Tiger's Fury",
        "does": "Baelin: raises his damage in cat form.",
        "jobs": {
          "damage": "A hunter uses Tranquilizing Shot."
        }
      },
      {
        "name": "Empowering Roar",
        "does": "Baelin: permanent stacking damage bonus for allies in sight.",
        "jobs": {
          "damage": "Kill before the stacks get high."
        },
        "disputed": "Method breaks line of sight with a pillar; Umbral Market stacks the bosses and beats the timer."
      },
      {
        "name": "Stun",
        "does": "Baelin stuns himself and takes more damage.",
        "jobs": {
          "damage": "Burst him."
        }
      }
    ]),
  guide("Nythus the Dreambound", "2026-12-16", [
      {
        "name": "Crushing Embrace",
        "does": "Brambles root random players and kill them if nobody frees them.",
        "jobs": {
          "tank": "The free tank takes over if the active tank is caught.",
          "healer": "Heal trapped players at once.",
          "damage": "Kill brambles before the boss."
        },
        "disputed": "Method says stuns reset the timer; Umbral Market says brambles are immune to stuns since 16 December."
      },
      {
        "name": "Emerald Lightning",
        "does": "Hits the player who is farthest away and jumps to anyone near.",
        "jobs": {
          "healer": "Assign a healer to the bait.",
          "damage": "Assigned ranged bait it; others stay clear."
        }
      },
      {
        "name": "Breath of Decay",
        "does": "Frontal cone that stacks a Nature weakness.",
        "jobs": {
          "tank": "Face it away; swap at 1, at most 2 stacks.",
          "healer": "Stay out of the front.",
          "damage": "Stay out of the front."
        }
      },
      {
        "name": "Unstable Dream",
        "does": "Knockback, then more haste and mana but more damage taken.",
        "jobs": {
          "tank": "Taunt after the landing.",
          "healer": "Use large heals.",
          "damage": "Go back and cast freely."
        }
      },
      {
        "name": "Dreamless Waking",
        "does": "The boss is stunned and takes more damage.",
        "jobs": {
          "damage": "Clear brambles, then use cooldowns on the boss."
        }
      },
      {
        "name": "Rootbound Agony",
        "does": "Constant raid-wide Nature damage.",
        "jobs": {
          "healer": "Steady group heals."
        }
      }
    ]),
  guide("The Wild King", "2026-12-20", [
      {
        "name": "Cosmic Wrath",
        "does": "Nature casts on the active target between forms.",
        "jobs": {
          "tank": "Use a defensive.",
          "healer": "Strong single heals."
        }
      },
      {
        "name": "Dreamfall",
        "does": "Constant raid damage that starts at a boss health level.",
        "jobs": {
          "healer": "Group heals."
        }
      },
      {
        "name": "Malignancy",
        "does": "Poison on several players.",
        "jobs": {
          "healer": "Cure at once."
        }
      },
      {
        "name": "Silken Tomb",
        "does": "Webs players in place.",
        "jobs": {
          "damage": "Break the webs."
        }
      },
      {
        "name": "Chain Lightning",
        "does": "Hits the tank, then jumps to players near.",
        "jobs": {
          "tank": "Stand alone.",
          "healer": "Stay away from the tank.",
          "damage": "Stay away from the tank."
        }
      },
      {
        "name": "Savage Slam",
        "does": "Charge, then an area hit with a stun.",
        "jobs": {
          "tank": "Move out.",
          "healer": "Move out.",
          "damage": "Move out."
        }
      },
      {
        "name": "Dire Laceration",
        "does": "Stacking tank bleed that reduces healing.",
        "jobs": {
          "tank": "Swap at 1 stack.",
          "healer": "Top up the tank first."
        }
      },
      {
        "name": "Dreadful Screech",
        "does": "Fear on several players.",
        "jobs": {
          "healer": "Dispel, the tank first.",
          "damage": "Shamans use Tremor Totem."
        }
      },
      {
        "name": "Convoke the Spirits",
        "does": "Spirits chase players and explode.",
        "jobs": {
          "tank": "If chased, leave the group.",
          "healer": "If chased, leave the group.",
          "damage": "Kill spirits before the boss."
        }
      },
      {
        "name": "Wild Form",
        "does": "Final phase that combines the earlier forms.",
        "jobs": {
          "healer": "Save mana for it.",
          "damage": "Use cooldowns."
        }
      },
      {
        "name": "Assimilation",
        "does": "Pools that hurt players and heal the boss.",
        "jobs": {
          "tank": "Keep the boss away from pools.",
          "healer": "Stay out.",
          "damage": "Stay out."
        }
      }
    ], "Valdrus Blackthorne"),
] satisfies readonly (BossGuide & { readonly encounterNames: readonly string[] })[];
