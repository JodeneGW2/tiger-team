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

const cleanBoss = `Creature-0-4395-533-1-15956-0000A1,"Boss",0x10a48,0x0`

// adv makes an advanced block of n fields: two GUIDs, whole numbers, then the position, the facing and the level.
func adv(n int) string {
	fields := []string{"Creature-0-4395-533-1-15956-0000A1", "Player-4395-0002"}

	for len(fields) < n-5 {
		fields = append(fields, "100")
	}

	return strings.Join(append(fields, "100.5", "200.5", "1234", "3.14", "63"), ",")
}

func takenOf(t *testing.T, text string) map[string]int64 {
	t.Helper()

	pulls := parse(t, text)

	if len(pulls) != 1 {
		t.Fatalf("pulls %+v", pulls)
	}

	got := map[string]int64{}

	for _, a := range pulls[0].Taken {
		got[a.Spell] = a.Total
	}

	return got
}

func TestDamageSuffixLayouts(t *testing.T) {
	text := start(0, 9, "Boss") +
		// 10 fields: amount, overkill, school, resisted, blocked, absorbed, critical, glancing, crushing, isOffHand.
		// The school is 32 and must not be read as overkill.
		line(1, fmt.Sprintf(`SPELL_DAMAGE,%s,%s,1,"Shadow",0x20,900,100,32,0,0,0,nil,nil,nil,false`, cleanBoss, mage)) +
		// 11 fields: baseAmount after the amount.
		line(2, fmt.Sprintf(`SPELL_DAMAGE,%s,%s,2,"Fire",0x4,700,650,50,4,0,0,0,nil,nil,nil,false`, cleanBoss, mage)) +
		// 9 fields.
		line(3, fmt.Sprintf(`SPELL_DAMAGE,%s,%s,3,"Frost",0x10,500,0,16,0,0,0,nil,nil,nil`, cleanBoss, mage)) +
		end(5, 9, "Boss", 0)

	got := takenOf(t, text)

	if got["Shadow"] != 800 || got["Fire"] != 650 || got["Frost"] != 500 {
		t.Fatalf("taken %+v", got)
	}
}

func TestAdvancedBlockOfAnyLength(t *testing.T) {
	for _, n := range []int{16, 17, 18, 19} {
		text := start(0, 9, "Boss") +
			line(1, fmt.Sprintf(`ENVIRONMENTAL_DAMAGE,%s,%s,Lava,%s,700,100,4,0,0,0,nil,nil,nil`, nobody, tank, adv(n))) +
			line(2, fmt.Sprintf(`SPELL_DAMAGE,%s,%s,1,"Fire",0x4,%s,900,100,4,0,0,0,nil,nil,nil`, cleanBoss, mage, adv(n))) +
			line(3, fmt.Sprintf(`SPELL_DAMAGE,%s,%s,2,"Shadow",0x20,%s,700,650,50,32,0,0,0,nil,nil,nil,false`, cleanBoss, mage, adv(n))) +
			line(4, fmt.Sprintf(`SWING_DAMAGE,%s,%s,%s,300,0,1,0,0,0,nil,nil,nil,false`, cleanBoss, mage, adv(n))) +
			line(5, fmt.Sprintf(`SPELL_HEAL,%s,%s,1,"Renew",0x2,%s,400,100,0,nil`, priest, mage, adv(n))) +
			end(6, 9, "Boss", 0)

		pulls := parse(t, text)

		if len(pulls) != 1 {
			t.Fatalf("%d fields: pulls %+v", n, pulls)
		}

		got := map[string]int64{}

		for _, a := range pulls[0].Taken {
			got[a.Spell] = a.Total
		}

		if got["Environment: Lava"] != 600 || got["Fire"] != 800 || got["Shadow"] != 650 || got["Melee"] != 300 {
			t.Fatalf("%d fields: taken %+v", n, got)
		}

		if len(pulls[0].Healing) != 1 || pulls[0].Healing[0].Total != 300 {
			t.Fatalf("%d fields: healing %+v", n, pulls[0].Healing)
		}
	}
}

