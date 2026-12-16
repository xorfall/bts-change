# 4. Document range from linked commits

Date: 2026-12-16 · Status: accepted

## Context

A work item's change to a document may span several commits, possibly with commits of other
work in between, merges, an added or a deleted file.

## Decision

Per document path touched by the item's own (non-merge) commits: start = first parent of the
earliest such commit, end = latest such commit. Added files compare against an empty document,
deleted ones against an empty end. Commits between start and end that changed the path but
are not linked to the item are listed as foreign commits with the result. A range can also be
chosen by hand.

## Consequences

The comparison is exactly "before the work began" vs "after the work ended" for that file,
and anything else inside it is made visible instead of silently attributed to the item.
