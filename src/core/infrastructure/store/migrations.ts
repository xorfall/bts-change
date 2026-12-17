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

/** 1: findings, activity, development, document changes, discovery records. */
const MIGRATION_1 = `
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
`;

/**
 * 2: imported review spreadsheets and commits linked by hand.
 * review_import: one row per import; the newest import of a document type is the current one.
 * review_item: the items of an import (number unique per import).
 * manual_link: a commit the user linked to a finding (kept apart from the tracker's links,
 * which every sync replaces).
 */
export const MIGRATION_2 = `
  CREATE TABLE review_import (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    file_name TEXT NOT NULL,
    file_digest TEXT NOT NULL,
    sheet TEXT NOT NULL,
    doc_type TEXT NOT NULL,
    header_row INTEGER NOT NULL,
    mapping TEXT NOT NULL,
    item_count INTEGER NOT NULL,
    changes TEXT NOT NULL DEFAULT '[]',
    problems TEXT NOT NULL DEFAULT '[]',
    ref TEXT
  );
  CREATE INDEX review_import_type ON review_import(doc_type, id DESC);

  CREATE TABLE review_item (
    import_id INTEGER NOT NULL REFERENCES review_import(id) ON DELETE CASCADE,
    item_no INTEGER NOT NULL,
    project TEXT NOT NULL DEFAULT '',
    document_name TEXT NOT NULL DEFAULT '',
    document_number TEXT NOT NULL DEFAULT '',
    reviewer TEXT NOT NULL DEFAULT '',
    section TEXT NOT NULL DEFAULT '',
    comment TEXT NOT NULL DEFAULT '',
    response TEXT NOT NULL DEFAULT '',
    extra TEXT NOT NULL DEFAULT '{}',
    first_row INTEGER NOT NULL,
    last_row INTEGER NOT NULL,
    PRIMARY KEY (import_id, item_no)
  );

  CREATE TABLE manual_link (
    finding_key TEXT NOT NULL REFERENCES finding(key) ON DELETE CASCADE,
    repo_key TEXT NOT NULL,
    commit_id TEXT NOT NULL,
    linked_at TEXT NOT NULL,
    score INTEGER,
    reasons TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (finding_key, repo_key, commit_id)
  );
`;

/** 3: the text-bearing rows of a review item (several findings under one number), as JSON. */
export const MIGRATION_3 = `ALTER TABLE review_item ADD COLUMN parts TEXT NOT NULL DEFAULT '[]';`;

/**
 * 4: outline facts of a change (caption, context paragraphs) and the document type of each
 * review item (a spreadsheet holds every document type of a project; an empty type on older
 * rows reads as their import's type).
 */
export const MIGRATION_4 = `
  ALTER TABLE change_item ADD COLUMN caption TEXT;
  ALTER TABLE change_item ADD COLUMN context_before TEXT;
  ALTER TABLE change_item ADD COLUMN context_after TEXT;
  ALTER TABLE review_item ADD COLUMN doc_type TEXT NOT NULL DEFAULT '';
  ALTER TABLE review_item ADD COLUMN document_key TEXT NOT NULL DEFAULT '';
`;

/**
 * 5: where a link outside the tracker's development came from: 'manual' (the user pressed
 * Link), 'message' (sync followed a link written in the finding's messages), 'dismissed' (the
 * user unlinked a message link; sync does not bring it back).
 */
export const MIGRATION_5 = `ALTER TABLE manual_link ADD COLUMN source TEXT NOT NULL DEFAULT 'manual';`;

/**
 * 6: only the user links commits outside the tracker's development again. Links an earlier
 * version made by itself from the messages go, and so does its memory of dismissed ones; Find
 * commits offers them. The `source` column stays and is no longer read.
 */
export const MIGRATION_6 = `DELETE FROM manual_link WHERE source <> 'manual';`;

/**
 * 7: the review items the user chose for a change of a finding's document, when nothing else
 * told them apart. `change_key` names the change by its text and place (domain/itemAssignment.ts),
 * `items` are the finding's item numbers ([]: none of them).
 */
export const MIGRATION_7 = `
  CREATE TABLE change_assignment (
    finding_key TEXT NOT NULL REFERENCES finding(key) ON DELETE CASCADE,
    repo_key TEXT NOT NULL,
    path TEXT NOT NULL,
    change_key TEXT NOT NULL,
    items TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (finding_key, repo_key, path, change_key)
  );
`;

/**
 * 8: two documents of one spreadsheet may use the same item number, so an item of an import is
 * known by its first row instead of its number. SQLite cannot change a primary key in place.
 */
export const MIGRATION_8 = `
  CREATE TABLE review_item_new (
    import_id INTEGER NOT NULL REFERENCES review_import(id) ON DELETE CASCADE,
    item_no INTEGER NOT NULL,
    project TEXT NOT NULL DEFAULT '',
    document_name TEXT NOT NULL DEFAULT '',
    document_number TEXT NOT NULL DEFAULT '',
    reviewer TEXT NOT NULL DEFAULT '',
    section TEXT NOT NULL DEFAULT '',
    comment TEXT NOT NULL DEFAULT '',
    response TEXT NOT NULL DEFAULT '',
    extra TEXT NOT NULL DEFAULT '{}',
    first_row INTEGER NOT NULL,
    last_row INTEGER NOT NULL,
    parts TEXT NOT NULL DEFAULT '[]',
    doc_type TEXT NOT NULL DEFAULT '',
    document_key TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (import_id, first_row)
  );
  INSERT INTO review_item_new SELECT import_id, item_no, project, document_name, document_number, reviewer, section, comment, response,
    extra, first_row, last_row, parts, doc_type, document_key FROM review_item;
  DROP TABLE review_item;
  ALTER TABLE review_item_new RENAME TO review_item;
`;

export const MIGRATIONS: readonly string[] = [MIGRATION_1, MIGRATION_2, MIGRATION_3, MIGRATION_4, MIGRATION_5, MIGRATION_6, MIGRATION_7, MIGRATION_8];