func TestAdvancedBlockWithoutPositionStillFits(t *testing.T) {
	// A block with no field that has a dot is found by its length.
	block := strings.Repeat("Player-4395-0002,", 1) + strings.Repeat("7,", 16)
	text := start(0, 9, "Boss") +
		line(1, fmt.Sprintf(`SPELL_DAMAGE,%s,%s,1,"Fire",0x4,%s900,100,4,0,0,0,nil,nil,nil`, cleanBoss, mage, block)) +
		end(2, 9, "Boss", 0)

	if got := takenOf(t, text); got["Fire"] != 800 {
		t.Fatalf("taken %+v", got)
	}
}

func TestNegativeAmountsDoNotPanic(t *testing.T) {
	text := start(0, 9, "Boss") +
		line(1, fmt.Sprintf(`SPELL_HEAL,%s,%s,1,"Renew",0x2,-500,0,0,nil`, priest, mage)) +
		line(2, fmt.Sprintf(`SPELL_HEAL,%s,%s,1,"Renew",0x2,-500,-100,0,nil`, priest, mage)) +
		line(3, fmt.Sprintf(`SPELL_DAMAGE,%s,%s,1,"Fire",0x4,-900,0,4,0,0,0,nil,nil,nil`, cleanBoss, mage)) +
		line(4, fmt.Sprintf(`SPELL_DAMAGE,%s,%s,1,"Fire",0x4,800,0,4,0,0,0,nil,nil,nil`, mage, cleanBoss)) +
		end(5, 9, "Boss", 0)

	pulls := parse(t, text)

	if len(pulls) != 1 || len(pulls[0].Healing) != 0 {
		t.Fatalf("pulls %+v", pulls)
	}

	if len(pulls[0].Taken) != 1 || pulls[0].Taken[0].Total != 0 {
		t.Fatalf("taken %+v", pulls[0].Taken)
	}

	pulls = parse(t, strings.Replace(text, "-500,-100", "500,-100", 1))
	if len(pulls) != 1 || len(pulls[0].Healing) != 1 || pulls[0].Healing[0].Total != 500 || pulls[0].Healing[0].OverPct != 0 {
		t.Fatalf("negative overheal changed healing: %+v", pulls)
	}
}

func TestInvalidTimestampDoesNotMoveTheYear(t *testing.T) {
	p := NewParser(Options{Location: loc, Year: 2026})

	for _, text := range []string{
		"12/31 23:00:00.000  ENCOUNTER_START,1,\"A\",9,10,1\n",
		"1/1 99:99:99.000  ENCOUNTER_START,2,\"B\",9,10,1\n",
		"1/40 00:00:00.000  ENCOUNTER_START,2,\"B\",9,10,1\n",
		"0/5 00:00:00.000  ENCOUNTER_START,2,\"B\",9,10,1\n",
		"1/2 aa:00:00.000  ENCOUNTER_START,2,\"B\",9,10,1\n",
		"1/2 00:00:00.xyz  ENCOUNTER_START,2,\"B\",9,10,1\n",
		"1/2/xxxx 00:00:00.000  ENCOUNTER_START,2,\"B\",9,10,1\n",
	} {
		before := [2]int{p.year, p.lastMonth}

		if _, err := p.Feed(bufioReader(text), true); err != nil {
			t.Fatal(err)
		}

		if after := [2]int{p.year, p.lastMonth}; text[0] != '1' || text[1] != '2' {
			if after != before {
				t.Fatalf("%q changed the year or the month: %v to %v", text, before, after)
			}
		}
	}

	if p.year != 2026 || p.lastMonth != 12 {
		t.Fatalf("year %d, last month %d", p.year, p.lastMonth)
	}

	if p.Bad != 6 {
		t.Fatalf("bad lines %d", p.Bad)
	}

	// The next good line of the same night is still in 2026.
	if _, err := p.Feed(bufioReader("12/31 23:30:00.000  ENCOUNTER_END,1,\"A\",9,10,1,1800000\n"), true); err != nil {
		t.Fatal(err)
	}

	pulls := p.Take()

	if len(pulls) != 1 || pulls[0].StartedAt != time.Date(2026, 12, 31, 23, 0, 0, 0, loc).Unix() || pulls[0].DurationMS != 1800000 {
		t.Fatalf("pulls %+v", pulls)
	}
}

