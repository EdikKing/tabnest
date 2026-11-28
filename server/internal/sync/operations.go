package sync

import (
	"context"
	"errors"
	"math"
	"net/url"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

var uuidPattern = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)
var domainPattern = regexp.MustCompile(`^[a-z0-9-]+(\.[a-z0-9-]+)*$`)

func ValidID(value string) bool { return uuidPattern.MatchString(value) }

func validOperation(op Operation) bool {
	if !ValidID(op.ID) || (op.ConflictID != "" && !ValidID(op.ConflictID)) {
		return false
	}
	switch op.Type {
	case "create", "patch", "delete", "restore", "dismiss", "restore_snapshot":
	default:
		return false
	}
	if op.Type == "dismiss" {
		return op.ConflictID != ""
	}
	if op.Type == "restore_snapshot" {
		return op.Kind == "snapshot" && ValidID(op.EntityID) && op.ExpectedSeq != nil && op.ConflictID == ""
	}
	switch op.Kind {
	case "tab", "group":
		if !ValidID(op.EntityID) {
			return false
		}
	case "rule":
		kind, id, ok := strings.Cut(op.EntityID, ":")
		if !ok || (kind != "group" && kind != "tab") || !ValidID(id) {
			return false
		}
	case "settings":
		if op.EntityID != "idle" {
			return false
		}
	default:
		return false
	}
	switch op.Type {
	case "delete":
		if (op.Kind != "group" && op.Kind != "tab") || (op.RetentionDays != 7 && op.RetentionDays != 30 && op.RetentionDays != 90) {
			return false
		}
		for _, id := range op.Members {
			if !ValidID(id) {
				return false
			}
		}
		return len(op.Members) <= 2000
	case "restore":
		return (op.Kind == "tab" || op.Kind == "group") && ValidID(op.DeletionID)
	}
	if len(op.Fields) == 0 {
		return false
	}
	if op.Type == "create" {
		required := map[string]int{"group": 3, "tab": 4, "rule": 1, "settings": 3}
		if len(op.Fields) != required[op.Kind] {
			return false
		}
	}
	for key, value := range op.Fields {
		if !validField(op.Kind, op.EntityID, key, value) {
			return false
		}
	}
	for key, id := range op.After {
		if _, ok := op.Fields[key]; !ok || !ValidID(id) {
			return false
		}
	}
	for key, seq := range op.Base {
		if _, ok := op.Fields[key]; !ok || seq < 0 {
			return false
		}
	}
	return true
}

func validField(kind, id, key string, value any) bool {
	switch kind + "." + key {
	case "tab.title", "group.title":
		text, ok := value.(string)
		return ok && len(text) <= 8192
	case "group.color":
		text, ok := value.(string)
		return ok && slices.Contains([]string{"grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"}, text)
	case "group.order", "tab.order":
		return integer(value, 0, math.MaxInt32)
	case "tab.url":
		text, ok := value.(string)
		if !ok || len(text) > 65536 {
			return false
		}
		u, err := url.Parse(text)
		return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != ""
	case "tab.groupId":
		text, ok := value.(string)
		return value == nil || (ok && ValidID(text))
	case "rule.threshold":
		return value == nil || (value == "never" && strings.HasPrefix(id, "tab:")) || integer(value, 30, 150119987579)
	case "settings.thresholdMinutes":
		return integer(value, 30, 150119987579)
	case "settings.includeUngrouped":
		_, ok := value.(bool)
		return ok
	case "settings.excludedDomains":
		domains, ok := value.([]any)
		if !ok || len(domains) > 500 {
			return false
		}
		for _, value := range domains {
			domain, ok := value.(string)
			if !ok || len(domain) > 253 || !domainPattern.MatchString(domain) {
				return false
			}
		}
		return true
	}
	return false
}

func integer(value any, min, max float64) bool {
	number, ok := value.(float64)
	return ok && number >= min && number <= max && math.Trunc(number) == number
}

