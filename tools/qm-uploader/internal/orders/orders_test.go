package orders

import (
	"fmt"
	"strconv"
	"strings"
	"testing"
	"time"
)

const installIDText = "valid-install-owner"

func save(queue string) []byte {
	return []byte(`TigerQuartermasterDB={["install_id"]="` + installIDText + `",["orders"]={["v"]=1,["opt_in"]=true,["queue"]={` + queue + `}}}`)
}

func create(id, key, recipe, note string, quantity int) string {
	return `{["id"]="` + id + `",["op"]="create",["request_key"]="` + key + `",["recipe"]="` + recipe +
		`",["quantity"]=` + strconv.Itoa(quantity) + `,["materials"]="have",["note"]="` + note + `"}`
}

func pad(n int) string { return fmt.Sprintf("%04d", n) }

func TestReadNeedsTheMarkerAndTheVersion(t *testing.T) {
	for name, src := range map[string]string{
		"no table":     `TigerQuartermasterDB={["install_id"]="` + installIDText + `"}`,
		"old version":  `TigerQuartermasterDB={["install_id"]="` + installIDText + `",["orders"]={["v"]=2,["opt_in"]=true,["queue"]={` + create("cmd-create-0001", "request-key-0001", "Flask", "", 1) + `}}}`,
		"no marker":    `TigerQuartermasterDB={["install_id"]="` + installIDText + `",["orders"]={["v"]=1,["queue"]={` + create("cmd-create-0001", "request-key-0001", "Flask", "", 1) + `}}}`,
		"marker false": `TigerQuartermasterDB={["install_id"]="` + installIDText + `",["orders"]={["v"]=1,["opt_in"]=false,["queue"]={` + create("cmd-create-0001", "request-key-0001", "Flask", "", 1) + `}}}`,
	} {
		out, err := Read([]byte(src))
		if err != nil || out.OptIn || len(out.Commands) != 0 || len(out.IDs) != 0 {
			t.Fatalf("%s: opt in %t, commands %v, ids %v, err %v", name, out.OptIn, out.Commands, out.IDs, err)
		}
	}
}

func TestReadNeedsAValidInstallID(t *testing.T) {
	if _, err := Read([]byte(`TigerQuartermasterDB={["install_id"]="short",["orders"]={["v"]=1}}`)); err == nil {
		t.Fatal("a save without an install ID was accepted")
	}
}

func TestReadKeepsTheQueueOrderAndBoundsOnePass(t *testing.T) {
	var entries []string
	for n := 1; n <= MaxQueue+5; n++ {
		entries = append(entries, create("cmd-create-"+pad(n), "request-key-"+pad(n), "Flask", "", 1))
	}
	out, err := Read(save(strings.Join(entries, ",")))
	if err != nil {
		t.Fatal(err)
	}
	if len(out.Commands) != MaxQueue || len(out.IDs) != MaxQueue+5 {
		t.Fatalf("commands %d ids %d", len(out.Commands), len(out.IDs))
	}
	if out.Commands[0].ID != "cmd-create-0001" || out.Commands[MaxQueue-1].ID != "cmd-create-"+pad(MaxQueue) {
		t.Fatalf("queue order was lost: %s %s", out.Commands[0].ID, out.Commands[MaxQueue-1].ID)
	}
	var many []string
	for n := 1; n <= maxScanned+1; n++ {
		many = append(many, create("cmd-create-"+pad(n), "request-key-"+pad(n), "Flask", "", 1))
	}
	if _, err := Read(save(strings.Join(many, ","))); err == nil {
		t.Fatal("an outbox above the scan bound was accepted")
	}
}