func TestNewYearRolloverAcrossMonths(t *testing.T) {
	text := `12/31 23:59:59.000  ENCOUNTER_START,1,"A",9,10,1` + "\n" +
		`1/1 00:00:01.000  ENCOUNTER_END,1,"A",9,10,1,2000` + "\n" +
		`1/1 00:10:00.000  ENCOUNTER_START,2,"B",9,10,1` + "\n" +
		`1/1 00:10:05.000  ENCOUNTER_END,2,"B",9,10,1,5000` + "\n" +
		`2/3 20:00:00.000  ENCOUNTER_START,3,"C",9,10,1` + "\n" +
		`2/3 20:00:05.000  ENCOUNTER_END,3,"C",9,10,1,5000` + "\n"

	pulls := parse(t, text)

	if len(pulls) != 3 {
		t.Fatalf("pulls %d", len(pulls))
	}

	for i, want := range []time.Time{
		time.Date(2026, 12, 31, 23, 59, 59, 0, loc),
		time.Date(2027, 1, 1, 0, 10, 0, 0, loc),
		time.Date(2027, 2, 3, 20, 0, 0, 0, loc),
	} {
		if pulls[i].StartedAt != want.Unix() {
			t.Fatalf("pull %d started %v, want %v", i, time.Unix(pulls[i].StartedAt, 0).UTC(), want)
		}
	}

	if pulls[0].DurationMS != 2000 {
		t.Fatalf("duration %d", pulls[0].DurationMS)
	}
}

func TestFirstLineBeforeNewYearUsesTheYearBefore(t *testing.T) {
	// The log was last written on 1 January 2027, and its first line is from 31 December.
	p := NewParser(Options{Location: loc, Reference: time.Date(2027, 1, 1, 0, 30, 0, 0, loc)})
	text := `12/31 23:59:50.000  ENCOUNTER_START,1,"A",9,10,1` + "\n" +
		`1/1 00:00:10.000  ENCOUNTER_END,1,"A",9,10,1,20000` + "\n"

	if _, err := p.Feed(bufioReader(text), true); err != nil {
		t.Fatal(err)
	}

	pulls := p.Take()

	if len(pulls) != 1 || pulls[0].StartedAt != time.Date(2026, 12, 31, 23, 59, 50, 0, loc).Unix() || pulls[0].DurationMS != 20000 {
		t.Fatalf("pulls %+v", pulls)
	}

	// A log of the same year keeps the year of the file.
	p = NewParser(Options{Location: loc, Reference: time.Date(2026, 12, 7, 0, 0, 0, 0, loc)})

	if _, err := p.Feed(bufioReader(`12/6 20:00:00.000  ENCOUNTER_START,1,"A",9,10,1`+"\n"+`12/6 20:00:10.000  ENCOUNTER_END,1,"A",9,10,1,10000`+"\n"), true); err != nil {
		t.Fatal(err)
	}

	if pulls := p.Take(); len(pulls) != 1 || pulls[0].StartedAt != time.Date(2026, 12, 6, 20, 0, 0, 0, loc).Unix() {
		t.Fatalf("pulls %+v", pulls)
	}
}

func TestTailFirstReadUsesTheFileTimeForTheYear(t *testing.T) {
	path := filepath.Join(t.TempDir(), "WoWCombatLog.txt")
	writeFile(t, path, `12/31 23:59:50.000  ENCOUNTER_START,1,"A",9,10,1`+"\n"+`1/1 00:00:10.000  ENCOUNTER_END,1,"A",9,10,1,20000`+"\n")

	modified := time.Date(2027, 1, 1, 0, 1, 0, 0, loc)

	if err := os.Chtimes(path, modified, modified); err != nil {
		t.Fatal(err)
	}

	tail := NewTail(Options{Location: loc})

	if n := poll(t, tail, path); n != 1 || tail.Pulls()[0].StartedAt != time.Date(2026, 12, 31, 23, 59, 50, 0, loc).Unix() {
		t.Fatalf("pulls %d %+v", n, tail.Pulls())
	}
}

