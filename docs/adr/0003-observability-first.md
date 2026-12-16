# 3. Observability first

Date: 2026-12-16 · Status: accepted

## Context

Logs cannot leave the machine. Problems are reported by photographing the screen.

## Decision

- Every operation runs in a trace with an 8-character reference without look-alike characters;
  every log line carries it.
- Every user-visible failure has a stable catalogued code.
- Logs go to daily JSONL files and to a separate SQLite database, which the Diagnostics screen
  queries with a one-line query language designed to be dictated and typed.
- Errors on screen always show code and reference, uncut, in full-contrast monospace.
- Secrets are redacted at the log boundary.

## Consequences

A photo of an error plus a photo of `ref:<ref> order:asc` is usually enough to find a cause.
Adding a feature includes adding its spans, events and codes.
