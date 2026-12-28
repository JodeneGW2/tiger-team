package lua

import (
	"bytes"
	"encoding/json"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func FuzzReviewLuaStringRoundTrip(f *testing.F) {
	for _, seed := range []string{
		"", "quote \" and slash \\", "]]", "A||B", "a\nb\rc\td", "\x0012\x1f3\x7f",
		"é界🙂", "\xff", strings.Repeat("界", 20_000),
	} {
		f.Add(seed)
	}
	f.Fuzz(func(t *testing.T, value string) {
		if len(value) > 100_000 {
			t.Skip("input exceeds the test limit")
		}
		body, err := Marshal("ReviewValue", map[string]any{value: value})
		if !utf8.ValidString(value) {
			if err == nil {
				t.Fatal("the writer accepted invalid UTF-8")
			}
			return
		}
		if err != nil {
			t.Fatal(err)
		}
		lua, err := exec.LookPath("lua")
		if err != nil {
			t.Skip("Lua is available in the project Nix shell")
		}
		dir := t.TempDir()
		path := filepath.Join(dir, "value.lua")
		if err := os.WriteFile(path, body, 0o600); err != nil {
			t.Fatal(err)
		}
		script := filepath.Join(dir, "check.lua")
		if err := os.WriteFile(script, []byte(`
dofile(arg[1])
local key, value = next(ReviewValue)
assert(key == value)
io.write(value)
`), 0o600); err != nil {
			t.Fatal(err)
		}
		got, err := exec.Command(lua, script, path).Output()
		if err != nil || !bytes.Equal(got, []byte(value)) {
			t.Fatalf("Lua round trip of %d bytes returned %d bytes: %v", len(value), len(got), err)
		}
	})
}

func TestReviewLuaNonfiniteNumbers(t *testing.T) {
	for _, value := range []any{math.NaN(), math.Inf(1), math.Inf(-1), json.Number("NaN"), json.Number("Infinity")} {
		if _, err := Marshal("ReviewValue", value); err == nil {
			t.Errorf("the writer accepted %T(%v)", value, value)
		}
	}
}

func TestReviewLuaRejectsExponentThatOverflowsLuaNumber(t *testing.T) {
	if _, err := Marshal("ReviewValue", json.Number("1e309")); err == nil {
		t.Fatal("the writer accepted a number larger than the largest finite Lua number")
	}
}
