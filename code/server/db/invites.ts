export const accessSchema = `
CREATE TABLE proof_invites (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash)=32),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL,
 revoked_at timestamptz,
 devices integer NOT NULL CHECK (devices BETWEEN 1 AND 50),
 max_tasks integer NOT NULL CHECK (max_tasks BETWEEN 1 AND 300)
);
CREATE TABLE proof_sessions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 token_hash bytea NOT NULL UNIQUE CHECK(octet_length(token_hash)=32),
 invite_id uuid NOT NULL REFERENCES proof_invites(id),
 expires_at timestamptz NOT NULL
);
CREATE INDEX proof_sessions_by_invite ON proof_sessions(invite_id,expires_at);
ALTER TABLE projects ADD COLUMN invite_id uuid REFERENCES proof_invites(id);
ALTER TABLE runs ADD COLUMN invite_id uuid REFERENCES proof_invites(id);
CREATE INDEX projects_by_invite ON projects(invite_id,created_at);
CREATE INDEX runs_by_invite ON runs(invite_id,created_at);
CREATE TABLE proof_demo (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 digest text NOT NULL CHECK(digest ~ '^[0-9a-f]{64}$'),
 video text NOT NULL CHECK(video ~ '^[0-9a-f]{64}$')
);
`;
