package sync

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

type API struct {
	Store   Store
	mu      sync.Mutex
	clients map[string]*subscriber
}

type subscriber struct {
	cancel context.CancelFunc
	notify chan struct{}
	head   int64
}

type handler func(http.ResponseWriter, *http.Request) error
type authorizedHandler func(http.ResponseWriter, *http.Request, string) error

type apiError struct {
	status int
	code   string
}

func (e apiError) Error() string { return e.code }

func (api *API) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/v1/healthz", wrap(func(w http.ResponseWriter, r *http.Request) error {
		if err := api.Store.Pool.Ping(r.Context()); err != nil {
			return apiError{503, "UNAVAILABLE"}
		}
		return reply(w, map[string]bool{"ok": true})
	}))
	mux.HandleFunc("POST /api/v1/pairing/init", api.auth(func(w http.ResponseWriter, r *http.Request, _ string) error {
		code, err := api.Store.NewPairCode(r.Context())
		if err != nil {
			return err
		}
		return reply(w, map[string]any{"code": code, "expiresInSeconds": 600})
	}))
	mux.HandleFunc("POST /api/v1/pairing/complete", wrap(api.pair))
	mux.HandleFunc("GET /api/v1/bootstrap", api.auth(func(w http.ResponseWriter, r *http.Request, _ string) error {
		snapshot, err := api.Store.Snapshot(r.Context())
		if err != nil {
			return err
		}
		return reply(w, snapshot)
	}))
	mux.HandleFunc("GET /api/v1/sync/changes", api.auth(api.changes))
	mux.HandleFunc("POST /api/v1/sync/operations", api.auth(api.operations))
	mux.HandleFunc("GET /api/v1/snapshots", api.auth(api.histories))
	mux.HandleFunc("POST /api/v1/snapshots", api.auth(api.createHistory))
	mux.HandleFunc("GET /api/v1/snapshots/{id}", api.auth(api.previewHistory))
	mux.HandleFunc("POST /api/v1/snapshots/{id}/restore", api.auth(api.restoreHistory))
	mux.HandleFunc("GET /api/v1/devices", api.auth(func(w http.ResponseWriter, r *http.Request, _ string) error {
		devices, err := api.Store.Devices(r.Context())
		if err != nil {
			return err
		}
		return reply(w, devices)
	}))
	mux.HandleFunc("DELETE /api/v1/devices/{id}", api.auth(api.revoke))
	mux.HandleFunc("GET /api/v1/ws", api.stream)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		mux.ServeHTTP(w, r)
	})
}

func wrap(next handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := next(w, r); err != nil {
			var failure apiError
			switch {
			case errors.As(err, &failure):
			case errors.Is(err, ErrUnauthorized):
				failure = apiError{401, "UNAUTHORIZED"}
			case errors.Is(err, ErrGeneration):
				failure = apiError{409, "RESET_CURSOR"}
			case errors.Is(err, ErrSnapshotMissing):
				failure = apiError{404, "SNAPSHOT_MISSING"}
			case errors.Is(err, ErrPairing):
				failure = apiError{400, "PAIRING_EXPIRED"}
			default:
				log.Printf("request failed: %s %s (%T)", r.Method, r.URL.Path, err)
				failure = apiError{500, "SERVER_ERROR"}
			}
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(failure.status)
			_ = reply(w, map[string]string{"error": failure.code})
		}
	}
}

func (api *API) auth(next authorizedHandler) http.HandlerFunc {
	return wrap(func(w http.ResponseWriter, r *http.Request) error {
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok {
			return ErrUnauthorized
		}
		device, err := api.Store.Auth(r.Context(), token)
		if err != nil {
			return err
		}
		return next(w, r, device)
	})
}

func reply(w http.ResponseWriter, payload any) error {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	return json.NewEncoder(w).Encode(payload)
}

func readBody(w http.ResponseWriter, r *http.Request, limit int64, to any) error {
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(to); err != nil {
		return apiError{400, "INVALID_REQUEST"}
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return apiError{400, "INVALID_REQUEST"}
	}
	return nil
}

func (api *API) pair(w http.ResponseWriter, r *http.Request) error {
	var body struct{ Code, Name string }
	if err := readBody(w, r, 4096, &body); err != nil {
		return err
	}
	body.Name = strings.TrimSpace(body.Name)
	if len(body.Code) != 16 || body.Name == "" || len(body.Name) > 120 {
		return apiError{400, "INVALID_PAIRING"}
	}
	credentials, err := api.Store.Pair(r.Context(), body.Code, body.Name)
	if err != nil {
		return err
	}
	return reply(w, credentials)
}

