package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"

	"tigerteam.gg/qm-uploader/internal/orders"
)

const (
	testOrderID   = "wo_0123456789abcdef0123456789abcdef"
	testCommandID = "cmd-claim-0001"
	memberID      = "123456789012345678"
)

func testOrder(state string) orders.Order {
	at := "2026-11-25T18:00:00.000Z"
	return orders.Order{
		ID: testOrderID, State: state, RequesterID: memberID,
		Profession: "alchemy", RecipeKey: "12345", RecipeName: "Flask of the Titans",
		Quantity: 2, Materials: "have", CreatedAt: at, UpdatedAt: at, ExpiresAt: at,
	}
}

func orderJSON(t *testing.T, state string) string {
	t.Helper()
	data, err := json.Marshal(testOrder(state))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestCreateOrderSendsTheBodyAndChecksTheReply(t *testing.T) {
	var body orders.CreateBody
	var path, method string
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		method, path = r.Method, r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&body)
		_, _ = w.Write([]byte(`{"order":` + orderJSON(t, "open") + `,"created":true}`))
	}))
	order, err := c.CreateOrder(context.Background(), orders.CreateBody{
		RequestKey: "request-key-0001", Recipe: "Flask of the Titans", Quantity: 2, Materials: "have", Note: "for the raid",
	})
	if err != nil || order.ID != testOrderID || method != http.MethodPost || path != "/api/addon/orders" {
		t.Fatalf("order %+v err %v %s %s", order, err, method, path)
	}
	if body.RequestKey != "request-key-0001" || body.Note != "for the raid" || body.Quantity != 2 {
		t.Fatalf("body %+v", body)
	}
}

func TestCreateOrderRefusesABodyAboveItsLimit(t *testing.T) {
	c := newClient(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Fatal("a request above its limit was sent")
	}))
	_, err := c.CreateOrder(context.Background(), orders.CreateBody{
		RequestKey: "request-key-0001", Recipe: "Flask", Quantity: 1, Materials: "have",
		Note: strings.Repeat("x", orders.MaxBody),
	})
	if err == nil {
		t.Fatal("a body above its limit was accepted")
	}
}

