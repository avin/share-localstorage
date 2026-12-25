package main

import (
	"bufio"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testToken = "test-token"

func newTestServer(t *testing.T) *httptest.Server {
	t.Helper()
	store, err := OpenStore(filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(newHandler(store, testToken))
	t.Cleanup(func() { ts.CloseClientConnections(); ts.Close(); store.Close() })
	return ts
}

func do(t *testing.T, ts *httptest.Server, method, path, token, body string) *http.Response {
	t.Helper()
	req, _ := http.NewRequest(method, ts.URL+path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { res.Body.Close() })
	return res
}

func doSync(t *testing.T, ts *httptest.Server, body string) SyncResponse {
	t.Helper()
	res := do(t, ts, "POST", "/api/sync", testToken, body)
	data, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 {
		t.Fatalf("status %d: %s", res.StatusCode, data)
	}
	var out SyncResponse
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func request(epoch string, since int64, ops string) string {
	e, _ := json.Marshal(epoch)
	s, _ := json.Marshal(since)
	return `{"store":"app","epoch":` + string(e) + `,"since":` + string(s) + `,"ops":[` + ops + `]}`
}

func wantChanges(t *testing.T, res SyncResponse, want ...string) {
	t.Helper()
	got := map[string]bool{}
	for _, c := range res.Changes {
		got[string(c.Key)+"="+string(c.Value)] = true
	}
	if len(got) != len(want) {
		t.Fatalf("changes = %v, want %v", got, want)
	}
	for _, w := range want {
		if !got[w] {
			t.Fatalf("changes = %v, want %v", got, want)
		}
	}
}

const initAB = `{"store":"app","init":true,"ops":[{"key":"a","value":"1"},{"key":"b","value":"2"}]}`

func TestAuth(t *testing.T) {
	ts := newTestServer(t)
	for _, token := range []string{"", "wrong"} {
		if res := do(t, ts, "GET", "/api/stores", token, ""); res.StatusCode != 401 {
			t.Errorf("token %q: status %d, want 401", token, res.StatusCode)
		}
	}
	if res := do(t, ts, "GET", "/api/stores", testToken, ""); res.StatusCode != 200 {
		t.Errorf("valid token: status %d", res.StatusCode)
	}
}

func TestInit(t *testing.T) {
	ts := newTestServer(t)

	// An empty browser that connects first must not erase the second one's data.
	if res := doSync(t, ts, `{"store":"app","init":true,"ops":[]}`); res.Replace || res.Rev != 0 {
		t.Fatalf("empty init: %+v", res)
	}
	if res := doSync(t, ts, initAB); res.Replace || res.Rev != 1 {
		t.Fatalf("first upload: %+v", res)
	}
	// The server already has data: the local data is discarded.
	res := doSync(t, ts, `{"store":"app","init":true,"ops":[{"key":"a","value":"x"},{"key":"c","value":"3"}]}`)
	if !res.Replace {
		t.Fatal("want replace")
	}
	wantChanges(t, res, `"a"="1"`, `"b"="2"`)
}

func TestSync(t *testing.T) {
	ts := newTestServer(t)
	epoch := doSync(t, ts, initAB).Epoch

	// Browser 1 changes a and deletes b.
	res := doSync(t, ts, request(epoch, 1, `{"key":"a","value":"one","base":1},{"key":"b","value":null,"base":1}`))
	if res.Rev != 2 {
		t.Fatalf("rev = %d, want 2", res.Rev)
	}
	wantChanges(t, res)

	// Browser 2 is behind: its edit of a conflicts and is rejected, the new key c is accepted.
	res = doSync(t, ts, request(epoch, 1, `{"key":"a","value":"two","base":1},{"key":"c","value":"3","base":1}`))
	if res.Rev != 3 {
		t.Fatalf("rev = %d, want 3", res.Rev)
	}
	wantChanges(t, res, `"a"="one"`, `"b"=null`)

	// The client's own edit with a current base passes even if the cursor is behind.
	res = doSync(t, ts, request(epoch, 1, `{"key":"c","value":"33","base":3}`))
	if res.Rev != 4 {
		t.Fatalf("rev = %d, want 4", res.Rev)
	}

	// Repeating the same value does not create a new revision.
	if res = doSync(t, ts, request(epoch, 4, `{"key":"c","value":"33","base":4}`)); res.Rev != 4 {
		t.Fatalf("rev = %d, want 4", res.Rev)
	}
}

func TestReset(t *testing.T) {
	ts := newTestServer(t)
	if res := doSync(t, ts, request("gone", 5, "")); !res.Reset {
		t.Fatal("unknown store: want reset")
	}
	doSync(t, ts, initAB)
	if res := doSync(t, ts, request("other", 1, `{"key":"a","value":"x","base":9}`)); !res.Reset {
		t.Fatal("epoch mismatch: want reset")
	}
}

func TestLoneSurrogatesSurvive(t *testing.T) {
	ts := newTestServer(t)
	doSync(t, ts, `{"store":"app","init":true,"ops":[{"key":"lz","value":"\ud800<\u0000"}]}`)
	wantChanges(t, doSync(t, ts, `{"store":"app","init":true,"ops":[]}`), `"lz"="\ud800<\u0000"`)
}

func TestBadRequest(t *testing.T) {
	ts := newTestServer(t)
	for _, body := range []string{
		`{`, `{"ops":[]}`,
		`{"store":"app","init":true,"ops":[{"value":"1"}]}`,
		`{"store":"app","init":true,"ops":[{"key":"a"}]}`,
		`{"store":"app","init":true,"ops":[{"key":"a","value":1}]}`,
	} {
		if res := do(t, ts, "POST", "/api/sync", testToken, body); res.StatusCode != 400 {
			t.Errorf("%s: status %d, want 400", body, res.StatusCode)
		}
	}
}

func TestEvents(t *testing.T) {
	ts := newTestServer(t)
	epoch := doSync(t, ts, initAB).Epoch

	events := make(chan Event, 10)
	res := do(t, ts, "GET", "/api/events", testToken, "")
	go func() {
		for sc := bufio.NewScanner(res.Body); sc.Scan(); {
			if data, ok := strings.CutPrefix(sc.Text(), "data: "); ok {
				var e Event
				json.Unmarshal([]byte(data), &e)
				events <- e
			}
		}
	}()
	want := func(rev int64) {
		t.Helper()
		select {
		case e := <-events:
			if e != (Event{"app", epoch, rev}) {
				t.Fatalf("event = %+v, want rev %d", e, rev)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("no event")
		}
	}
	want(1) // current state on connect
	doSync(t, ts, request(epoch, 1, `{"key":"a","value":"new","base":1}`))
	want(2)
}
