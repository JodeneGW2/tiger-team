package installer

import (
	"encoding/json"
	"os"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/config"
	"tigerteam.gg/qm-uploader/internal/orders"
)

const contractPath = "../../../../addon/test/fixtures/work-orders-contract.json"

type wireContract struct {
	Limits map[string]int `json:"limits"`
	Golden struct {
		InstallID string `json:"install_id"`
		BindingID string `json:"binding_id"`
		Text      string `json:"text"`
	} `json:"golden"`
}

func loadWireContract(t *testing.T) wireContract {
	t.Helper()
	raw, err := os.ReadFile(contractPath)
	if err != nil {
		t.Fatal(err)
	}
	var c wireContract
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	return c
}

func TestContractRetryHorizonIsTheHorizonOfTheInstaller(t *testing.T) {
	days := loadWireContract(t).Limits["retry_horizon_days"]
	if want := time.Duration(days) * 24 * time.Hour; orders.RetryHorizon != want {
		t.Fatalf("the contract says %d days, the installer retries for %s", days, orders.RetryHorizon)
	}
}

func TestContractWireLimitIsTheLimitOfTheWriter(t *testing.T) {
	if got := loadWireContract(t).Limits["wire_bytes"]; got != wireMax {
		t.Fatalf("the contract says %d bytes, the writer has %d", got, wireMax)
	}
}

// goldenState is the fixed state whose document the Lua addon test reads.
func goldenState(c wireContract) (config.OrdersState, *config.Binding) {
	path := "/client/WTF/Account/OWNER/SavedVariables/TigerQuartermaster.lua"
	binding := &config.Binding{InstallID: c.Golden.InstallID, AccountID: "OWNER", KeyID: "key", BindingID: c.Golden.BindingID}
	holder, requester, crafter := memberID, "Alder", "Birch"
	mine := testOrder(createdOrderID, "claimed", otherMember, &holder)
	mine.RequesterName, mine.CrafterName = &requester, &crafter
	itemID, recipeID := int64(14046), int64(18405)
	mine.ItemID, mine.RecipeID = &itemID, &recipeID
	open := testOrder(orderID, "open", memberID, nil)
	open.RequesterName = &requester
	state := config.NewOrdersState("key")
	state.Binding = binding
	state.Installs = map[string]string{path: c.Golden.InstallID}
	state.Queued = map[string][]string{path: {"cmd-claim-0001", "cmd-create-0001"}}
	state.Receipts = map[string]orders.Receipt{
		orders.Key(c.Golden.InstallID, "cmd-create-0001"): {Op: "create", Subject: "rq-contract-0001", Outcome: orders.Applied, OrderID: createdOrderID},
		orders.Key(c.Golden.InstallID, "cmd-claim-0001"):  {Op: "claim", Subject: orderID, Outcome: orders.Refused, Reason: "already_claimed", OrderID: orderID},
	}
	state.Snapshot = &orders.Snapshot{
		Version: orders.Version, Revision: 7, RefreshedAt: time.Unix(1795651200, 0),
		Available: []orders.Order{open}, Mine: []orders.Order{mine}, Requested: []orders.Order{},
	}
	return state, binding
}

// The document that the writer produces for the golden state is the text of the
// fixture, byte for byte. The Lua addon test reads the same text.
func TestContractGoldenDocumentIsWhatTheWriterProduces(t *testing.T) {
	c := loadWireContract(t)
	state, binding := goldenState(c)
	got := resultsDocument(state, binding)
	if got != c.Golden.Text {
		t.Fatalf("the document is not the golden text of the contract. The document:\n%s", got)
	}
}