func TestCreateOrderAllowsEscapedTextAtTheInputLimits(t *testing.T) {
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"order":` + orderJSON(t, "open") + `,"created":true}`))
	}))
	_, err := c.CreateOrder(context.Background(), orders.CreateBody{
		RequestKey: strings.Repeat("a", 120), TargetMemberID: memberID,
		Recipe: strings.Repeat("<", orders.MaxRecipe), Note: strings.Repeat("&", orders.MaxNote),
		Quantity: orders.MaxQuantity, Materials: "have",
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestOrderActionUsesTheRouteOfItsOperation(t *testing.T) {
	for op, path := range map[orders.Op]string{
		orders.OpClaim:    "/api/addon/orders/claim",
		orders.OpReady:    "/api/addon/orders/ready",
		orders.OpComplete: "/api/addon/orders/complete",
		orders.OpCancel:   "/api/addon/orders/cancel",
		orders.OpRelease:  "/api/addon/orders/release",
	} {
		var got, method string
		var body map[string]string
		c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			got, method = r.URL.Path, r.Method
			_ = json.NewDecoder(r.Body).Decode(&body)
			_, _ = w.Write([]byte(`{"order":` + orderJSON(t, "claimed") + `}`))
		}))
		if _, err := c.OrderAction(context.Background(), op, testOrderID, testCommandID); err != nil {
			t.Fatalf("%s: %v", op, err)
		}
		if got != path || method != http.MethodPost || body["order_id"] != testOrderID || body["command_id"] != testCommandID {
			t.Fatalf("%s went to %s %s with %v", op, method, got, body)
		}
	}
	c := newClient(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Fatal("an unknown action was sent") }))
	if _, err := c.OrderAction(context.Background(), orders.Op("trade"), testOrderID, testCommandID); err == nil {
		t.Fatal("an unknown action was accepted")
	}
}

func TestOrderRefusalsAreToldApartFromOtherFailures(t *testing.T) {
	cases := map[string]struct {
		status  int
		body    string
		refusal string
		code    string
	}{
		"business 403": {403, `{"error":"not_the_crafter"}`, "not_the_crafter", ""},
		"business 409": {409, `{"error":"already_claimed"}`, "already_claimed", ""},
		"key 401":      {401, `{"error":"unauthorized"}`, "", "unauthorized"},
		"rate limit":   {429, `{"error":"too_many_requests"}`, "", "too_many_requests"},
		"old backend":  {404, `{"error":"not_found"}`, "", "not_found"},
		"no body":      {500, ``, "", ""},
	}
	for name, item := range cases {
		t.Run(name, func(t *testing.T) {
			c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				if item.status == http.StatusTooManyRequests {
					w.Header().Set("Retry-After", "42")
				}
				w.WriteHeader(item.status)
				_, _ = w.Write([]byte(item.body))
			}))
			_, err := c.OrderAction(context.Background(), orders.OpReady, testOrderID, testCommandID)
			var refusal *OrderRefusal
			var server *Error
			switch {
			case item.refusal != "":
				if !IsOrderRefusal(err) || !errors.As(err, &refusal) || refusal.Reason != item.refusal || refusal.Status != item.status {
					t.Fatalf("err %v", err)
				}
			default:
				if IsOrderRefusal(err) || !errors.As(err, &server) || server.Status != item.status || server.Code != item.code {
					t.Fatalf("err %v", err)
				}
				if item.status == http.StatusTooManyRequests && server.RetryAfter != 42*time.Second {
					t.Fatalf("retry after %v", server.RetryAfter)
				}
			}
		})
	}
}

func TestOrderRefusalKeepsFiveCandidatesAtMost(t *testing.T) {
	candidates := make([]orders.Recipe, 0, 8)
	for n := range 8 {
		candidates = append(candidates, orders.Recipe{
			Profession: "alchemy", RecipeKey: "key-" + string(rune('a'+n)), RecipeName: "Flask",
		})
	}
	payload, err := json.Marshal(map[string]any{"error": "recipe_ambiguous", "candidates": candidates})
	if err != nil {
		t.Fatal(err)
	}
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(409)
		_, _ = w.Write(payload)
	}))
	_, err = c.CreateOrder(context.Background(), orders.CreateBody{RequestKey: "request-key-0001", Recipe: "Flask", Quantity: 1, Materials: "have"})
	refusal, ok := err.(*OrderRefusal)
	if !ok || refusal.Reason != "recipe_ambiguous" || len(refusal.Candidates) != 5 || refusal.Candidates[0] != "alchemy:key-a" {
		t.Fatalf("err %v", err)
	}
}

func TestOrderRefusalWithACandidateThatIsNotValidIsAnError(t *testing.T) {
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(409)
		_, _ = w.Write([]byte(`{"error":"recipe_ambiguous","candidates":[{"profession":"Alchemy","recipe_key":"1","recipe_name":"Flask"}]}`))
	}))
	_, err := c.CreateOrder(context.Background(), orders.CreateBody{RequestKey: "request-key-0001", Recipe: "Flask", Quantity: 1, Materials: "have"})
	if err == nil || IsOrderRefusal(err) {
		t.Fatalf("err %v", err)
	}
}

func TestReadOrdersBoundsTheLimitAndChecksEveryOrder(t *testing.T) {
	var query string
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		query = r.URL.RawQuery
		_, _ = w.Write([]byte(`{"orders":[` + orderJSON(t, "open") + `]}`))
	}))
	got, err := c.ReadOrders(context.Background(), orders.ListAvailable, 500)
	if err != nil || len(got) != 1 || query != "limit=50" {
		t.Fatalf("orders %v err %v query %s", got, err, query)
	}
	if _, err := c.ReadOrders(context.Background(), orders.List("all"), 25); err == nil {
		t.Fatal("an unknown list was read")
	}
	c = newClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"orders":null}`))
	}))
	if _, err := c.ReadOrders(context.Background(), orders.ListMine, 25); err == nil {
		t.Fatal("a reply without a list was accepted")
	}
	c = newClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"orders":[{"id":"wo_12"}]}`))
	}))
	if _, err := c.ReadOrders(context.Background(), orders.ListMine, 25); err == nil {
		t.Fatal("an order that is not valid was accepted")
	}
}

func TestReadOrdersCachesETagAndClearsOnWrite(t *testing.T) {
	calls := 0
	var gotNotModified bool
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			_, _ = w.Write([]byte(`{"order":` + orderJSON(t, "claimed") + `}`))
			return
		}
		calls++
		if r.Header.Get("If-None-Match") == `"ord-v1"` {
			gotNotModified = true
			w.Header().Set("ETag", `"ord-v1"`)
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", `"ord-v1"`)
		_, _ = w.Write([]byte(`{"orders":[` + orderJSON(t, "open") + `]}`))
	}))

	first, err := c.ReadOrders(context.Background(), orders.ListAvailable, 25)
	if err != nil || len(first) != 1 {
		t.Fatalf("first read: %v %v", first, err)
	}
	second, err := c.ReadOrders(context.Background(), orders.ListAvailable, 25)
	if err != nil || len(second) != 1 || !gotNotModified || calls != 2 {
		t.Fatalf("second read should hit 304 cache: len=%d err=%v got304=%v calls=%d", len(second), err, gotNotModified, calls)
	}

	if _, err := c.OrderAction(context.Background(), orders.OpClaim, testOrderID, testCommandID); err != nil {
		t.Fatalf("order action: %v", err)
	}
	gotNotModified = false
	third, err := c.ReadOrders(context.Background(), orders.ListAvailable, 25)
	if err != nil || len(third) != 1 || gotNotModified || calls != 3 {
		t.Fatalf("read after write should fetch fresh 200: len=%d err=%v got304=%v calls=%d", len(third), err, gotNotModified, calls)
	}
}

func TestOrderWritesAreNotRetriedInsideOneCall(t *testing.T) {
	calls := 0
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls++
		w.WriteHeader(503)
	}))
	if _, err := c.OrderAction(context.Background(), orders.OpClaim, testOrderID, testCommandID); err == nil || calls != 1 {
		t.Fatalf("calls %d err %v", calls, err)
	}
}

func TestOwnsCharacterAsksOneNameAndReadsOnlyTheNamedAnswers(t *testing.T) {
	cases := map[string]struct {
		status int
		body   string
		owned  bool
		fails  bool
	}{
		"owned":        {200, `{"owned":true}`, true, false},
		"not owned":    {403, `{"error":"not_owned"}`, false, false},
		"no answer":    {200, `{}`, false, true},
		"owned false":  {200, `{"owned":false}`, false, true},
		"bad key":      {401, `{"error":"unauthorized"}`, false, true},
		"old backend":  {404, `{}`, false, true},
		"other reason": {403, `{"error":"not_the_crafter"}`, false, true},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			var body struct{ Character string }
			var method, path string
			c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				method, path = r.Method, r.URL.Path
				_ = json.NewDecoder(r.Body).Decode(&struct {
					Character *string `json:"character"`
				}{&body.Character})
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			owned, err := c.OwnsCharacter(context.Background(), "Alder")
			if owned != tc.owned || (err != nil) != tc.fails {
				t.Fatalf("owned %t err %v", owned, err)
			}
			if method != http.MethodPost || path != "/api/addon/orders/owner" || body.Character != "Alder" {
				t.Fatalf("request %s %s %+v", method, path, body)
			}
		})
	}
}

func combinedJSON(t *testing.T) string {
	t.Helper()
	return `{"available":[` + orderJSON(t, "open") + `],"mine":[],"requested":[` + orderJSON(t, "claimed") + `]}`
}

func TestReadOrderListsAsksOnceAndSendsTheTagOfTheLastReply(t *testing.T) {
	var requests, matched int
	var path string
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		path = r.URL.RequestURI()
		w.Header().Set("ETag", `"lists-1"`)
		if r.Header.Get("If-None-Match") == `"lists-1"` {
			matched++
			w.WriteHeader(http.StatusNotModified)
			return
		}
		_, _ = w.Write([]byte(combinedJSON(t)))
	}))
	first, err := c.ReadOrderLists(context.Background(), 99, time.Now())
	if err != nil || len(first.Available) != 1 || len(first.Mine) != 0 || len(first.Requested) != 1 {
		t.Fatalf("lists %+v err %v", first, err)
	}
	if path != "/api/addon/orders/lists?limit=50" {
		t.Fatalf("the request is %q", path)
	}
	second, err := c.ReadOrderLists(context.Background(), 50, time.Now())
	if err != nil || matched != 1 || requests != 2 || len(second.Available) != 1 || second.Requested[0].State != "claimed" {
		t.Fatalf("a 304 gave %+v, %v after %d requests, %d matched", second, err, requests, matched)
	}
	// A write drops the kept tag, so the next read is a full one.
	c.forget(orderCreatePath)
	if _, err := c.ReadOrderLists(context.Background(), 50, time.Now()); err != nil || matched != 1 || requests != 3 {
		t.Fatalf("the read after a write was conditional: %v, %d matched", err, matched)
	}
}

func TestReadOrderListsWaits30MinutesAfterA404(t *testing.T) {
	var requests int
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests++
		http.NotFound(w, nil)
	}))
	now := time.Unix(1795651210, 0)
	for _, at := range []time.Time{now, now.Add(30*time.Minute - time.Second)} {
		if _, err := c.ReadOrderLists(context.Background(), 50, at); !errors.Is(err, ErrOrderListsUnsupported) {
			t.Fatalf("err %v", err)
		}
	}
	if requests != 1 {
		t.Fatalf("the combined route got %d requests during the cooldown, want 1", requests)
	}
	if _, err := c.ReadOrderLists(context.Background(), 50, now.Add(30*time.Minute)); !errors.Is(err, ErrOrderListsUnsupported) {
		t.Fatalf("err %v", err)
	}
	if requests != 2 {
		t.Fatalf("the combined route got %d requests after the cooldown, want 2", requests)
	}
}

func TestReadOrderListsKeepsOtherFailuresAsTheyAreAndAsksAgain(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusTooManyRequests, http.StatusServiceUnavailable} {
		var requests int
		c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			requests++
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{"error":"x"}`))
		}))
		for range 2 {
			_, err := c.ReadOrderLists(context.Background(), 50, time.Now())
			var refusal *Error
			if errors.Is(err, ErrOrderListsUnsupported) || !errors.As(err, &refusal) || refusal.Status != status {
				t.Fatalf("status %d gave %v", status, err)
			}
		}
		if requests != 2 {
			t.Fatalf("status %d: %d requests", status, requests)
		}
	}
}

