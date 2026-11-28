package sync

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed schema.sql
var schema string

var ErrUnauthorized = errors.New("UNAUTHORIZED")
var ErrPairing = errors.New("PAIRING_EXPIRED")

type Store struct{ Pool *pgxpool.Pool }

func (s Store) Migrate(ctx context.Context) error {
	return pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(473073101)"); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, schema)
		return err
	})
}

func secret(size int) string {
	value := make([]byte, size)
	if _, err := rand.Read(value); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(value)
}

func hash(value string) []byte {
	digest := sha256.Sum256([]byte(value))
	return digest[:]
}

func (s Store) NewPairCode(ctx context.Context) (string, error) {
	code := secret(12)
	_, err := s.Pool.Exec(ctx, `WITH expired AS (DELETE FROM pairing_codes WHERE expires_at <= now())
		INSERT INTO pairing_codes VALUES ($1, now() + interval '10 minutes')`, hash(code))
	return code, err
}

type Credentials struct {
	LibraryID string `json:"libraryId"`
	DeviceID  string `json:"deviceId"`
	Token     string `json:"token"`
}

func (s Store) Pair(ctx context.Context, code, name string) (Credentials, error) {
	result := Credentials{Token: secret(32)}
	err := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, "DELETE FROM pairing_codes WHERE code_hash=$1 AND expires_at > now()", hash(code))
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return ErrPairing
		}
		err = tx.QueryRow(ctx, "SELECT library_id FROM sync_head").Scan(&result.LibraryID)
		if err != nil {
			return err
		}
		return tx.QueryRow(ctx, "INSERT INTO devices (name,token_hash) VALUES ($1,$2) RETURNING id",
			name, hash(result.Token)).Scan(&result.DeviceID)
	})
	return result, err
}

func (s Store) Auth(ctx context.Context, token string) (string, error) {
	if len(token) != 43 {
		return "", ErrUnauthorized
	}
	var id string
	err := s.Pool.QueryRow(ctx, "SELECT id FROM devices WHERE token_hash=$1 AND revoked_at IS NULL", hash(token)).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", ErrUnauthorized
	}
	return id, err
}

type Device struct {
	ID        string     `json:"id"`
	Name      string     `json:"name"`
	CreatedAt time.Time  `json:"createdAt"`
	RevokedAt *time.Time `json:"revokedAt,omitempty"`
}

func (s Store) Devices(ctx context.Context) ([]Device, error) {
	rows, err := s.Pool.Query(ctx, "SELECT id, name, created_at, revoked_at FROM devices ORDER BY created_at")
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Device])
}

func (s Store) Revoke(ctx context.Context, id string) error {
	_, err := s.Pool.Exec(ctx, "UPDATE devices SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL", id)
	return err
}

type Fields map[string]any

type Record struct {
	Kind       string           `json:"kind"`
	ID         string           `json:"id"`
	Fields     Fields           `json:"fields"`
	Revisions  map[string]int64 `json:"revisions"`
	DeletionID *string          `json:"deletionId,omitempty"`
	DeletedAt  *int64           `json:"deletedAt,omitempty"`
	ExpiresAt  *int64           `json:"expiresAt,omitempty"`
}

type Operation struct {
	ExpectedSeq   *int64            `json:"expectedSeq,omitempty"`
	ID            string            `json:"id"`
	Type          string            `json:"type"`
	Kind          string            `json:"kind"`
	EntityID      string            `json:"entityId"`
	Fields        Fields            `json:"fields,omitempty"`
	Base          map[string]int64  `json:"base,omitempty"`
	After         map[string]string `json:"after,omitempty"`
	Members       []string          `json:"members,omitempty"`
	DeletionID    string            `json:"deletionId,omitempty"`
	RetentionDays int               `json:"retentionDays,omitempty"`
	ConflictID    string            `json:"conflictId,omitempty"`
}

type Conflict struct {
	ID       string    `json:"id"`
	DeviceID string    `json:"deviceId"`
	Code     string    `json:"code"`
	Record   *Record   `json:"record,omitempty"`
	Attempt  Operation `json:"attempt"`
}

type Change struct {
	Historical bool      `json:"historical,omitempty"`
	Seq        int64     `json:"seq"`
	OpID       string    `json:"opId"`
	DeviceID   string    `json:"deviceId"`
	Records    []Record  `json:"records,omitempty"`
	Conflict   *Conflict `json:"conflict,omitempty"`
	Resolved   string    `json:"resolved,omitempty"`
}

