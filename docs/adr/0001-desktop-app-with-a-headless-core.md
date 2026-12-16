# 1. Desktop app with a headless core

Date: 2026-12-16 · Status: accepted

## Context

The tool runs on a workstation without internet access. It can install packages from an
internal npm mirror and pull this repository, but sends nothing back. It must talk to an issue
tracker and a code host on the local network and drive Word on Windows.

## Decision

An Electron desktop app in TypeScript. All behaviour lives in a headless core (`src/core`)
that knows nothing about Electron, organised as domain / application / infrastructure with
ports and one composition root. The Electron main process hosts the core and exposes it to
the window through one validated IPC channel. No native Node modules: SQLite is Node's
built-in `node:sqlite`; docx handling is pure JavaScript.

## Consequences

- One language for the whole app; the core is tested without Electron.
- Installation needs only pure-JS packages from the mirror plus the Electron binary (which can
  be mirrored with `ELECTRON_MIRROR`).
- `node:sqlite` requires Node 22+ (Electron 45 ships Node 24).
