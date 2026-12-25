package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	maxBody   = 64 << 20
	heartbeat = 15 * time.Second
)

// Event tells subscribers that a store has reached revision Rev.
// The client fetches the data itself through /api/sync.
type Event struct {
	Store string `json:"store"`
	Epoch string `json:"epoch"`
	Rev   int64  `json:"rev"`
}

type hub struct {
	mu   sync.Mutex
	subs map[chan Event]struct{}
}

func (h *hub) subscribe() chan Event {
	ch := make(chan Event, 64)
	h.mu.Lock()
	defer h.mu.Unlock()
	h.subs[ch] = struct{}{}
	return ch
}

func (h *hub) unsubscribe(ch chan Event) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, ok := h.subs[ch]; ok {
		delete(h.subs, ch)
		close(ch)
	}
}

func (h *hub) publish(e Event) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subs {
		select {
		case ch <- e:
		default: // too slow to read: disconnect it, it gets all revisions when it reconnects
			delete(h.subs, ch)
			close(ch)
		}
	}
}

type server struct {
	store *Store
	hub   *hub
	token [32]byte
}

func newHandler(store *Store, token string) http.Handler {
	s := &server{store, &hub{subs: map[chan Event]struct{}{}}, sha256.Sum256([]byte(token))}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/stores", s.handleStores)
	mux.HandleFunc("POST /api/sync", s.handleSync)
	mux.HandleFunc("GET /api/events", s.handleEvents)
	return s.auth(mux)
}

func (s *server) auth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		sum := sha256.Sum256([]byte(token))
		if !ok || subtle.ConstantTimeCompare(sum[:], s.token[:]) != 1 {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *server) handleStores(w http.ResponseWriter, r *http.Request) {
	list, err := s.store.List(r.Context())
	if err != nil {
		internalError(w, err)
		return
	}
	writeJSON(w, list)
}

func (s *server) handleSync(w http.ResponseWriter, r *http.Request) {
	var req SyncRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBody)).Decode(&req); err != nil {
		status := http.StatusBadRequest
		if tooBig := (*http.MaxBytesError)(nil); errors.As(err, &tooBig) {
			status = http.StatusRequestEntityTooLarge
		}
		http.Error(w, err.Error(), status)
		return
	}
	if err := validate(req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	res, changed, err := s.store.Sync(r.Context(), req)
	if err != nil {
		internalError(w, err)
		return
	}
	if changed {
		s.hub.publish(Event{req.Store, res.Epoch, res.Rev})
	}
	writeJSON(w, res)
}

func validate(req SyncRequest) error {
	if req.Store == "" {
		return errors.New("store is required")
	}
	for i, op := range req.Ops {
		if len(op.Key) == 0 || op.Key[0] != '"' {
			return fmt.Errorf("ops[%d].key must be a string", i)
		}
		if len(op.Value) == 0 || (op.Value[0] != '"' && string(op.Value) != "null") {
			return fmt.Errorf("ops[%d].value must be a string or null", i)
		}
	}
	return nil
}

// handleEvents keeps a Server-Sent Events stream open: first the current revisions
// of all stores, then every change.
func (s *server) handleEvents(w http.ResponseWriter, r *http.Request) {
	ch := s.hub.subscribe() // before List, so that no change in between is lost
	defer s.hub.unsubscribe(ch)
	list, err := s.store.List(r.Context())
	if err != nil {
		internalError(w, err)
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Accel-Buffering", "no") // nginx: do not buffer the stream
	rc := http.NewResponseController(w)
	send := func(text string) bool {
		rc.SetWriteDeadline(time.Now().Add(heartbeat))
		_, err := fmt.Fprint(w, text)
		return err == nil && rc.Flush() == nil
	}
	sendEvent := func(e Event) bool {
		data, _ := json.Marshal(e)
		return send("data: " + string(data) + "\n\n")
	}

	if !send(": connected\n\n") {
		return
	}
	for _, i := range list {
		if !sendEvent(Event{i.Name, i.Epoch, i.Rev}) {
			return
		}
	}
	ticker := time.NewTicker(heartbeat)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			if !send(": ping\n\n") {
				return
			}
		case e, ok := <-ch:
			if !ok || !sendEvent(e) {
				return
			}
		}
	}
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		log.Printf("write response: %v", err)
	}
}

func internalError(w http.ResponseWriter, err error) {
	log.Printf("internal error: %v", err)
	http.Error(w, "internal error", http.StatusInternalServerError)
}
