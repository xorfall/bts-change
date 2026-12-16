/**
 * Schema migrations of the application database, applied in order at open.
 *
 * Rules: never edit a migration that has shipped; add a new one. `PRAGMA user_version` holds
 * the number of migrations applied. A database newer than this program refuses to open
 * (E-STO-002) instead of being damaged.
 *
 * JSON columns hold arrays/objects that are always read whole (components, files...). Columns
 * that are filtered or joined on are real columns.
 */

export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE finding (
    key TEXT PRIMARY KEY,
    id TEXT NOT NULL,
    summary TEXT NOT NULL,
    doc_type TEXT,
    items TEXT NOT NULL DEFAULT '[]',
    title_note TEXT,
    status TEXT NOT NULL DEFAULT '',
    resolution TEXT,
    priority TEXT,
    issue_type TEXT,
    components TEXT NOT NULL DEFAULT '[]',
    labels TEXT NOT NULL DEFAULT '[]',
    fix_versions TEXT NOT NULL DEFAULT '[]',
    affects_versions TEXT NOT NULL DEFAULT '[]',
    reporter TEXT,
    assignee TEXT,
    created TEXT,
    updated TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    description_raw TEXT,
    description_html TEXT,
    description_tables TEXT NOT NULL DEFAULT '[]',
    other_fields TEXT NOT NULL DEFAULT '{}',
    seen_at TEXT NOT NULL,
    synced_at TEXT,
    sync_ref TEXT,
    branches TEXT NOT NULL DEFAULT '[]',
    dev_problems TEXT NOT NULL DEFAULT '[]',
    dev_synced_at TEXT,
    last_error TEXT
  );
  CREATE INDEX finding_doc_type ON finding(doc_type);
  CREATE INDEX finding_status ON finding(status);

  CREATE TABLE activity (
    finding_key TEXT NOT NULL REFERENCES finding(key) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    source_id TEXT NOT NULL,
    author TEXT,
    created TEXT NOT NULL,
    body TEXT,
    changes TEXT NOT NULL DEFAULT '[]',
    time_spent_s INTEGER,
    PRIMARY KEY (finding_key, kind, source_id)
  );

  CREATE TABLE repo (
    key TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    slug TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE commit_ (
    repo_key TEXT NOT NULL REFERENCES repo(key),
    id TEXT NOT NULL,
    display_id TEXT NOT NULL,
    message TEXT NOT NULL DEFAULT '',
    author TEXT,
    timestamp TEXT NOT NULL,
    files TEXT NOT NULL DEFAULT '[]',
    files_complete INTEGER NOT NULL DEFAULT 0,
    parents TEXT NOT NULL DEFAULT '[]',
    parents_known INTEGER NOT NULL DEFAULT 0,
    merge INTEGER NOT NULL DEFAULT 0,
    url TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (repo_key, id)
  );

  CREATE TABLE finding_commit (
    finding_key TEXT NOT NULL REFERENCES finding(key) ON DELETE CASCADE,
    repo_key TEXT NOT NULL,
    commit_id TEXT NOT NULL,
    PRIMARY KEY (finding_key, repo_key, commit_id)
  );

  CREATE TABLE pull_request (
    repo_key TEXT NOT NULL REFERENCES repo(key),
    number INTEGER NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '',
    source_branch TEXT NOT NULL DEFAULT '',
    destination_branch TEXT NOT NULL DEFAULT '',
    author TEXT,
    reviewers TEXT NOT NULL DEFAULT '[]',
    updated TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (repo_key, number)
  );

  CREATE TABLE finding_pull_request (
    finding_key TEXT NOT NULL REFERENCES finding(key) ON DELETE CASCADE,
    repo_key TEXT NOT NULL,
    number INTEGER NOT NULL,
    PRIMARY KEY (finding_key, repo_key, number)
  );

  CREATE TABLE document_change (
    id INTEGER PRIMARY KEY,
    finding_key TEXT NOT NULL REFERENCES finding(key) ON DELETE CASCADE,
    repo_key TEXT NOT NULL,
    repo_name TEXT NOT NULL DEFAULT '',
    path TEXT NOT NULL,
    base_path TEXT,
    base_commit TEXT,
    head_commit TEXT,
    strategy TEXT NOT NULL,
    linked_commits TEXT NOT NULL DEFAULT '[]',
    foreign_commits TEXT NOT NULL DEFAULT '[]',
    engine TEXT,
    engine_note TEXT,
    status TEXT NOT NULL,
    error TEXT,
    stats TEXT,
    redline TEXT,
    base TEXT,
    head TEXT,
    created_at TEXT NOT NULL,
    ref TEXT
  );
  CREATE INDEX document_change_current ON document_change(finding_key, repo_key, path, id DESC);

  CREATE TABLE change_item (
    document_change_id INTEGER NOT NULL REFERENCES document_change(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    location TEXT NOT NULL DEFAULT '',
    container TEXT NOT NULL,
    cell TEXT,
    before TEXT NOT NULL DEFAULT '',
    after TEXT NOT NULL DEFAULT '',
    segments TEXT NOT NULL DEFAULT '[]',
    authors TEXT NOT NULL DEFAULT '[]',
    note TEXT,
    PRIMARY KEY (document_change_id, seq)
  );

  CREATE TABLE discovery (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    jql TEXT NOT NULL,
    scanned INTEGER NOT NULL,
    matched INTEGER NOT NULL,
    rejected TEXT NOT NULL DEFAULT '[]',
    ref TEXT
  );
  `,
];