func getRecord(ctx context.Context, tx pgx.Tx, kind, id string) (*Record, error) {
	var result Record
	err := tx.QueryRow(ctx, "SELECT "+recordColumns+" FROM records WHERE kind=$1 AND id=$2", kind, id).
		Scan(&result.Kind, &result.ID, &result.Fields, &result.Revisions, &result.DeletionID, &result.DeletedAt, &result.ExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return &result, err
}

func writeRecord(ctx context.Context, tx pgx.Tx, record Record) error {
	_, err := tx.Exec(ctx, `INSERT INTO records VALUES ($1,$2,$3,$4,$5,$6,$7)
		ON CONFLICT (kind,id) DO UPDATE SET fields=excluded.fields, revisions=excluded.revisions,
		deletion_id=excluded.deletion_id, deleted_at=excluded.deleted_at, expires_at=excluded.expires_at`,
		record.Kind, record.ID, record.Fields, record.Revisions, record.DeletionID, record.DeletedAt, record.ExpiresAt)
	return err
}

func addConflict(change *Change, result *Result, op Operation, code string, record *Record) {
	result.Code = code
	change.Conflict = &Conflict{ID: op.ID, DeviceID: change.DeviceID, Code: code, Record: record, Attempt: op}
}

func applyOperation(ctx context.Context, tx pgx.Tx, op Operation, change *Change, result *Result) error {
	for _, revision := range op.Base {
		if revision >= change.Seq {
			result.Code = "INVALID_OPERATION"
			return nil
		}
	}
	if !validOperation(op) {
		result.Code = "INVALID_OPERATION"
		return nil
	}
	if op.ConflictID != "" {
		var conflict Conflict
		err := tx.QueryRow(ctx, "SELECT details FROM conflicts WHERE id=$1 AND NOT resolved", op.ConflictID).Scan(&conflict)
		if errors.Is(err, pgx.ErrNoRows) || (err == nil && op.Type != "dismiss" &&
			(conflict.Attempt.Kind != op.Kind || conflict.Attempt.EntityID != op.EntityID)) {
			result.Code = "CONFLICT_ALREADY_HANDLED"
			return nil
		}
		if err != nil {
			return err
		}
	}

	if op.Type == "restore_snapshot" {
		return restoreHistory(ctx, tx, op, change, result)
	}
	var err error
	switch op.Type {
	case "create", "patch":
		err = editRecord(ctx, tx, op, change, result)
	case "delete", "restore":
		err = markRecords(ctx, tx, op, change, result)
	}
	if err != nil {
		return err
	}
	if result.Code == "" && op.ConflictID != "" {
		if _, err := tx.Exec(ctx, "UPDATE conflicts SET resolved=true WHERE id=$1", op.ConflictID); err != nil {
			return err
		}
		change.Resolved = op.ConflictID
	}
	return nil
}

func editRecord(ctx context.Context, tx pgx.Tx, op Operation, change *Change, result *Result) error {
	record, err := getRecord(ctx, tx, op.Kind, op.EntityID)
	if err != nil {
		return err
	}
	if record != nil && record.DeletionID != nil {
		addConflict(change, result, op, "ENTITY_DELETED", record)
		return nil
	}
	if record == nil {
		if op.Type != "create" {
			addConflict(change, result, op, "MISSING_RECORD", nil)
			return nil
		}
		record = &Record{Kind: op.Kind, ID: op.EntityID, Fields: Fields{}, Revisions: map[string]int64{}}
	}
	if parent, ok := op.Fields["groupId"].(string); ok {
		group, err := getRecord(ctx, tx, "group", parent)
		if err != nil {
			return err
		}
		if group == nil || group.DeletionID != nil {
			addConflict(change, result, op, "PARENT_UNAVAILABLE", record)
			return nil
		}
	}
	if op.Kind == "rule" {
		kind, id, _ := strings.Cut(op.EntityID, ":")
		target, err := getRecord(ctx, tx, kind, id)
		if err != nil {
			return err
		}
		if target == nil || target.DeletionID != nil {
			addConflict(change, result, op, "PARENT_UNAVAILABLE", record)
			return nil
		}
	}
	conflicting := Fields{}
	for field, value := range op.Fields {
		existing, exists := record.Fields[field]
		if exists && reflect.DeepEqual(existing, value) {
			continue
		}
		revision := op.Base[field]
		if prior := op.After[field]; prior != "" {
			var receipt Result
			var sameEntity bool
			err := tx.QueryRow(ctx, `SELECT result, kind=$3 AND entity_id=$4
				FROM operations WHERE op_id=$1 AND device_id=$2`,
				prior, change.DeviceID, op.Kind, op.EntityID).Scan(&receipt, &sameEntity)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			if sameEntity && slices.Contains(receipt.Applied, field) {
				revision = max(revision, receipt.Seq)
			}
		}
		if record.Revisions[field] > revision {
			conflicting[field] = value
			continue
		}
		record.Fields[field] = value
		record.Revisions[field] = change.Seq
		result.Applied = append(result.Applied, field)
	}
	if len(result.Applied) > 0 {
		slices.Sort(result.Applied)
		if err := writeRecord(ctx, tx, *record); err != nil {
			return err
		}
		change.Records = []Record{*record}
	}
	if len(conflicting) > 0 {
		op.Fields = conflicting
		addConflict(change, result, op, "CONFLICT", record)
	}
	return nil
}

func markRecords(ctx context.Context, tx pgx.Tx, op Operation, change *Change, result *Result) error {
	record, err := getRecord(ctx, tx, op.Kind, op.EntityID)
	if err != nil {
		return err
	}
	if record == nil {
		addConflict(change, result, op, "MISSING_RECORD", nil)
		return nil
	}
	if op.Type == "delete" && record.DeletionID != nil {
		addConflict(change, result, op, "ENTITY_DELETED", record)
		return nil
	}
	if op.Type == "restore" && (record.DeletionID == nil || *record.DeletionID != op.DeletionID) {
		addConflict(change, result, op, "DELETION_CHANGED", record)
		return nil
	}

	records := []Record{*record}
	if op.Kind == "group" {
		var rows pgx.Rows
		if op.Type == "delete" {
			rows, err = tx.Query(ctx, "SELECT "+recordColumns+" FROM records WHERE kind='tab' AND fields->>'groupId'=$1 AND deletion_id IS NULL ORDER BY id", op.EntityID)
		} else {
			rows, err = tx.Query(ctx, "SELECT "+recordColumns+" FROM records WHERE kind='tab' AND fields->>'groupId'=$1 AND deletion_id=$2 ORDER BY id", op.EntityID, op.DeletionID)
		}
		if err != nil {
			return err
		}
		members, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Record])
		if err != nil {
			return err
		}
		if op.Type == "delete" {
			confirmed := slices.Clone(op.Members)
			slices.Sort(confirmed)
			actual := make([]string, 0, len(members))
			for _, member := range members {
				actual = append(actual, member.ID)
			}
			if !slices.Equal(confirmed, actual) {
				addConflict(change, result, op, "REQUIRES_CONFIRMATION", record)
				return nil
			}
		}
		records = append(records, members...)
	}
	// A member of a group deletion may only be restored by restoring that group.
	if op.Type == "restore" && op.Kind == "tab" {
		if parent, ok := record.Fields["groupId"].(string); ok {
			group, err := getRecord(ctx, tx, "group", parent)
			if err != nil {
				return err
			}
			if group == nil || group.DeletionID != nil {
				addConflict(change, result, op, "PARENT_UNAVAILABLE", record)
				return nil
			}
		}
	}
	if op.Type == "delete" {
		if _, err := insertHistory(ctx, tx, change.Seq-1, "before_delete", titleForHistory(record), records); err != nil {
			return err
		}
	}
	now := time.Now()
	deletedAt, expiresAt := now.UnixMilli(), now.AddDate(0, 0, op.RetentionDays).UnixMilli()
	for i := range records {
		item := &records[i]
		if op.Type == "delete" {
			item.DeletionID, item.DeletedAt, item.ExpiresAt = &op.ID, &deletedAt, &expiresAt
		} else {
			item.DeletionID, item.DeletedAt, item.ExpiresAt = nil, nil, nil
		}
		// Edits based on a version before deletion cannot silently overwrite a restored record.
		for field := range item.Revisions {
			item.Revisions[field] = change.Seq
		}
		if err := writeRecord(ctx, tx, *item); err != nil {
			return err
		}
	}
	change.Records = records
	return nil
}

func titleForHistory(record *Record) string {
	title, _ := record.Fields["title"].(string)
	return title
}
