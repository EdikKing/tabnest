CREATE TABLE IF NOT EXISTS sync_head (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    library_id uuid NOT NULL DEFAULT gen_random_uuid(),
    seq bigint NOT NULL DEFAULT 0
);
INSERT INTO sync_head (singleton) VALUES (true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS devices (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL,
    token_hash bytea UNIQUE NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
);
CREATE TABLE IF NOT EXISTS pairing_codes (
    code_hash bytea PRIMARY KEY,
    expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS records (
    kind text NOT NULL,
    id text NOT NULL,
    fields jsonb NOT NULL,
    revisions jsonb NOT NULL,
    deletion_id uuid,
    deleted_at bigint,
    expires_at bigint,
    PRIMARY KEY (kind, id)
);
CREATE INDEX IF NOT EXISTS active_group_members
    ON records ((fields->>'groupId')) WHERE kind = 'tab' AND deletion_id IS NULL;
CREATE INDEX IF NOT EXISTS deleted_records ON records (deletion_id) WHERE deletion_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS operations (
    op_id uuid PRIMARY KEY,
    device_id uuid NOT NULL REFERENCES devices(id),
    digest bytea NOT NULL,
    kind text NOT NULL,
    entity_id text NOT NULL,
    result jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS changes (
    seq bigint PRIMARY KEY,
    event jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS conflicts (
    id uuid PRIMARY KEY,
    details jsonb NOT NULL,
    resolved boolean NOT NULL DEFAULT false
);

ALTER TABLE sync_head ADD COLUMN IF NOT EXISTS generation uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE sync_head ADD COLUMN IF NOT EXISTS restored_at timestamptz;

CREATE TABLE IF NOT EXISTS history_snapshots (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    seq bigint NOT NULL,
    reason text NOT NULL CHECK (reason IN ('manual','periodic','before_delete','before_restore')),
    label text NOT NULL DEFAULT '',
    records jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS history_recent ON history_snapshots (created_at DESC,id DESC);