func TestReadOrderListsRefusesAReplyThatIsNotValid(t *testing.T) {
	invalidOrder := strings.Replace(orderJSON(t, "open"), `"state":"open"`, `"state":"bogus"`, 1)
	tooMany := "[" + strings.TrimSuffix(strings.Repeat(orderJSON(t, "open")+",", orders.MaxRead+1), ",") + "]"
	for name, body := range map[string]string{
		"a list is missing":    `{"available":[],"mine":[]}`,
		"a list is null":       `{"available":[],"mine":null,"requested":[]}`,
		"the old shape":        `{"orders":[]}`,
		"an order is invalid":  `{"available":[` + invalidOrder + `],"mine":[],"requested":[]}`,
		"a list is too long":   `{"available":[],"mine":[],"requested":` + tooMany + `}`,
		"the body is not JSON": `not json`,
	} {
		c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("ETag", `"x"`)
			_, _ = w.Write([]byte(body))
		}))
		if _, err := c.ReadOrderLists(context.Background(), 50, time.Now()); err == nil || errors.Is(err, ErrOrderListsUnsupported) {
			t.Fatalf("%s: err %v", name, err)
		}
		if kept := c.cached(orderListsPath + "?limit=50"); kept.etag != "" {
			t.Fatalf("%s: a reply that is not valid was kept", name)
		}
	}
}