type Result struct {
	ID      string   `json:"id"`
	Seq     int64    `json:"seq"`
	Code    string   `json:"code,omitempty"`
	Applied []string `json:"applied,omitempty"`
}

type Snapshot struct {
	Generation string     `json:"generation"`
	Restored   bool       `json:"restored,omitempty"`
	LibraryID  string     `json:"libraryId"`
	Seq        int64      `json:"seq"`
	Records    []Record   `json:"records"`
	Conflicts  []Conflict `json:"conflicts"`
}

func (s Store) Head(ctx context.Context) (int64, error) {
	var head int64
	err := s.Pool.QueryRow(ctx, "SELECT seq FROM sync_head").Scan(&head)
	return head, err
}

const recordColumns = "kind,id,fields,revisions,deletion_id,deleted_at,expires_at"

func (s Store) Snapshot(ctx context.Context) (Snapshot, error) {
	snapshot := Snapshot{Records: []Record{}, Conflicts: []Conflict{}}
	err := pgx.BeginTxFunc(ctx, s.Pool, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, "SELECT library_id,seq,generation,restored_at IS NOT NULL FROM sync_head").Scan(&snapshot.LibraryID, &snapshot.Seq, &snapshot.Generation, &snapshot.Restored); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, "SELECT "+recordColumns+" FROM records ORDER BY kind,id")
		if err != nil {
			return err
		}
		snapshot.Records, err = pgx.CollectRows(rows, pgx.RowToStructByPos[Record])
		if err != nil {
			return err
		}
		rows, err = tx.Query(ctx, "SELECT details FROM conflicts WHERE NOT resolved ORDER BY id")
		if err != nil {
			return err
		}
		snapshot.Conflicts, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Conflict, error) {
			var conflict Conflict
			err := row.Scan(&conflict)
			return conflict, err
		})
		return err
	})
	return snapshot, err
}

func (s Store) Changes(ctx context.Context, after int64) ([]Change, error) {
	rows, err := s.Pool.Query(ctx, "SELECT event FROM changes WHERE seq > $1 ORDER BY seq LIMIT 200", after)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Change, error) {
		var change Change
		err := row.Scan(&change)
		return change, err
	})
}

func (s Store) Submit(ctx context.Context, device string, op Operation, generation string) (Result, bool, error) {
	payload, err := json.Marshal(op)
	if err != nil {
		return Result{}, false, err
	}
	digest := hash(string(payload))
	result := Result{ID: op.ID}
	committed := false
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		var seq int64
		// Lock before allocating a number so a cursor can never skip an uncommitted event.
		var current string
		if err := tx.QueryRow(ctx, "SELECT seq,generation FROM sync_head FOR UPDATE").Scan(&seq, &current); err != nil {
			return err
		}
		if generation != current {
			return ErrGeneration
		}
		var active bool
		if err := tx.QueryRow(ctx, "SELECT revoked_at IS NULL FROM devices WHERE id=$1 FOR SHARE", device).Scan(&active); err != nil {
			return err
		}
		if !active {
			return ErrUnauthorized
		}
		var prior Result
		var owner string
		var priorDigest []byte
		err := tx.QueryRow(ctx, "SELECT device_id,digest,result FROM operations WHERE op_id=$1", op.ID).Scan(&owner, &priorDigest, &prior)
		switch {
		case err == nil:
			if owner != device || !bytes.Equal(priorDigest, digest) {
				result.Code = "OP_ID_REUSED"
				return nil
			}
			result = prior
			return nil
		case !errors.Is(err, pgx.ErrNoRows):
			return err
		}
		change := Change{Seq: seq + 1, OpID: op.ID, DeviceID: device}
		if err := applyOperation(ctx, tx, op, &change, &result); err != nil {
			return err
		}
		if len(change.Records) > 0 || change.Conflict != nil || change.Resolved != "" {
			result.Seq = change.Seq
			if change.Conflict != nil {
				_, err = tx.Exec(ctx, "INSERT INTO conflicts (id,details) VALUES ($1,$2)", op.ID, change.Conflict)
				if err != nil {
					return err
				}
			}
			_, err = tx.Exec(ctx, "INSERT INTO changes VALUES ($1,$2)", change.Seq, change)
			if err != nil {
				return err
			}
			_, err = tx.Exec(ctx, "UPDATE sync_head SET seq=$1", change.Seq)
			if err != nil {
				return err
			}
			committed = true
		}
		_, err = tx.Exec(ctx, "INSERT INTO operations VALUES ($1,$2,$3,$4,$5,$6)", op.ID, device, digest, op.Kind, op.EntityID, result)
		return err
	})
	return result, committed && err == nil, err
}
