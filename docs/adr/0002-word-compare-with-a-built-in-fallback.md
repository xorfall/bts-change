# 2. Word compare with a built-in fallback

Date: 2026-12-16 · Status: accepted

## Context

The result wanted for each document is Word's own "tracked changes" view of the end version
against the start version, and the same changes as structured data.

## Decision

Two engines behind one port (`RedlineEngine`): Word's Compare driven through PowerShell and
COM (highest fidelity, Windows with Word only), and a built-in OOXML engine (any platform)
that writes `w:ins` / `w:del` itself. "Auto" uses Word when available; when Word fails the
built-in engine may take over and the result says so. Structured change items are always read
back from the produced redline by one reader, whichever engine made it, so both paths give the
same data shape.

## Consequences

- Results are comparable across machines; the engine used is stored with each result.
- The built-in engine is paragraph- and word-level; layout-only differences may be reported
  differently from Word.