func (api *API) changes(w http.ResponseWriter, r *http.Request, _ string) error {
	after, err := strconv.ParseInt(r.URL.Query().Get("after_seq"), 10, 64)
	if err != nil || after < 0 {
		return apiError{400, "INVALID_CURSOR"}
	}
	var head int64
	var generation string
	if err := api.Store.Pool.QueryRow(r.Context(), "SELECT seq,generation FROM sync_head").Scan(&head, &generation); err != nil {
		return err
	}
	if after > head || r.Header.Get("X-TabNest-Generation") != generation {
		return apiError{409, "RESET_CURSOR"}
	}
	changes, err := api.Store.Changes(r.Context(), after)
	if err != nil {
		return err
	}
	return reply(w, changes)
}

func (api *API) operations(w http.ResponseWriter, r *http.Request, device string) error {
	var ops []Operation
	if err := readBody(w, r, 2<<20, &ops); err != nil {
		return err
	}
	if len(ops) == 0 || len(ops) > 100 {
		return apiError{400, "INVALID_BATCH"}
	}
	for _, op := range ops {
		if !ValidID(op.ID) {
			return apiError{400, "INVALID_OP_ID"}
		}
	}
	results := make([]Result, 0, len(ops))
	for _, op := range ops {
		result, committed, err := api.Store.Submit(r.Context(), device, op, r.Header.Get("X-TabNest-Generation"))
		if err != nil {
			return err
		}
		if committed {
			api.publish(result.Seq)
		}
		results = append(results, result)
	}
	return reply(w, results)
}

func (api *API) revoke(w http.ResponseWriter, r *http.Request, _ string) error {
	id := r.PathValue("id")
	if !ValidID(id) {
		return apiError{400, "INVALID_DEVICE"}
	}
	if err := api.Store.Revoke(r.Context(), id); err != nil {
		return err
	}
	api.mu.Lock()
	if client := api.clients[id]; client != nil {
		client.cancel()
	}
	api.mu.Unlock()
	return reply(w, map[string]bool{"ok": true})
}

func (api *API) publish(seq int64) {
	api.mu.Lock()
	defer api.mu.Unlock()
	for _, client := range api.clients {
		client.head = max(client.head, seq)
		select {
		case client.notify <- struct{}{}:
		default:
		}
	}
}

func chromeOrigin(origin string) bool {
	if origin == "" {
		return true
	}
	id, ok := strings.CutPrefix(origin, "chrome-extension://")
	if !ok || len(id) != 32 {
		return false
	}
	for _, letter := range id {
		if letter < 'a' || letter > 'p' {
			return false
		}
	}
	return true
}

func (api *API) stream(w http.ResponseWriter, r *http.Request) {
	if !chromeOrigin(r.Header.Get("Origin")) {
		http.Error(w, "invalid origin", http.StatusForbidden)
		return
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(2048)
	authCtx, finishAuth := context.WithTimeout(r.Context(), 5*time.Second)
	var auth struct{ Type, Token string }
	err = wsjson.Read(authCtx, conn, &auth)
	if err != nil || auth.Type != "auth" {
		finishAuth()
		_ = conn.Close(websocket.StatusPolicyViolation, "auth required")
		return
	}
	device, err := api.Store.Auth(authCtx, auth.Token)
	finishAuth()
	if err != nil {
		_ = conn.Close(websocket.StatusPolicyViolation, "auth failed")
		return
	}

	ctx, cancel := context.WithCancel(conn.CloseRead(r.Context()))
	defer cancel()
	client := &subscriber{cancel: cancel, notify: make(chan struct{}, 1)}
	api.mu.Lock()
	if api.clients == nil {
		api.clients = make(map[string]*subscriber)
	}
	if old := api.clients[device]; old != nil {
		old.cancel()
	}
	api.clients[device] = client
	api.mu.Unlock()
	defer func() {
		api.mu.Lock()
		if api.clients[device] == client {
			delete(api.clients, device)
		}
		api.mu.Unlock()
	}()

	// Recheck after registration, covering revocation racing with registration.
	if _, err := api.Store.Auth(ctx, auth.Token); err != nil {
		return
	}
	head, err := api.Store.Head(ctx)
	if err != nil || writeMessage(ctx, conn, "ready", head) != nil {
		return
	}
	heartbeat := time.NewTicker(20 * time.Second)
	defer heartbeat.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-heartbeat.C:
			if err := writeMessage(ctx, conn, "ping", 0); err != nil {
				return
			}
		case <-client.notify:
			api.mu.Lock()
			next := client.head
			api.mu.Unlock()
			if next > head {
				if err := writeMessage(ctx, conn, "head", next); err != nil {
					return
				}
				head = next
			}
		}
	}
}

func writeMessage(ctx context.Context, conn *websocket.Conn, kind string, seq int64) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return wsjson.Write(ctx, conn, struct {
		Type string `json:"type"`
		Seq  int64  `json:"seq"`
	}{kind, seq})
}