func TestLineLongerThanTheBufferSpansReads(t *testing.T) {
	long := "12/6 20:00:01.000  SPELL_DAMAGE," + strings.Repeat("x", 3*lineBuffer) + "\n"
	text := start(0, 1, "Boss") + long + dmg(2, boss, tank, 1, "Hit", 10, -1) + end(3, 1, "Boss", 1)

	// The first read ends inside of the long line, and the second read has the rest of it.
	cut := strings.Index(text, "xxxx") + 2*lineBuffer

	p := NewParser(Options{Location: loc, Year: 2026})
	used, err := p.Feed(bufioReader(text[:cut]), false)

	if err != nil {
		t.Fatal(err)
	}

	if used <= 0 || !p.skipping {
		t.Fatalf("used %d, skipping %v", used, p.skipping)
	}

	if _, err := p.Feed(bufioReader(text[used:]), true); err != nil {
		t.Fatal(err)
	}

	p.Close()

	pulls := p.Take()

	if len(pulls) != 1 || p.Bad != 1 || len(pulls[0].Taken) != 1 {
		t.Fatalf("bad %d, pulls %+v", p.Bad, pulls)
	}
}

func TestTailKeepsLineBoundariesAroundALongLine(t *testing.T) {
	path := filepath.Join(t.TempDir(), "WoWCombatLog.txt")
	tail := NewTail(Options{Location: loc, Year: 2026})
	first := start(0, 1, "One") + dmg(1, boss, tank, 1, "Hit", 10, -1) + end(2, 1, "One", 1)

	// The game is in the middle of a very long line with no line end.
	writeFile(t, path, first+"12/6 20:00:03.000  SPELL_DAMAGE,"+strings.Repeat("x", 2*lineBuffer))

	if n := poll(t, tail, path); n != 1 {
		t.Fatalf("pulls %d", n)
	}

	appendFile(t, path, strings.Repeat("y", lineBuffer))

	if n := poll(t, tail, path); n != 0 {
		t.Fatalf("pulls %d", n)
	}

	appendFile(t, path, "tail of the long line\n"+start(10, 2, "Two")+dmg(11, boss, tank, 1, "Hit", 10, -1)+end(12, 2, "Two", 0))

	if n := poll(t, tail, path); n != 1 || len(tail.Pulls()) != 2 || tail.Pulls()[1].Boss != "Two" || len(tail.Pulls()[1].Taken) != 1 {
		t.Fatalf("pulls %d %+v", n, tail.Pulls())
	}

	info, _ := os.Stat(path)

	if tail.offset != info.Size() {
		t.Fatalf("offset %d, size %d", tail.offset, info.Size())
	}
}

func TestTailSkipsTheRestOfALineAfterASeekUntilTheLineEnds(t *testing.T) {
	path := filepath.Join(t.TempDir(), "WoWCombatLog.txt")
	tail := NewTail(Options{Location: loc, Year: 2026})

	// The first read starts in the middle of a line that has no line end yet.
	tail.parser = NewParser(Options{Location: loc, Year: 2026})
	tail.path = path
	tail.parser.SkipPartialLine()

	writeFile(t, path, "rest of a line that the seek cut")

	info, _ := os.Stat(path)
	tail.info = info

	if n := poll(t, tail, path); n != 0 {
		t.Fatalf("pulls %d", n)
	}

	appendFile(t, path, " and its end\n"+start(0, 1, "One")+dmg(1, boss, tank, 1, "Hit", 10, -1)+end(2, 1, "One", 1))

	if n := poll(t, tail, path); n != 1 || tail.Pulls()[0].Boss != "One" {
		t.Fatalf("pulls %d %+v", n, tail.Pulls())
	}

	if tail.parser.Bad != 0 {
		t.Fatalf("the cut line was read as %d bad lines", tail.parser.Bad)
	}
}

