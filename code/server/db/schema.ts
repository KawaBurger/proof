import { accessSchema } from './invites.js';
import { budgetSchema } from '../budget.js';
// Run in a transaction by migrate(). Identifiers always resolve in the pool's
// search_path, so integration tests can migrate an isolated schema.
export const migrations = [
  {
    version: 1,
    sql: `
    CREATE TABLE projects (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
      token_hash bytea NOT NULL CHECK (octet_length(token_hash) = 32),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      last_seq integer NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
      current_version_id uuid,
      published_version_id uuid
    );

    CREATE TABLE runs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id uuid NOT NULL REFERENCES projects(id),
      status text NOT NULL CHECK (status IN ('running','succeeded','failed','cancelled','interrupted')),
      error text,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      heartbeat_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      finished_at timestamptz,
      CHECK ((status = 'running') = (finished_at IS NULL)),
      UNIQUE (project_id, id)
    );

    -- A single active run across projects, even with multiple API processes.
    CREATE UNIQUE INDEX proof_one_active_run ON runs (status) WHERE status = 'running';
    CREATE INDEX proof_runs_by_project ON runs (project_id, created_at);

    CREATE TABLE events (
      project_id uuid NOT NULL,
      seq integer NOT NULL CHECK (seq > 0),
      run_id uuid NOT NULL,
      type text NOT NULL,
      data jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      PRIMARY KEY (project_id, seq),
      FOREIGN KEY (project_id, run_id) REFERENCES runs(project_id, id)
    );

    CREATE TABLE messages (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id uuid NOT NULL,
      seq integer NOT NULL,
      role text NOT NULL CHECK (role IN ('user','assistant')),
      content text NOT NULL,
      UNIQUE (project_id, seq),
      FOREIGN KEY (project_id, seq) REFERENCES events(project_id, seq)
    );

    CREATE TABLE builds (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id uuid NOT NULL,
      run_id uuid NOT NULL,
      digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      FOREIGN KEY (project_id, run_id) REFERENCES runs(project_id, id),
      UNIQUE (project_id, id)
    );

    -- A build is a trial artifact. Only the later acceptance step may create
    -- a version. All compound keys enforce project ownership in the database.
    CREATE TABLE snapshots (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id uuid NOT NULL REFERENCES projects(id),
      digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (project_id, id),
      UNIQUE (project_id, digest)
    );
    CREATE TABLE versions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      project_id uuid NOT NULL REFERENCES projects(id),
      number integer NOT NULL CHECK (number > 0),
      source_version_id uuid,
      snapshot_id uuid NOT NULL,
      build_id uuid NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (project_id, id),
      UNIQUE (project_id, number),
      FOREIGN KEY (project_id, source_version_id) REFERENCES versions(project_id, id),
      FOREIGN KEY (project_id, snapshot_id) REFERENCES snapshots(project_id, id),
      FOREIGN KEY (project_id, build_id) REFERENCES builds(project_id, id)
    );
    ALTER TABLE projects
      ADD FOREIGN KEY (id, current_version_id) REFERENCES versions(project_id, id),
      ADD FOREIGN KEY (id, published_version_id) REFERENCES versions(project_id, id);
  `,
  },
  {
    version: 2,
    sql: `
    -- Existing coffee builds predate source storage. Null is a valid legacy reference.
    ALTER TABLE builds
      ADD COLUMN snapshot_id uuid,
      ADD FOREIGN KEY (project_id, snapshot_id) REFERENCES snapshots(project_id, id);
    CREATE INDEX proof_builds_by_project ON builds (project_id, created_at, id);

    ALTER TABLE runs
      ADD COLUMN base_build_id uuid,
      ADD FOREIGN KEY (project_id, base_build_id) REFERENCES builds(project_id, id),
      ADD COLUMN model_calls integer NOT NULL DEFAULT 0 CHECK (model_calls >= 0),
      ADD COLUMN input_tokens bigint NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
      ADD COLUMN output_tokens bigint NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
      ADD COLUMN cache_read_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
      ADD COLUMN cache_write_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
      ADD COLUMN cost_usd numeric(20,12) NOT NULL DEFAULT 0 CHECK (cost_usd >= 0);
    CREATE INDEX proof_started_events ON events (project_id, run_id) WHERE type = 'run.started';
  `,
  },
  {
    version: 3,
    sql: `
    -- A paused clarification holds the same global slot as active work, but
    -- does not need a worker heartbeat or consume a model call while waiting.
    DROP INDEX proof_one_active_run;
    ALTER TABLE runs
      DROP CONSTRAINT runs_status_check, DROP CONSTRAINT runs_check,
      ADD COLUMN question jsonb,
      ADD COLUMN clarification text,
      ADD COLUMN frozen_checks jsonb,
      ADD CONSTRAINT runs_status_check CHECK (
        status IN ('running','waiting','succeeded','failed','cancelled','interrupted')
      ),
      ADD CONSTRAINT runs_finished_check CHECK (
        (status IN ('running','waiting')) = (finished_at IS NULL)
      ),
      ADD CONSTRAINT runs_question_check CHECK ((status='waiting') = (question IS NOT NULL)),
      ADD CONSTRAINT runs_checks_check CHECK (
        frozen_checks IS NULL OR
        (jsonb_typeof(frozen_checks)='array' AND jsonb_array_length(frozen_checks) > 0)
      );
    CREATE UNIQUE INDEX proof_one_active_run ON runs ((1)) WHERE status IN ('running','waiting');

    -- Immutable, independently recorded attempts. A repair has a new build,
    -- a recording retry for the same build happens before the report is saved.
    ALTER TABLE builds ADD UNIQUE (project_id, run_id, id, digest);
    CREATE INDEX proof_run_builds ON builds (run_id, created_at, id);
    CREATE TABLE review_attempts (
      sequence bigint GENERATED ALWAYS AS IDENTITY,
      project_id uuid NOT NULL,
      run_id uuid NOT NULL,
      build_id uuid PRIMARY KEY,
      digest text NOT NULL,
      report jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      UNIQUE (project_id, run_id, build_id),
      FOREIGN KEY (project_id, run_id, build_id, digest) REFERENCES builds(project_id, run_id, id, digest),
      CHECK (report->>'buildId'=build_id::text AND report->>'digest'=digest),
      CHECK (report->>'status' IN ('passed','failed','unverified'))
    );
    CREATE INDEX proof_run_attempts ON review_attempts (run_id, sequence);
    -- One accepted version per run. The composite key prevents the wrong
    -- project or a different build's evidence from being linked to it.
    ALTER TABLE versions
      ADD COLUMN acceptance_run_id uuid UNIQUE,
      ADD FOREIGN KEY (project_id, acceptance_run_id, build_id)
        REFERENCES review_attempts(project_id, run_id, build_id);
    `,
  },
  {
    version: 4,
    sql: `
    -- The editable draft may be newer than the accepted head, or point back
    -- to an older artifact after a restore. Publication is independent of both.
    ALTER TABLE projects
      ADD COLUMN working_build_id uuid,
      ADD FOREIGN KEY (id, working_build_id) REFERENCES builds(project_id, id),
      ADD COLUMN publication_key text UNIQUE CHECK (publication_key ~ '^[A-Za-z0-9_-]{32}$'),
      ADD CHECK ((published_version_id IS NULL) = (publication_key IS NULL));
    UPDATE projects p SET working_build_id = (
      SELECT b.id FROM builds b JOIN runs r ON r.id=b.run_id
      WHERE b.project_id=p.id AND r.status='succeeded'
      ORDER BY b.created_at DESC, b.id DESC LIMIT 1
    );

    ALTER TABLE runs
      ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metadata)='object'),
      ADD COLUMN base_version_id uuid,
      ADD COLUMN expected_head_id uuid,
      ADD FOREIGN KEY (project_id, base_version_id) REFERENCES versions(project_id, id),
      ADD FOREIGN KEY (project_id, expected_head_id) REFERENCES versions(project_id, id);
    UPDATE runs r SET base_version_id=v.id
      FROM versions v WHERE r.project_id=v.project_id AND r.base_build_id=v.build_id;
    UPDATE runs r SET expected_head_id=p.current_version_id
      FROM projects p WHERE r.project_id=p.id AND r.status IN ('running','waiting');

    -- A restore reuses the exact original build and its proof. Never create a
    -- synthetic run or attach the same acceptance_run_id to a second version.
    ALTER TABLE versions ADD COLUMN restored boolean NOT NULL DEFAULT false,
      ADD CHECK (NOT restored OR (source_version_id IS NOT NULL AND acceptance_run_id IS NULL));
    CREATE VIEW accepted_versions AS
      SELECT v.*, b.digest FROM versions v
      JOIN builds b ON (b.project_id,b.id,b.snapshot_id)=(v.project_id,v.build_id,v.snapshot_id)
      JOIN runs r ON r.id=b.run_id AND r.status='succeeded'
      JOIN versions original ON original.acceptance_run_id=b.run_id
        AND (original.project_id,original.build_id,original.snapshot_id)=(v.project_id,v.build_id,v.snapshot_id)
      JOIN review_attempts a ON a.build_id=b.id AND a.report->>'status'='passed'
      WHERE v.id=original.id OR (v.restored AND EXISTS (
        SELECT 1 FROM versions src WHERE src.id=v.source_version_id
          AND (src.project_id,src.build_id,src.snapshot_id)=(v.project_id,v.build_id,v.snapshot_id)
      ));
    `,
  },
  { version: 5, sql: accessSchema + '\n' + budgetSchema },
];