func TestReadOrderListsRefusesAnUnaskedNotModified(t *testing.T) {
	c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNotModified) }))
	if _, err := c.ReadOrderLists(context.Background(), 50, time.Now()); err == nil {
		t.Fatal("a 304 that was not asked for was accepted")
	}
}

// A named reason is a refusal only in a valid body with a final status. The installer records a refusal and never
// sends that command again, so a transient failure must stay an *Error that the caller retries.
func TestOrderRefusalNeedsAValidBodyAndAFinalStatus(t *testing.T) {
	cases := map[string]struct {
		status int
		body   string
	}{
		"server error 500":     {500, `{"error":"stale"}`},
		"unavailable 503":      {503, `{"error":"already_claimed"}`},
		"timeout 408":          {408, `{"error":"wrong_state"}`},
		"rate limit 429":       {429, `{"error":"stale"}`},
		"body not fully valid": {409, `{"error":"stale","candidates":"none"}`},
	}
	for name, item := range cases {
		t.Run(name, func(t *testing.T) {
			c := newClient(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(item.status)
				_, _ = w.Write([]byte(item.body))
			}))
			_, err := c.OrderAction(context.Background(), orders.OpReady, testOrderID, testCommandID)
			var server *Error
			if IsOrderRefusal(err) || !errors.As(err, &server) || server.Status != item.status {
				t.Fatalf("err %v", err)
			}
		})
	}
}