func TestReadNamesTheProblemOfEveryCommandThatCannotBeSent(t *testing.T) {
	cases := map[string]struct {
		entry  string
		reason string
	}{
		"quantity":  {`{["id"]="cmd-create-0001",["op"]="create",["request_key"]="request-key-0001",["recipe"]="Flask",["quantity"]=21,["materials"]="have"}`, "invalid_quantity"},
		"materials": {`{["id"]="cmd-create-0001",["op"]="create",["request_key"]="request-key-0001",["recipe"]="Flask",["quantity"]=1,["materials"]="some"}`, "invalid_materials"},
		"recipe":    {`{["id"]="cmd-create-0001",["op"]="create",["request_key"]="request-key-0001",["recipe"]=" ",["quantity"]=1,["materials"]="have"}`, "invalid_recipe"},
		"key":       {`{["id"]="cmd-create-0001",["op"]="create",["request_key"]="short",["recipe"]="Flask",["quantity"]=1,["materials"]="have"}`, "invalid_request_key"},
		"target":    {`{["id"]="cmd-create-0001",["op"]="create",["request_key"]="request-key-0001",["recipe"]="Flask",["quantity"]=1,["materials"]="have",["target_member_id"]="12"}`, "invalid_target"},
		"note":      {`{["id"]="cmd-create-0001",["op"]="create",["request_key"]="request-key-0001",["recipe"]="Flask",["quantity"]=1,["materials"]="have",["note"]="` + strings.Repeat("x", MaxNote+1) + `"}`, "invalid_note"},
		"id":        {`{["id"]="short",["op"]="claim",["order_id"]="wo_0123456789abcdef0123456789abcdef"}`, "invalid_command_id"},
		"order":     {`{["id"]="cmd-claim-0001",["op"]="claim",["order_id"]="wo_12"}`, "invalid_order_id"},
		"op":        {`{["id"]="cmd-claim-0001",["op"]="trade",["order_id"]="wo_0123456789abcdef0123456789abcdef"}`, "unknown_command"},
	}
	for name, item := range cases {
		out, err := Read(save(item.entry))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got := out.Commands[0].Problem; got != item.reason {
			t.Fatalf("%s: problem %q, want %q", name, got, item.reason)
		}
	}
}

func TestReadRefusesBothCommandsOfADuplicateID(t *testing.T) {
	entry := create("cmd-create-0001", "request-key-0001", "Flask", "", 1)
	out, err := Read(save(entry + "," + entry))
	if err != nil {
		t.Fatal(err)
	}
	for _, command := range out.Commands {
		if command.Problem != "duplicate_command_id" {
			t.Fatalf("command %+v", command)
		}
	}
}

func TestDigestAndCreateBodyFollowTheCommand(t *testing.T) {
	out, err := Read(save(create("cmd-create-0001", "request-key-0001", "Flask of the Titans", "for the raid", 2)))
	if err != nil {
		t.Fatal(err)
	}
	command := out.Commands[0]
	body, ok := command.CreateBody()
	if !ok || body.RequestKey != "request-key-0001" || body.Quantity != 2 || body.Materials != "have" || body.Note != "for the raid" {
		t.Fatalf("create body %+v %t", body, ok)
	}
	same := out.Commands[0]
	if command.Digest() != same.Digest() || command.Digest() == "" {
		t.Fatal("the digest of one command is not stable")
	}
	changed := command
	changed.Note = "for the other raid"
	if command.Digest() == changed.Digest() {
		t.Fatal("a changed command kept its digest")
	}
	claim := Command{ID: "cmd-claim-0001", Op: OpClaim, OrderID: "wo_0123456789abcdef0123456789abcdef"}
	if _, ok := claim.CreateBody(); ok {
		t.Fatal("a claim produced a create body")
	}
	broken := command
	broken.Problem = "invalid_note"
	if _, ok := broken.CreateBody(); ok {
		t.Fatal("a command with a problem produced a create body")
	}
}

func TestOrderValidationNamesEveryBadField(t *testing.T) {
	at := time.Unix(1795651200, 0).UTC().Format(time.RFC3339)
	good := Order{
		ID: "wo_0123456789abcdef0123456789abcdef", State: "open", RequesterID: "123456789012345678",
		Profession: "alchemy", RecipeKey: "12345", RecipeName: "Flask of the Titans",
		Quantity: 2, Materials: "have", CreatedAt: at, UpdatedAt: at, ExpiresAt: at,
	}
	if err := good.Validate(); err != nil {
		t.Fatal(err)
	}
	for name, mutate := range map[string]func(*Order){
		"id":         func(o *Order) { o.ID = "wo_12" },
		"state":      func(o *Order) { o.State = "flying" },
		"requester":  func(o *Order) { o.RequesterID = "12" },
		"profession": func(o *Order) { o.Profession = "Alchemy" },
		"key":        func(o *Order) { o.RecipeKey = "" },
		"name":       func(o *Order) { o.RecipeName = "Flask\u0000" },
		"quantity":   func(o *Order) { o.Quantity = 0 },
		"materials":  func(o *Order) { o.Materials = "some" },
		"note":       func(o *Order) { note := strings.Repeat("x", MaxNote+1); o.Note = &note },
		"created":    func(o *Order) { o.CreatedAt = "yesterday" },
		"crafter":    func(o *Order) { crafter := "12"; o.CrafterID = &crafter },
		"item":       func(o *Order) { id := int64(0); o.ItemID = &id },
	} {
		order := good
		mutate(&order)
		if err := order.Validate(); err == nil {
			t.Fatalf("%s was accepted", name)
		}
	}
}

