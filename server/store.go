package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	_ "modernc.org/sqlite"
)

const schema = `
CREATE TABLE IF NOT EXISTS stores (
	name       TEXT PRIMARY KEY,
	epoch      TEXT NOT NULL,
	rev        INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS items (
	store TEXT NOT NULL,
	key   TEXT NOT NULL,
	value TEXT,             -- NULL: the key is deleted
	rev   INTEGER NOT NULL, -- store revision in which the key last changed
	PRIMARY KEY (store, key)
);
CREATE INDEX IF NOT EXISTS items_rev ON items (store, rev);
`

// Keys and values are stored as the original JSON text of the string, not as a Go string.
// localStorage can contain lone surrogates (for example, from lz-string), and decoding
// them in Go would silently turn them into U+FFFD.

type Op struct {
	Key   json.RawMessage `json:"key"`
	Value json.RawMessage `json:"value"` // null: delete the key
	Base  int64           `json:"base"`  // key revision known to the client
}

type SyncRequest struct {
	Store string `json:"store"`
	Epoch string `json:"epoch"`
	Since int64  `json:"since"`
	Init  bool   `json:"init"` // first connection of a browser: Ops holds its entire localStorage
	Ops   []Op   `json:"ops"`
}

type Change struct {
	Key   json.RawMessage `json:"key"`
	Value json.RawMessage `json:"value"`
	Rev   int64           `json:"rev"`
}

type SyncResponse struct {
	Epoch   string   `json:"epoch"`
	Rev     int64    `json:"rev"`
	Reset   bool     `json:"reset"`   // not the store the client remembers: it must connect again
	Replace bool     `json:"replace"` // Changes holds the full state, Ops were discarded
	Changes []Change `json:"changes"`
}

type StoreInfo struct {
	Name      string `json:"name"`
	Epoch     string `json:"epoch"`
	Rev       int64  `json:"rev"`
	Keys      int64  `json:"keys"`
	UpdatedAt int64  `json:"updatedAt"`
}

type Store struct{ db *sql.DB }

func OpenStore(path string) (*Store, error) {
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1) // all transactions run strictly one at a time
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	return &Store{db}, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) List(ctx context.Context) ([]StoreInfo, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT name, epoch, rev, updated_at,
		       (SELECT count(*) FROM items WHERE store = name AND value IS NOT NULL)
		FROM stores ORDER BY name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []StoreInfo{}
	for rows.Next() {
		var i StoreInfo
		if err := rows.Scan(&i.Name, &i.Epoch, &i.Rev, &i.UpdatedAt, &i.Keys); err != nil {
			return nil, err
		}
		list = append(list, i)
	}
	return list, rows.Err()
}

// Sync applies the client's edits and returns everyone else's in one transaction.
// If someone else has changed the key since Op.Base, the server value stays.
// changed reports whether a new revision was created.
func (s *Store) Sync(ctx context.Context, req SyncRequest) (res SyncResponse, changed bool, err error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return res, false, err
	}
	defer tx.Rollback()

	var epoch string
	var rev int64
	err = tx.QueryRowContext(ctx, `SELECT epoch, rev FROM stores WHERE name = ?`, req.Store).Scan(&epoch, &rev)
	exists := err == nil
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return res, false, err
	}

	if !req.Init && (!exists || epoch != req.Epoch) {
		return SyncResponse{Reset: true, Changes: []Change{}}, false, nil
	}
	if !exists {
		epoch = rand.Text()
		if _, err := tx.ExecContext(ctx, `INSERT INTO stores (name, epoch, rev, updated_at) VALUES (?, ?, 0, ?)`,
			req.Store, epoch, time.Now().UnixMilli()); err != nil {
			return res, false, err
		}
	}

	if req.Init {
		live, err := queryChanges(ctx, tx, `SELECT key, value, rev FROM items WHERE store = ? AND value IS NOT NULL`, req.Store)
		if err != nil {
			return res, false, err
		}
		if len(live) > 0 {
			return SyncResponse{Epoch: epoch, Rev: rev, Replace: true, Changes: live}, false, nil
		}
	}

	next := rev + 1
	var rejected []Change
	for _, op := range req.Ops {
		var value sql.NullString
		var itemRev int64
		err := tx.QueryRowContext(ctx, `SELECT value, rev FROM items WHERE store = ? AND key = ?`,
			req.Store, string(op.Key)).Scan(&value, &itemRev)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return res, false, err
		}
		if string(rawValue(value)) == string(op.Value) {
			continue // already has this value (or the key does not exist anyway)
		}
		if itemRev > op.Base && !req.Init {
			if itemRev <= req.Since { // otherwise it is included in the general query below
				rejected = append(rejected, Change{op.Key, rawValue(value), itemRev})
			}
			continue
		}
		newValue := sql.NullString{String: string(op.Value), Valid: string(op.Value) != "null"}
		if _, err := tx.ExecContext(ctx, `
			INSERT INTO items (store, key, value, rev) VALUES (?, ?, ?, ?)
			ON CONFLICT (store, key) DO UPDATE SET value = excluded.value, rev = excluded.rev`,
			req.Store, string(op.Key), newValue, next); err != nil {
			return res, false, err
		}
		changed = true
	}

	res = SyncResponse{Epoch: epoch, Rev: rev, Changes: []Change{}}
	if !req.Init {
		res.Changes, err = queryChanges(ctx, tx,
			`SELECT key, value, rev FROM items WHERE store = ? AND rev > ? AND rev <= ?`, req.Store, req.Since, rev)
		if err != nil {
			return res, false, err
		}
		res.Changes = append(res.Changes, rejected...)
	}
	if changed {
		res.Rev = next
		if _, err := tx.ExecContext(ctx, `UPDATE stores SET rev = ?, updated_at = ? WHERE name = ?`,
			next, time.Now().UnixMilli(), req.Store); err != nil {
			return res, false, err
		}
	}
	return res, changed, tx.Commit()
}

func rawValue(v sql.NullString) json.RawMessage {
	if !v.Valid {
		return json.RawMessage("null")
	}
	return json.RawMessage(v.String)
}

func queryChanges(ctx context.Context, tx *sql.Tx, query string, args ...any) ([]Change, error) {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Change{}
	for rows.Next() {
		var key string
		var value sql.NullString
		var rev int64
		if err := rows.Scan(&key, &value, &rev); err != nil {
			return nil, err
		}
		list = append(list, Change{json.RawMessage(key), rawValue(value), rev})
	}
	return list, rows.Err()
}
