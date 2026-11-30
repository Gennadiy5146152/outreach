# Future Public Context Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox syntax.

**Goal:** Allow truthful reviewed cold drafts to use ordinary future scheduling and then prepare the user's remaining verified parties.
**Architecture:** Reuse ordinary scheduling and shared public-context validation. Bind owner-wide recipient exclusions and evidence into the approval snapshot.
**Tech Stack:** Node.js, PostgreSQL, scoped MCP, existing Telegram worker.
**Spec:** docs/superpowers/specs/2026-11-30-cabinet-future-context.md. User explicitly requested fixing this restriction; implement in the existing isolated worktree without another design gate.

## Global Constraints

- No delivery or queue execution without fresh approval after the actual MCP prepare.
- Preserve configured daily limit 20, window12:02–15:55 Moscow, weekdays, and today's 20 jobs.
- Public-context evidence must remain truthful and separately labelled from request/consent.
- Preserve other people's canonical edits and all ownership, identity, stop and rate controls.

## Review Focus

- Existing twenty occupied slots must push subsequent batches to Dec1 and later weekdays without changing settings.
- Missing/malformed evidence, cross-profile stops/history and duplicate recipients must fail without jobs.
- Changed evidence, stop/history or connection after prepare must invalidate approval atomically.
- Public context cannot gain access through a send-only or campaign-restricted token.
- Legacy stop, consent/request launches, two-message and today batch behavior must remain compatible.

## Task 1: Ordinary future launch

Files: src/cabinet/store.js; tests/cabinet-future-context.test.js; tests/cabinet-today-batch.test.js; package.json.

- [x] Write DB regression tests for future scheduling with occupied capacity, exact evidence previews, immutable approval and exclusions/scopes; run RED against current allowlist.
- [x] Add minimal shared exclusion query, public-context eligibility/validation, evidence preview, leaving scheduler/worker unchanged.
- [x] Update old regression that intentionally prohibited ordinary public context, retaining the two-message prohibition.
- [x] Run GREEN with real disposable local PostgreSQL and complete cabinet suite.

## Task 2: Publish contract and release

Files: src/mcp/cabinet-server.js; docs/private-cabinets.md.

- [x] Explain future weekday scheduling and exact approval/basis requirements in the existing MCP tool; no new arbitrary-body input.
- [x] Run repository checks, cabinet/MCP/worker tests and production image build.
- [ ] Fresh independent whole-diff review; resolve material findings, commit, PR and established deployment.
- [ ] Re-read live cabinet, prepare only 241 reviewed eligible drafts, save/show full exact plan and request approval before execute.
