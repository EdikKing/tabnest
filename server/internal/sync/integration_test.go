package sync

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/jackc/pgx/v5/pgxpool"
)

func testStore(t *testing.T) Store {
	t.Helper()
	dsn := os.Getenv("TABNEST_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TABNEST_TEST_DATABASE_URL to run PostgreSQL integration tests")
	}
	ctx := t.Context()
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	random := make([]byte, 8)
	if _, err := rand.Read(random); err != nil {
		t.Fatal(err)
	}
	schema := "tabnest_test_" + hex.EncodeToString(random)
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+schema); err != nil {
		admin.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		defer admin.Close()
		if _, err := admin.Exec(context.Background(), "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	config.ConnConfig.RuntimeParams["search_path"] = schema
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	store := Store{Pool: pool}
	if err := store.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	return store
}

func pairDevice(t *testing.T, store Store, name string) Credentials {
	t.Helper()
	ctx := t.Context()
	code, err := store.NewPairCode(ctx)
	if err != nil {
		t.Fatal(err)
	}
	credentials, err := store.Pair(ctx, code, name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Pair(ctx, code, name); err != ErrPairing {
		t.Fatalf("reused code: %v", err)
	}
	return credentials
}

func testID(id int) string {
	return fmt.Sprintf("ab012345-0000-4000-8000-%012d", id)
}

func groupOp(id, entity int) Operation {
	return Operation{ID: testID(id), Kind: "group", Type: "create", EntityID: testID(entity),
		Fields: Fields{"title": "Test", "color": "blue", "order": float64(0)}}
}

func TestPairingAndWebSocket(t *testing.T) {
	store := testStore(t)
	generation := testGeneration(t, store)
	device := pairDevice(t, store, "Chrome A")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	code, err := store.NewPairCode(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Pool.Exec(ctx, "UPDATE pairing_codes SET expires_at=now()"); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Pair(ctx, code, "expired"); err != ErrPairing {
		t.Fatalf("expired code: %v", err)
	}

	api := &API{Store: store}
	server := httptest.NewServer(api.Handler())
	t.Cleanup(server.Close)
	ws, _, err := websocket.Dial(ctx, strings.Replace(server.URL, "http", "ws", 1)+"/api/v1/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	if err := wsjson.Write(ctx, ws, map[string]string{"type": "auth", "token": device.Token}); err != nil {
		t.Fatal(err)
	}
	var msg struct {
		Type string
		Seq  int64
	}
	if err := wsjson.Read(ctx, ws, &msg); err != nil || msg.Type != "ready" {
		t.Fatalf("ready: %+v %v", msg, err)
	}
	result, new, err := store.Submit(ctx, device.DeviceID, groupOp(1, 1001), generation)
	if err != nil || !new {
		t.Fatalf("submit: %+v %v", result, err)
	}
	api.publish(result.Seq)
	if err := wsjson.Read(ctx, ws, &msg); err != nil || msg.Type != "head" || msg.Seq != 1 {
		t.Fatalf("head: %+v %v", msg, err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, server.URL+"/api/v1/devices/"+device.DeviceID, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+device.Token)
	response, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("revoke status: %d", response.StatusCode)
	}
	if err := wsjson.Read(ctx, ws, &msg); err == nil || ctx.Err() != nil {
		t.Fatalf("revoked websocket stayed open: %v", err)
	}
	if _, err := store.Auth(ctx, device.Token); err != ErrUnauthorized {
		t.Fatalf("revoked auth: %v", err)
	}
	if _, _, err := store.Submit(ctx, device.DeviceID, groupOp(2, 1002), generation); err != ErrUnauthorized {
		t.Fatalf("revoked write: %v", err)
	}
}

func TestCommitOrderAndReplay(t *testing.T) {
	store := testStore(t)
	generation := testGeneration(t, store)
	a, b := pairDevice(t, store, "A"), pairDevice(t, store, "B")
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	const count = 212
	var pending sync.WaitGroup
	for i := range 4 {
		pending.Add(1)
		go func() {
			defer pending.Done()
			device := a.DeviceID
			if i%2 == 1 {
				device = b.DeviceID
			}
			for j := i + 1; j <= count; j += 4 {
				op := groupOp(j, 1000+j)
				result, committed, err := store.Submit(ctx, device, op, generation)
				if err != nil || !committed || result.Code != "" {
					t.Errorf("write %d: %+v %t %v", j, result, committed, err)
					return
				}
				retry, committed, err := store.Submit(ctx, device, op, generation)
				if err != nil || committed || retry.Seq != result.Seq || !slices.Equal(retry.Applied, result.Applied) {
					t.Errorf("retry %d: %+v %t %v", j, retry, committed, err)
				}
			}
		}()
	}
	finished := make(chan struct{})
	go func() {
		pending.Wait()
		close(finished)
	}()
	var cursor int64
	for cursor < count {
		page, err := store.Changes(ctx, cursor)
		if err != nil {
			t.Fatal(err)
		}
		for _, change := range page {
			if change.Seq != cursor+1 {
				t.Fatalf("cursor %d skipped an event before %d", cursor, change.Seq)
			}
			cursor = change.Seq
		}
		if cursor < count {
			select {
			case <-finished:
				if len(page) == 0 {
					t.Fatalf("only saw %d events", cursor)
				}
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			case <-time.After(time.Millisecond):
			}
		}
	}
	<-finished
	first, err := store.Changes(ctx, 0)
	if err != nil || len(first) != 200 {
		t.Fatalf("first page has %d records: %v", len(first), err)
	}
	last, err := store.Changes(ctx, first[199].Seq)
	if err != nil || len(last) != count-200 || last[len(last)-1].Seq != count {
		t.Fatalf("last page has %d records: %v", len(last), err)
	}
}

func TestConflictsDeletionAndRestore(t *testing.T) {
	store := testStore(t)
	generation := testGeneration(t, store)
	a, b := pairDevice(t, store, "A"), pairDevice(t, store, "B")
	ctx := t.Context()
	submit := func(device Credentials, op Operation, code string) Result {
		t.Helper()
		result, _, err := store.Submit(ctx, device.DeviceID, op, generation)
		if err != nil || result.Code != code {
			t.Fatalf("%s/%s: %+v %v", op.Type, op.Kind, result, err)
		}
		return result
	}
	groupID, tabID := testID(101), testID(102)
	create := submit(a, groupOp(1, 101), "")
	submit(a, Operation{ID: testID(2), Type: "patch", Kind: "group", EntityID: groupID,
		Fields: Fields{"title": "A"}, Base: map[string]int64{"title": create.Seq}}, "")
	submit(b, Operation{ID: testID(3), Type: "patch", Kind: "group", EntityID: groupID,
		Fields: Fields{"color": "red"}, Base: map[string]int64{"color": create.Seq}}, "")
	submit(b, Operation{ID: testID(4), Type: "patch", Kind: "group", EntityID: groupID,
		Fields: Fields{"title": "B"}, Base: map[string]int64{"title": create.Seq}}, "CONFLICT")
	submit(a, Operation{ID: testID(5), Type: "create", Kind: "tab", EntityID: tabID,
		Fields: Fields{"title": "Member", "url": "https://example.com/", "order": float64(0), "groupId": groupID}}, "")
	submit(b, Operation{ID: testID(6), Type: "delete", Kind: "group", EntityID: groupID, RetentionDays: 30}, "REQUIRES_CONFIRMATION")
	submit(b, Operation{ID: testID(7), Type: "delete", Kind: "group", EntityID: groupID, Members: []string{tabID}, RetentionDays: 30}, "")
	submit(a, Operation{ID: testID(8), Type: "patch", Kind: "tab", EntityID: tabID, Fields: Fields{"url": "https://example.net/"}}, "ENTITY_DELETED")
	submit(b, Operation{ID: testID(9), Type: "restore", Kind: "group", EntityID: groupID, DeletionID: testID(7)}, "")
	snapshot, err := store.Snapshot(ctx)
	if err != nil || len(snapshot.Records) != 2 || len(snapshot.Conflicts) != 3 {
		t.Fatalf("snapshot: %+v %v", snapshot, err)
	}
	group, tab := snapshot.Records[0], snapshot.Records[1]
	if group.Fields["title"] != "A" || group.Fields["color"] != "red" || group.DeletionID != nil ||
		tab.Fields["url"] != "https://example.com/" || tab.DeletionID != nil {
		t.Fatalf("unexpected record versions: %+v %+v", group, tab)
	}
}

func testGeneration(t *testing.T, store Store) string {
	t.Helper()
	snapshot, err := store.Snapshot(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	return snapshot.Generation
}

func TestHistoryRestoreAndGeneration(t *testing.T) {
	store := testStore(t)
	device := pairDevice(t, store, "M5")
	ctx := t.Context()
	generation := testGeneration(t, store)
	submit := func(op Operation, code string) Result {
		t.Helper()
		result, _, err := store.Submit(ctx, device.DeviceID, op, generation)
		if err != nil || result.Code != code {
			t.Fatalf("%s: %+v, %v", op.Type, result, err)
		}
		return result
	}
	group, other := testID(101), testID(102)
	submit(groupOp(1, 101), "")
	manual, err := store.SaveHistory(ctx, "manual", "first")
	if err != nil || manual.Count != 1 || manual.Seq != 1 {
		t.Fatalf("manual: %+v %v", manual, err)
	}
	periodic, err := store.SaveHistory(ctx, "periodic", "")
	if err != nil || periodic.Count != 1 {
		t.Fatalf("periodic: %+v %v", periodic, err)
	}
	duplicate, err := store.SaveHistory(ctx, "periodic", "")
	if err != nil || duplicate.ID != "" {
		t.Fatalf("duplicate periodic: %+v %v", duplicate, err)
	}
	submit(Operation{ID: testID(2), Type: "delete", Kind: "group", EntityID: group, RetentionDays: 30}, "")
	submit(groupOp(3, 102), "")
	preview, err := store.PreviewHistory(ctx, manual.ID)
	if err != nil || len(preview.Records) != 1 || preview.ExpectedSeq != 3 || preview.Generation != generation {
		t.Fatalf("preview: %+v %v", preview, err)
	}
	stale := preview.ExpectedSeq - 1
	submit(Operation{ID: testID(4), Type: "restore_snapshot", Kind: "snapshot", EntityID: manual.ID, ExpectedSeq: &stale}, "SNAPSHOT_CHANGED")
	restore := Operation{ID: testID(5), Type: "restore_snapshot", Kind: "snapshot", EntityID: manual.ID, ExpectedSeq: &preview.ExpectedSeq}
	result := submit(restore, "")
	if result.Seq != 4 || submit(restore, "").Seq != 4 {
		t.Fatalf("restore receipt: %+v", result)
	}
	changes, err := store.Changes(ctx, 3)
	if err != nil || len(changes) != 1 || !changes[0].Historical || len(changes[0].Records) != 1 || changes[0].Records[0].DeletionID != nil {
		t.Fatalf("history change: %+v %v", changes, err)
	}
	snapshot, err := store.Snapshot(ctx)
	if err != nil || len(snapshot.Records) != 2 || snapshot.Records[0].ID != group || snapshot.Records[1].ID != other {
		t.Fatalf("records: %+v %v", snapshot.Records, err)
	}
	list, err := store.Histories(ctx, "")
	if err != nil || len(list) != 4 || list[0].Reason != "before_restore" || list[1].Reason != "before_delete" {
		t.Fatalf("history: %+v %v", list, err)
	}
	if _, err = store.Pool.Exec(ctx, "UPDATE sync_head SET generation=gen_random_uuid()"); err != nil {
		t.Fatal(err)
	}
	if _, _, err = store.Submit(ctx, device.DeviceID, groupOp(6, 103), generation); err != ErrGeneration {
		t.Fatalf("expected generation conflict at the same cursor: %v", err)
	}
	if _, err = store.Pool.Exec(ctx, "UPDATE history_snapshots SET created_at=now()-interval '31 days'"); err != nil {
		t.Fatal(err)
	}
	if _, err = store.SaveHistory(ctx, "periodic", ""); err != nil {
		t.Fatal(err)
	}
	var count int
	if err = store.Pool.QueryRow(ctx, "SELECT count(*) FROM history_snapshots").Scan(&count); err != nil || count != 1 {
		t.Fatalf("history retention: %d %v", count, err)
	}
}
