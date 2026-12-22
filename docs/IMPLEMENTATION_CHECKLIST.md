# Phase 2 implementation checklist — AI System Architect (local, GroqCloud)

Durable progress record (no secrets). Scope ends at the approved, downloadable system design. Jira/Forge phases are untouched.
Run: `npm run dev` → http://localhost:5178 (server binds 127.0.0.1 only).

## Done
- [x] Audit findings verified (preview passed `llm: null`; catalog scoring; template document; keyword chat).
- [x] Groq key extracted from the RTF with `textutil` → `scripts/configure-groq-key.mjs` → `.secrets/server.env` (0600, git-ignored). Value never printed. Original RTF preserved.
- [x] Agent core in `src/agent/`: schemas, capacity evaluator, diagrams, 36-section registry, validation, scheduler, prompts, structured-call helper (+ local schema repair), generation pipeline (checkpointed), staged change engine, studio agent (allowlisted tools), harness, repo interface.
- [x] Server in `server/`: config, redacting logger, Groq provider, SQLite repo, PDF (headless Chrome over a pipe + Mermaid, single-render two-pass TOC), HTTP API + Vite middleware.
- [x] Frontend local AI mode: home/upload, generation progress (cancel/resume), AI Studio (document + chat, suggestions, versions, compare, undo/restore, approve, PDF/MD downloads), honest AI status chip.
- [x] Mocked acceptance tests (scripted LLM) — `tests/agent.test.ts` (31 tests); full suite 93/93.
- [x] Change engine is staged so any design fits the 8K tokens/minute free tier: outline → component details → (if needed) interactions/entities/workflows → up to two bounded correction rounds → ADRs (dependency rule includes non-compliant cloud products) → affected sections → diagrams → validation.
- [x] Local repair of provider-rejected JSON: missing fields → null, string↔list fixes, unknown enum → "other"; dropping an item is the last resort.
- [x] AI status survives restarts: a daily-allowance stop keeps the chip at "AI Paused · Daily limit reached" until a real inference call succeeds.
- [x] Quota messages are context-correct: generation → "Resume generation"; change → "partial changes are never saved; send again".
- [x] Secret scan (test 18): no key pattern in build output, logs, SQLite DB/WAL, docs, source, tests, API responses.

## Live results (GroqCloud, openai/gpt-oss-120b) — see final report for detail
- [x] Smoke test.
- [x] Orderly generation (tests 1/3): 36 sections, 18 components, 7 ADRs, 10 diagrams; resumed from checkpoint after an interruption.
- [x] Test 5 "Why AWS? Why not Azure or GCP?": answered, no version created.
- [x] **Test 6 Azure migration — passed live on 2026-12-19 (Orderly v8).** Platform Azure/East US; all 18 components, deployment notes, diagrams and sections free of AWS products; all 7 chosen ADR options Azure (AWS appears only in alternatives/rationale); PRD CON-001 "Deploy on AWS" shown as superseded by PREF-009; validation passed; survives reload and restart. 15 requests / 57,091 tokens.
  - History: 2026-12-18 run 1 → v2 left Amazon RDS + its ADR (patch dropped by schema repair; ADR not in outline) — fixed. Run 2 stopped by GroqCloud daily limit. 2026-12-19 run → v4 left AWS shorthand in deployment notes and CON-001 active — fixed (supersession + deployment check + RDS/ALB/ELB/NLB/EC2 terms). Run → v6 kept platform AWS (outline returned null) — fixed (platform enforced from the cloud constraint). Run → v8 passed. Each fix has a mocked regression test.
  - Cosmetic in v8: two technology strings contain change commentary ("– replace Lambda", "(unchanged core)"); prompt rule added afterwards, not yet re-run live.
- [x] Undo (test 12) in the browser: v3 = content of v1.
- [x] Approval in the browser (v3, fingerprint b7d3289b29e6…), approved PDF exported (31 pages, A4, TOC with page numbers, rendered diagrams).
- [ ] Not run live (budget): Relay generation (tests 2/4), tests 7, 8, 9, 10, 11.

## Known issues
- Orderly v1 capacity assumptions were produced before the "stated figures must be cited" rule; they understate the PRD's 1,200 orders/min.
- Orderly v1 has 18 components (prompt asks for 7–14); ADR-006 names a cache with no cache component.
- PDF export takes ~80 s (Chrome cold start + diagram rendering).
- The in-app browser pane cannot open the Vite HMR WebSocket (server handshake verified with curl: HTTP 101). Dev hot-reload only.
- The app's daily counter starts at UTC midnight; GroqCloud's daily token allowance refills gradually (rolling), so the provider can stop requests before the app's counter reaches 200K.

## Live budget log
- Smoke test: 1 request, 213 tokens.
- Orderly generation: early failed attempts (4 requests) + resumed job 9 requests / 27,056 tokens.
- Test 5: 1 provider tool_use_failed attempt, then 2 requests / 3,758 tokens (success).
- Test 6 run 0 (old single-call planner): 2 requests / 3,812 tokens, stopped as too large.
- Test 6 run 1: 20 requests / 67,935 tokens → v2 (incomplete).
- Test 6 run 2: 11 requests / 24,990 tokens → stopped by GroqCloud TPD (provider reported 196,027 / 200,000 used).
- App counter for 2026-12-18 UTC at stop: 53 requests, 127.6K tokens.
- 2026-12-19 test 6 runs: v4 12 requests / 48,382 tokens; v6 15 / 55,200; v8 15 / 57,091 (passed). Day total ≈ 43 requests / 161K tokens.

## Helpers
- `scripts/ask.sh <projectId> "<message>"` sends a Studio message through the local API and prints the job stages and reply (uses the live model — counts against the free tier).
