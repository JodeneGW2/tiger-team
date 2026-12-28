package combatlog

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func buildLargeCombatLog(pulls int, linesPerPull int) []byte {
	var b strings.Builder
	b.Grow(pulls * linesPerPull * 160)
	b.WriteString(line(0, `COMBAT_LOG_VERSION,20,ADVANCED_LOG_ENABLED,1,BUILD_VERSION,1.15.0,PROJECT_ID,5`))
	sec := 1.0
	for p := 0; p < pulls; p++ {
		// Trash lines between pulls (ignored once ENCOUNTER_START seen)
		for i := 0; i < 100; i++ {
			sec += 0.05
			b.WriteString(dmg(sec, mage, boss, 116, "Frostbolt", 1200, 0))
		}
		b.WriteString(start(sec, 1107+p, "Gluth, the Devourer"))
		for i := 0; i < linesPerPull; i++ {
			sec += 0.02
			switch i % 10 {
			case 0, 1:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_DAMAGE,%s,%s,116,"Frostbolt",0x10,%s,0000000000000000,10000,10000,0,0,0,0,0,0,100,100,123.45,678.90,533,1.23,60,1850,0,16,0,0,0,nil,nil,nil`, mage, boss, mage)))
			case 2, 3:
				b.WriteString(line(sec, fmt.Sprintf(`SWING_DAMAGE,%s,%s,%s,0000000000000000,500000,500000,0,0,0,0,0,0,0,0,100.00,200.00,533,0.50,63,1400,-1,1,0,0,0,nil,nil,nil`, boss, tank, boss)))
			case 4, 5:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_HEAL,%s,%s,2061,"Flash Heal",0x2,%s,0000000000000000,8000,10000,0,0,0,0,0,0,100,100,123.45,678.90,533,1.23,60,2100,300,0,nil`, priest, tank, priest)))
			case 6:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_AURA_APPLIED,%s,%s,29484,"Web Spray",0x8,DEBUFF`, boss, mage)))
			case 7:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_DISPEL,%s,%s,527,"Dispel Magic",0x2,29484,"Web Spray",0x8,DEBUFF`, priest, mage)))
			case 8:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_CAST_SUCCESS,%s,%s,116,"Frostbolt",0x10`, mage, boss)))
			case 9:
				b.WriteString(line(sec, fmt.Sprintf(`SPELL_AURA_REMOVED,%s,%s,29484,"Web Spray",0x8,DEBUFF`, boss, mage)))
			}
		}
		b.WriteString(died(sec, mage))
		b.WriteString(end(sec+1, 1107+p, "Gluth, the Devourer", p%2))
		sec += 5
	}
	return []byte(b.String())
}

func BenchmarkParse50kLines(b *testing.B) {
	data := buildLargeCombatLog(10, 5000)
	opts := Options{Location: loc, Year: 2026}
	b.SetBytes(int64(len(data)))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		pulls, err := Parse(bytes.NewReader(data), opts)
		if err != nil || len(pulls) != 10 {
			b.Fatalf("Parse failed: pulls=%d err=%v", len(pulls), err)
		}
	}
}

func BenchmarkRenderRecapData(b *testing.B) {
	data := buildLargeCombatLog(20, 500)
	pulls, err := Parse(bytes.NewReader(data), Options{Location: loc, Year: 2026})
	if err != nil {
		b.Fatal(err)
	}
	summary := NewSummary(pulls, time.Unix(1765000000, 0))
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		out, err := RenderRecapData(summary)
		if err != nil || len(out) == 0 {
			b.Fatalf("RenderRecapData failed: %v", err)
		}
	}
}

func BenchmarkTailIdlePoll(b *testing.B) {
	dir := b.TempDir()
	path := filepath.Join(dir, "WoWCombatLog.txt")
	if err := os.WriteFile(path, []byte(wipeLog()), 0o644); err != nil {
		b.Fatal(err)
	}
	tail := NewTail(Options{Location: loc, Year: 2026})
	now := time.Date(2026, 12, 6, 20, 5, 0, 0, loc)
	if _, err := tail.Poll(path, now); err != nil {
		b.Fatal(err)
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := tail.Poll(path, now); err != nil {
			b.Fatal(err)
		}
	}
}
