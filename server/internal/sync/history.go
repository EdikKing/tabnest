package sync

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"reflect"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

type SnapshotInfo struct {
	ID        string    `json:"id"`
	CreatedAt time.Time `json:"createdAt"`
	Seq       int64     `json:"seq"`
	Reason    string    `json:"reason"`
	Label     string    `json:"label"`
	Count     int       `json:"count"`
}

type HistoryPreview struct {
	SnapshotInfo
	ExpectedSeq int64    `json:"expectedSeq"`
	Generation  string   `json:"generation"`
	Records     []Record `json:"records"`
}

const historyColumns = "id,created_at,seq,reason,label,jsonb_array_length(records)"

var ErrSnapshotMissing = errors.New("SNAPSHOT_MISSING")
var ErrGeneration = errors.New("RESET_CURSOR")

func activeRecords(ctx context.Context, tx pgx.Tx) ([]Record, error) {
	rows, err := tx.Query(ctx, "SELECT "+recordColumns+" FROM records WHERE kind IN ('group','tab') AND deletion_id IS NULL ORDER BY kind,id")
	if err != nil {
		return nil, err
	}
	records, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Record])
	if records == nil {
		records = []Record{}
	}
	return records, err
}

func insertHistory(ctx context.Context, tx pgx.Tx, seq int64, reason, label string, records []Record) (SnapshotInfo, error) {
	var info SnapshotInfo
	err := tx.QueryRow(ctx, "INSERT INTO history_snapshots (seq,reason,label,records) VALUES ($1,$2,$3,$4) RETURNING "+historyColumns,
		seq, reason, label, records).Scan(&info.ID, &info.CreatedAt, &info.Seq, &info.Reason, &info.Label, &info.Count)
	return info, err
}

func (s Store) SaveHistory(ctx context.Context, reason, label string) (SnapshotInfo, error) {
	var info SnapshotInfo
	err := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		var seq int64
		if err := tx.QueryRow(ctx, "SELECT seq FROM sync_head FOR UPDATE").Scan(&seq); err != nil {
			return err
		}
		if reason == "periodic" {
			if _, err := tx.Exec(ctx, "DELETE FROM history_snapshots WHERE created_at < now() - interval '30 days'"); err != nil {
				return err
			}
			var covered bool
			err := tx.QueryRow(ctx, "SELECT EXISTS (SELECT 1 FROM history_snapshots WHERE reason='periodic' AND seq=$1)", seq).Scan(&covered)
			if err != nil || covered {
				return err
			}
		}
		records, err := activeRecords(ctx, tx)
		if err != nil {
			return err
		}
		if reason == "periodic" && len(records) == 0 {
			return nil
		}
		info, err = insertHistory(ctx, tx, seq, reason, label, records)
		return err
	})
	return info, err
}

func (s Store) Histories(ctx context.Context, before string) ([]SnapshotInfo, error) {
	rows, err := s.Pool.Query(ctx, `SELECT `+historyColumns+` FROM history_snapshots
		WHERE ($1::uuid IS NULL OR (created_at,id) < (SELECT created_at,id FROM history_snapshots WHERE id=$1))
		AND created_at >= now() - interval '30 days' ORDER BY created_at DESC,id DESC LIMIT 50`, optionalID(before))
	if err != nil {
		return nil, err
	}
	list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[SnapshotInfo])
	if list == nil {
		list = []SnapshotInfo{}
	}
	return list, err
}

func optionalID(id string) *string {
	if id == "" {
		return nil
	}
	return &id
}

func readHistory(ctx context.Context, tx pgx.Tx, id string) (HistoryPreview, error) {
	var preview HistoryPreview
	err := tx.QueryRow(ctx, `SELECT `+historyColumns+`,records FROM history_snapshots
		WHERE id=$1 AND created_at >= now() - interval '30 days'`, id).Scan(
		&preview.ID, &preview.CreatedAt, &preview.Seq, &preview.Reason, &preview.Label, &preview.Count, &preview.Records)
	if errors.Is(err, pgx.ErrNoRows) {
		err = ErrSnapshotMissing
	}
	return preview, err
}

func (s Store) PreviewHistory(ctx context.Context, id string) (HistoryPreview, error) {
	var preview HistoryPreview
	err := pgx.BeginTxFunc(ctx, s.Pool, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		var err error
		preview, err = readHistory(ctx, tx, id)
		if err != nil {
			return err
		}
		return tx.QueryRow(ctx, "SELECT seq,generation FROM sync_head").Scan(&preview.ExpectedSeq, &preview.Generation)
	})
	return preview, err
}