func TestPlainTextFollowsTheServerRules(t *testing.T) {
	if !plain("  Flask of the Titans  ", MaxRecipe) || plain(strings.Repeat("x", MaxNote+1), MaxNote) ||
		plain("Flask\u0007", MaxRecipe) || plain("Flask\u009f", MaxRecipe) || plain("\u0085", MaxRecipe) {
		t.Fatal("the text rules do not match the server")
	}
	if !plain(strings.Repeat("x", MaxNote)+"   ", MaxNote) {
		t.Fatal("the length is measured after the ends are trimmed")
	}
}

func TestRecipeCandidateValidation(t *testing.T) {
	good := Recipe{Profession: "alchemy", RecipeKey: "12345", RecipeName: "Flask of the Titans"}
	if err := good.Validate(); err != nil || good.Ref() != "alchemy:12345" {
		t.Fatalf("%v %s", err, good.Ref())
	}
	if err := (Recipe{Profession: "Alchemy", RecipeKey: "12345", RecipeName: "Flask"}).Validate(); err == nil {
		t.Fatal("a profession that is not a code was accepted")
	}
}

func identityOf(fields string) []byte {
	return []byte(`TigerQuartermasterDB={["install_id"]="` + installIDText + `",["identity"]={` + fields + `}}`)
}

func TestReadReturnsTheIdentityOfTheRosterCharacter(t *testing.T) {
	out, err := Read(identityOf(`["v"]=1,["name"]="Alder",["realm"]="Forever",["guild"]="Tiger Team",["at"]=1795651200`))
	if err != nil || out.Identity == nil {
		t.Fatalf("identity %+v err %v", out.Identity, err)
	}
	now := time.Unix(1795651210, 0)
	if out.Identity.Name != "Alder" || out.Identity.Realm != "Forever" || !out.Identity.Current(now) {
		t.Fatalf("identity %+v", out.Identity)
	}
	if out.Identity.Current(now.Add(IdentityMaxAge + time.Minute)) {
		t.Fatal("an identity older than its age is current")
	}
	if out.Identity.Current(now.Add(-time.Hour)) {
		t.Fatal("an identity from the future is current")
	}
	if out.OptIn || len(out.Commands) != 0 {
		t.Fatalf("an identity opted the account in: %+v", out)
	}
}

func TestReadLeavesOutAnIdentityThatIsNotValid(t *testing.T) {
	for name, fields := range map[string]string{
		"version":   `["v"]=2,["name"]="Alder",["realm"]="Forever",["guild"]="Tiger Team",["at"]=1795651200`,
		"no name":   `["v"]=1,["realm"]="Forever",["guild"]="Tiger Team",["at"]=1795651200`,
		"space":     `["v"]=1,["name"]="Al  der",["realm"]="Forever",["guild"]="Tiger Team",["at"]=1795651200`,
		"hyphen":    `["v"]=1,["name"]="Al-der",["realm"]="Forever",["guild"]="Tiger Team",["at"]=1795651200`,
		"control":   `["v"]=1,["name"]="Al\ndler",["realm"]="Forever",["guild"]="Tiger Team",["at"]=1795651200`,
		"realm":     `["v"]=1,["name"]="Alder",["realm"]="For ever",["guild"]="Tiger Team",["at"]=1795651200`,
		"guild":     `["v"]=1,["name"]="Alder",["realm"]="Forever",["guild"]="Other",["at"]=1795651200`,
		"time":      `["v"]=1,["name"]="Alder",["realm"]="Forever",["guild"]="Tiger Team",["at"]=0`,
		"time text": `["v"]=1,["name"]="Alder",["realm"]="Forever",["guild"]="Tiger Team",["at"]="1795651200"`,
	} {
		t.Run(name, func(t *testing.T) {
			if out, err := Read(identityOf(fields)); err != nil || out.Identity != nil {
				t.Fatalf("identity %+v err %v", out.Identity, err)
			}
		})
	}
}