func TestSplitFieldsWithEscapedQuotes(t *testing.T) {
	cases := []struct {
		in   string
		want []string
	}{
		{`a,"Boss \"The, Great\"",b`, []string{`a`, `"Boss \"The, Great\""`, `b`}},
		{`"10\" Pipe",x,y`, []string{`"10\" Pipe"`, `x`, `y`}},
		{`"Back\\",x`, []string{`"Back\\"`, `x`}},
		{`"a,b",c`, []string{`"a,b"`, `c`}},
		{`"Name, with "comma", and (brackets, [x])",z`, []string{`"Name, with "comma", and (brackets, [x])"`, `z`}},
	}

	for _, c := range cases {
		raw := splitFields(nil, []byte(c.in))
		got := make([]string, len(raw))
		for i, b := range raw {
			got[i] = string(b)
		}

		if strings.Join(got, "|") != strings.Join(c.want, "|") || len(got) != len(c.want) {
			t.Fatalf("%q: got %q, want %q", c.in, got, c.want)
		}
	}

	for in, want := range map[string]string{`"Boss \"The, Great\""`: `Boss "The, Great"`, `"10\" Pipe"`: `10" Pipe`, `"Back\\"`: `Back\`, `"plain"`: `plain`} {
		if got := string(unquoteBytes([]byte(in))); got != want {
			t.Fatalf("unquote(%s) = %q, want %q", in, got, want)
		}
	}

	text := start(0, 9, `Boss "The, Great"`) +
		line(1, fmt.Sprintf(`SPELL_DAMAGE,%s,%s,1,"10\" Pipe, Big",0x4,900,0,4,0,0,0,nil,nil,nil`, cleanBoss, mage)) +
		end(2, 9, "Boss", 0)

	if got := takenOf(t, strings.Replace(text, `"Boss \"The, Great\""`, `"Boss"`, 1)); got[`10" Pipe, Big`] != 900 {
		t.Fatalf("taken %+v", got)
	}
}

func TestTailSortsPullsFromAnOlderLog(t *testing.T) {
	dir := t.TempDir()
	newer := filepath.Join(dir, "WoWCombatLog-120626_210000.txt")
	older := filepath.Join(dir, "WoWCombatLog-120626_200000.txt")
	tail := NewTail(Options{Location: loc, Year: 2026})

	writeFile(t, newer, start(600, 2, "Late")+end(610, 2, "Late", 1))

	if n := poll(t, tail, newer); n != 1 {
		t.Fatalf("pulls %d", n)
	}

	writeFile(t, older, start(0, 1, "Early")+end(10, 1, "Early", 1))

	if n := poll(t, tail, older); n != 1 {
		t.Fatalf("pulls %d", n)
	}

	pulls := tail.Pulls()

	if len(pulls) != 2 || pulls[0].Boss != "Early" || pulls[1].Boss != "Late" {
		t.Fatalf("pulls %+v", pulls)
	}

	summary := NewSummary(tail.Pulls(), time.Unix(10, 0))

	if summary.Pulls[0].Boss != "Late" {
		t.Fatalf("summary %+v", summary.Pulls)
	}

	// A summary of pulls in any order has the newest first.
	mixed := NewSummary([]Pull{{Boss: "B", StartedAt: 20}, {Boss: "A", StartedAt: 10}, {Boss: "C", StartedAt: 30}}, time.Unix(1, 0))

	if mixed.Pulls[0].Boss != "C" || mixed.Pulls[2].Boss != "A" {
		t.Fatalf("mixed %+v", mixed.Pulls)
	}
}