func restoreHistory(ctx context.Context, tx pgx.Tx, op Operation, change *Change, result *Result) error {
	if op.ExpectedSeq == nil || *op.ExpectedSeq != change.Seq-1 {
		result.Code = "SNAPSHOT_CHANGED"
		return nil
	}
	preview, err := readHistory(ctx, tx, op.EntityID)
	if errors.Is(err, ErrSnapshotMissing) {
		result.Code = "SNAPSHOT_MISSING"
		return nil
	}
	if err != nil {
		return err
	}
	// Save an undo point before touching any saved records. Records created after the
	// selected snapshot stay in the library.
	before, err := activeRecords(ctx, tx)
	if err != nil {
		return err
	}
	present := make(map[string]Record, len(before))
	for _, record := range before {
		present[record.Kind+"/"+record.ID] = record
	}
	restoredGroups := make(map[string]bool)
	for _, record := range preview.Records {
		if record.Kind == "group" {
			restoredGroups[record.ID] = true
		}
	}
	for _, record := range preview.Records {
		fields := maps.Clone(record.Fields)
		if parent, ok := fields["groupId"].(string); ok && !restoredGroups[parent] && present["group/"+parent].ID == "" {
			fields["groupId"] = nil
		}
		current, ok := present[record.Kind+"/"+record.ID]
		if ok && reflect.DeepEqual(current.Fields, fields) {
			continue
		}
		record.Fields = fields
		record.Revisions = make(map[string]int64, len(fields))
		for field := range fields {
			record.Revisions[field] = change.Seq
		}
		record.DeletionID, record.DeletedAt, record.ExpiresAt = nil, nil, nil
		change.Records = append(change.Records, record)
	}
	if len(change.Records) == 0 {
		return nil
	}
	change.Historical = true
	if _, err = insertHistory(ctx, tx, change.Seq-1, "before_restore", "", before); err != nil {
		return err
	}
	for _, record := range change.Records {
		if err = writeRecord(ctx, tx, record); err != nil {
			return err
		}
	}
	return nil
}

func (s Store) MaintainHistory(ctx context.Context, interval time.Duration, onError func(error)) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		run, cancel := context.WithTimeout(ctx, 30*time.Second)
		_, err := s.SaveHistory(run, "periodic", "")
		cancel()
		if err != nil && ctx.Err() == nil {
			onError(err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (api *API) histories(w http.ResponseWriter, r *http.Request, _ string) error {
	before := r.URL.Query().Get("before")
	if before != "" && !ValidID(before) {
		return apiError{400, "INVALID_SNAPSHOT"}
	}
	items, err := api.Store.Histories(r.Context(), before)
	if err != nil {
		return err
	}
	return reply(w, items)
}

func (api *API) createHistory(w http.ResponseWriter, r *http.Request, _ string) error {
	var body struct{ Label string }
	if err := readBody(w, r, 4096, &body); err != nil {
		return err
	}
	label := strings.TrimSpace(body.Label)
	if len(label) > 240 {
		return apiError{400, "INVALID_SNAPSHOT"}
	}
	info, err := api.Store.SaveHistory(r.Context(), "manual", label)
	if err != nil {
		return err
	}
	return reply(w, info)
}

func (api *API) previewHistory(w http.ResponseWriter, r *http.Request, _ string) error {
	id := r.PathValue("id")
	if !ValidID(id) {
		return apiError{400, "INVALID_SNAPSHOT"}
	}
	preview, err := api.Store.PreviewHistory(r.Context(), id)
	if err != nil {
		return err
	}
	return reply(w, preview)
}

func (api *API) restoreHistory(w http.ResponseWriter, r *http.Request, device string) error {
	id := r.PathValue("id")
	var body struct {
		OpID        string `json:"opId"`
		ExpectedSeq *int64 `json:"expectedSeq"`
	}
	if err := readBody(w, r, 4096, &body); err != nil {
		return err
	}
	if !ValidID(body.OpID) || !ValidID(id) || body.ExpectedSeq == nil {
		return apiError{400, "INVALID_SNAPSHOT"}
	}
	result, committed, err := api.Store.Submit(r.Context(), device, Operation{
		ID: body.OpID, Kind: "snapshot", Type: "restore_snapshot", EntityID: id, ExpectedSeq: body.ExpectedSeq,
	}, r.Header.Get("X-TabNest-Generation"))
	if err != nil {
		return err
	}
	switch result.Code {
	case "":
	case "SNAPSHOT_MISSING":
		return ErrSnapshotMissing
	default:
		return apiError{409, result.Code}
	}
	if committed {
		api.publish(result.Seq)
	}
	return reply(w, result)
}