func TestReadRefusesAFieldOfTheWrongType(t *testing.T) {
	const head = `{["id"]="cmd-create-0001",["op"]="create",["request_key"]="request-key-0001",["recipe"]="Flask",["quantity"]=1,["materials"]="have"`
	cases := map[string]struct {
		entry  string
		reason string
	}{
		"target table":      {head + `,["target_member_id"]={}}`, "invalid_target"},
		"quantity table":    {`{["id"]="cmd-create-0001",["op"]="create",["request_key"]="request-key-0001",["recipe"]="Flask",["quantity"]={},["materials"]="have"}`, "invalid_quantity"},
		"quantity negative": {`{["id"]="cmd-create-0001",["op"]="create",["request_key"]="request-key-0001",["recipe"]="Flask",["quantity"]=-3,["materials"]="have"}`, "invalid_quantity"},
		"recipe number":     {`{["id"]="cmd-create-0001",["op"]="create",["request_key"]="request-key-0001",["recipe"]=12,["quantity"]=1,["materials"]="have"}`, "invalid_recipe"},
	}
	for name, item := range cases {
		out, err := Read(save(item.entry))
		if err != nil || len(out.Commands) != 1 {
			t.Fatalf("%s: %v %v", name, err, out.Commands)
		}
		command := out.Commands[0]
		if command.Problem != item.reason {
			t.Fatalf("%s: problem %q, want %q", name, command.Problem, item.reason)
		}
		if _, ok := command.CreateBody(); ok {
			t.Fatalf("%s: a command with a problem produced a request body", name)
		}
	}
}

func TestReadKeepsAnAbsentOptionalFieldApartFromAMalformedOne(t *testing.T) {
	absent := `{["id"]="cmd-create-0001",["op"]="create",["request_key"]="request-key-0001",["recipe"]="Flask",["materials"]="have"}`
	out, err := Read(save(absent))
	if err != nil || out.Commands[0].Problem != "" || out.Commands[0].Quantity != 1 || out.Commands[0].TargetMemberID != "" {
		t.Fatalf("an absent optional field was refused: %+v %v", out.Commands, err)
	}
	empty := strings.Replace(absent, `["materials"]`, `["target_member_id"]="",["note"]="",["materials"]`, 1)
	if out, err = Read(save(empty)); err != nil || out.Commands[0].Problem != "" {
		t.Fatalf("an empty target was refused: %+v %v", out.Commands, err)
	}
	target := strings.Replace(absent, `["materials"]`, `["target_member_id"]="123456789012345678",["materials"]`, 1)
	if out, err = Read(save(target)); err != nil || out.Commands[0].Problem != "" || out.Commands[0].TargetMemberID != "123456789012345678" {
		t.Fatalf("a target was lost: %+v %v", out.Commands, err)
	}
}

func TestReadCountsADuplicateIDAcrossEveryScannedEntry(t *testing.T) {
	var entries []string
	for n := 1; n <= MaxQueue+10; n++ {
		entries = append(entries, create("cmd-create-"+pad(n), "request-key-"+pad(n), "Flask", "", 1))
	}
	// The repeat is at place 40, outside the window of one pass.
	entries[MaxQueue+5] = create("cmd-create-0001", "request-key-9999", "Flask", "", 1)
	out, err := Read(save(strings.Join(entries, ",")))
	if err != nil {
		t.Fatal(err)
	}
	if out.Commands[0].Problem != "duplicate_command_id" {
		t.Fatalf("a repeat outside the window was not counted: %+v", out.Commands[0])
	}
	if out.Commands[1].Problem != "" {
		t.Fatalf("a unique command was refused: %+v", out.Commands[1])
	}
}