func TestTailDoesNotCloseAnIdlePullBeforeTheEndOfTheLog(t *testing.T) {
	old := burstBytes
	t.Cleanup(func() { burstBytes = old })

	path := filepath.Join(t.TempDir(), "WoWCombatLog.txt")
	big := `Creature-0-4395-533-1-2-0000B2,"Big Boss",0x10a48,0x0`

	var b strings.Builder

	longest := 0

	add := func(s string) {
		longest = max(longest, len(s))
		b.WriteString(s)
	}

	// The pull is long and has a death in the first lines, so it can close as soon as it looks idle.
	for sec := 0.0; sec <= 40; sec += 10 {
		add(swing(sec, big, tank, 300, -1))
	}

	add(died(41, tank))

	for sec := 42.0; sec <= 130; sec++ {
		add(swing(sec, big, tank, 300, -1))
	}

	writeFile(t, path, b.String())

	// Each burst reads about one line, so eight bursts do not reach the end of the log.
	burstBytes = int64(longest) + 1
	tail := NewTail(Options{Location: loc, Year: 2026})
	late := time.Date(2026, 12, 6, 23, 0, 0, 0, loc)

	if n, err := tail.Poll(path, late); err != nil || n != 0 {
		t.Fatalf("the pull closed before the end of the log: %d %v", n, err)
	}

	total := 0

	for i := 0; i < 40 && total == 0; i++ {
		n, err := tail.Poll(path, late)

		if err != nil {
			t.Fatal(err)
		}

		total += n
	}

	if total != 1 || !tail.Pulls()[0].Inferred {
		t.Fatalf("the idle pull did not close at the end of the log: %d %+v", total, tail.Pulls())
	}
}

func TestEncounterEndWithoutStartEndsTheFallback(t *testing.T) {
	big := `Creature-0-4395-533-1-2-0000B2,"Big Boss",0x10a48,0x0`

	var b strings.Builder

	b.WriteString(end(0, 1, "Old", 1))

	for sec := 1.0; sec <= 60; sec += 5 {
		b.WriteString(swing(sec, big, tank, 300, -1))
	}

	b.WriteString(died(61, tank))

	if pulls := parse(t, b.String()); len(pulls) != 0 {
		t.Fatalf("a log with encounter lines guessed pulls: %+v", pulls)
	}
}

func TestParserCollectionsStayBounded(t *testing.T) {
	p := NewParser(Options{Location: loc, Year: 2026})

	// A name that is much longer than the limit is not kept as a key, and the clean copy is short.
	huge := strings.Repeat("n", 60000)
	cleaned := p.name(huge)

	if len(cleaned) > nameLimit {
		t.Fatalf("name has %d bytes", len(cleaned))
	}

	for key := range p.names {
		if len(key) > internKeyLimit {
			t.Fatalf("key of %d bytes", len(key))
		}
	}

	a := newAcc(0)
	q := NewParser(Options{Location: loc, Year: 2026})

	for i := 0; i < 3*maxPlayers; i++ {
		q.cast(a, bytes.Split([]byte(fmt.Sprintf(`Player-1-%d,"P-R",0x1,0x0,0000,nil,0x0,0x0,1,"Feign Death"`, i)), []byte(",")), 1000)
	}

	if len(a.feign) > maxPlayers {
		t.Fatalf("feign has %d players", len(a.feign))
	}
}

func TestRenderKeepsAsManyNewPullsAsFit(t *testing.T) {
	var pulls []Pull

	for i := 0; i < MaxPulls; i++ {
		pull := Pull{Boss: fmt.Sprintf("Boss %d", i), Result: ResultWipe, StartedAt: int64(i), Deaths: []Death{}, Taken: []Ability{}, Players: []PlayerTaken{}, Healing: []Healer{}, Damage: []Dealer{}, Cooldowns: []Cooldown{}}

		for j := 0; j < 400; j++ {
			pull.Taken = append(pull.Taken, Ability{Spell: fmt.Sprintf("A long spell name number %d", j), Source: "A source of damage", Total: int64(j), Hits: j, Max: int64(j), Targets: 3})
		}

		pulls = append(pulls, pull)
	}

	summary := NewSummary(pulls, time.Unix(1, 0))
	data, err := RenderRecapData(summary)

	if err != nil || len(data) > MaxFile {
		t.Fatalf("size %d, error %v", len(data), err)
	}

	kept := 0

	for i := range summary.Pulls {
		if strings.Contains(string(data), fmt.Sprintf(`"Boss %d"`, MaxPulls-1-i)) {
			kept++
		}
	}

	more := summary
	more.Pulls = summary.Pulls[:kept+1]

	bigger, err := render(more)

	if err != nil || len(bigger) <= MaxFile || kept == 0 {
		t.Fatalf("kept %d pulls, but %d pulls need %d bytes", kept, kept+1, len(bigger))
	}
}
