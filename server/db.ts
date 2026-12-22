import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChatResponse } from '../src/agent/llm';
import type { Approval, Job, ProjectRepo, VersionInfo } from '../src/agent/repo';
import type { DailyUsage } from '../src/agent/scheduler';
import type { ChatTurn, Project, VersionRecord } from '../src/agent/schemas';
import type { PlanApproval, PlanInfo, PlanMeta, PlanRecord, PlanTurn } from '../src/agent/plan/types';
import type { CallRecord } from './groq';

/**
 * SQLite persistence (Node's built-in node:sqlite; no native add-ons). One file under .data/ (git-ignored).
 * Project isolation: every query is scoped by project_id.
 */
export class SqliteRepo implements ProjectRepo {
  readonly db: DatabaseSync;

  close() {
    this.db.close();
  }

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(dir, 'traceforge.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        status TEXT NOT NULL, current_version INTEGER NOT NULL, approved_version INTEGER, prd_json TEXT NOT NULL, meta_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS versions (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, version INTEGER NOT NULL,
        parent_version INTEGER, created_at TEXT NOT NULL, kind TEXT NOT NULL, request TEXT NOT NULL, summary TEXT NOT NULL,
        changes_json TEXT, state_json TEXT NOT NULL, mode TEXT NOT NULL, PRIMARY KEY (project_id, version));
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_project ON messages(project_id, seq);
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS jobs_project ON jobs(project_id, created_at);
      CREATE TABLE IF NOT EXISTS approvals (project_id TEXT NOT NULL, version INTEGER NOT NULL, approved_at TEXT NOT NULL,
        fingerprint TEXT NOT NULL, PRIMARY KEY (project_id, version));
      CREATE TABLE IF NOT EXISTS llm_calls (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, project_id TEXT, role TEXT,
        purpose TEXT, ok INTEGER, status INTEGER, error_code TEXT, latency_ms INTEGER, prompt_tokens INTEGER, completion_tokens INTEGER,
        total_tokens INTEGER, cached INTEGER);
      CREATE TABLE IF NOT EXISTS llm_cache (key TEXT PRIMARY KEY, created_at TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS plans (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, version INTEGER NOT NULL,
        plan_id TEXT NOT NULL, created_at TEXT NOT NULL, kind TEXT NOT NULL, request TEXT NOT NULL, summary TEXT NOT NULL,
        source_design_version INTEGER NOT NULL, changes_json TEXT, doc_json TEXT NOT NULL, PRIMARY KEY (project_id, version));
      CREATE TABLE IF NOT EXISTS plan_approvals (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, version INTEGER NOT NULL,
        approved_at TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY (project_id, version));
      CREATE TABLE IF NOT EXISTS plan_messages (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS plan_messages_project ON plan_messages(project_id, seq);
      CREATE TABLE IF NOT EXISTS plan_meta (project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, json TEXT NOT NULL);
    `);
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  private rowToProject(r: any, withPrd = true): Project {
    return {
      id: r.id,
      title: r.title,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      status: r.status,
      currentVersion: r.current_version,
      approvedVersion: r.approved_version ?? null,
      prd: withPrd ? JSON.parse(r.prd_json) : (undefined as never),
      meta: JSON.parse(r.meta_json),
    };
  }

  createProject(p: Project) {
    this.db.prepare('INSERT INTO projects (id, title, created_at, updated_at, status, current_version, approved_version, prd_json, meta_json) VALUES (?,?,?,?,?,?,?,?,?)').run(p.id, p.title, p.createdAt, p.updatedAt, p.status, p.currentVersion, p.approvedVersion, JSON.stringify(p.prd), JSON.stringify(p.meta));
  }
  getProject(id: string) {
    const r = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    return r ? this.rowToProject(r) : null;
  }
  listProjects() {
    return (this.db.prepare('SELECT id, title, created_at, updated_at, status, current_version, approved_version, meta_json FROM projects ORDER BY updated_at DESC').all() as any[]).map((r) => {
      const { prd: _p, ...rest } = this.rowToProject({ ...r, prd_json: 'null' }, false);
      return rest;
    });
  }
  updateProject(id: string, patch: Partial<Omit<Project, 'id'>>) {
    const cur = this.getProject(id);
    if (!cur) return;
    const n = { ...cur, ...patch };
    this.db.prepare('UPDATE projects SET title=?, updated_at=?, status=?, current_version=?, approved_version=?, prd_json=?, meta_json=? WHERE id=?').run(n.title, n.updatedAt, n.status, n.currentVersion, n.approvedVersion, JSON.stringify(n.prd), JSON.stringify(n.meta), id);
  }
  getVersion(projectId: string, version: number): VersionRecord | null {
    const r = this.db.prepare('SELECT * FROM versions WHERE project_id = ? AND version = ?').get(projectId, version) as any;
    if (!r) return null;
    return { projectId, version: r.version, parentVersion: r.parent_version ?? null, createdAt: r.created_at, kind: r.kind, request: r.request, summary: r.summary, changes: r.changes_json ? JSON.parse(r.changes_json) : null, state: JSON.parse(r.state_json), mode: r.mode };
  }
  listVersions(projectId: string): VersionInfo[] {
    return (this.db.prepare('SELECT version, parent_version, created_at, kind, request, summary, changes_json FROM versions WHERE project_id = ? ORDER BY version').all(projectId) as any[]).map((r) => ({ version: r.version, parentVersion: r.parent_version ?? null, createdAt: r.created_at, kind: r.kind, request: r.request, summary: r.summary, changes: r.changes_json ? JSON.parse(r.changes_json) : null }));
  }
  commitVersion(rec: VersionRecord, expectedCurrent: number): boolean {
    return this.tx(() => {
      const cur = this.db.prepare('SELECT current_version FROM projects WHERE id = ?').get(rec.projectId) as any;
      if (!cur || cur.current_version !== expectedCurrent) return false;
      const exists = this.db.prepare('SELECT 1 FROM versions WHERE project_id = ? AND version = ?').get(rec.projectId, rec.version);
      if (exists) return false;
      this.db.prepare('INSERT INTO versions (project_id, version, parent_version, created_at, kind, request, summary, changes_json, state_json, mode) VALUES (?,?,?,?,?,?,?,?,?,?)').run(rec.projectId, rec.version, rec.parentVersion, rec.createdAt, rec.kind, rec.request, rec.summary, rec.changes ? JSON.stringify(rec.changes) : null, JSON.stringify(rec.state), rec.mode);
      this.db.prepare("UPDATE projects SET current_version = ?, updated_at = ?, status = CASE WHEN status = 'generating' THEN 'ready' ELSE status END WHERE id = ?").run(rec.version, rec.createdAt, rec.projectId);
      return true;
    });
  }
  addMessage(t: ChatTurn) {
    const seq = (this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM messages WHERE project_id = ?').get(t.projectId) as any).n;
    this.db.prepare('INSERT INTO messages (id, project_id, seq, json) VALUES (?,?,?,?)').run(t.id, t.projectId, seq, JSON.stringify(t));
  }
  listMessages(projectId: string, limit = 500): ChatTurn[] {
    return (this.db.prepare('SELECT json FROM (SELECT json, seq FROM messages WHERE project_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq').all(projectId, limit) as any[]).map((r) => JSON.parse(r.json));
  }
  saveJob(j: Job) {
    this.db.prepare('INSERT INTO jobs (id, project_id, kind, status, created_at, updated_at, json) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at, json=excluded.json').run(j.id, j.projectId, j.kind, j.status, j.createdAt, j.updatedAt, JSON.stringify(j));
  }
  getJob(id: string): Job | null {
    const r = this.db.prepare('SELECT json FROM jobs WHERE id = ?').get(id) as any;
    return r ? JSON.parse(r.json) : null;
  }
  activeJob(projectId: string): Job | null {
    const r = this.db.prepare("SELECT json FROM jobs WHERE project_id = ? AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 1").get(projectId) as any;
    return r ? JSON.parse(r.json) : null;
  }
  latestJob(projectId: string, kind?: Job['kind']): Job | null {
    const r = (kind ? this.db.prepare('SELECT json FROM jobs WHERE project_id = ? AND kind = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(projectId, kind) : this.db.prepare('SELECT json FROM jobs WHERE project_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(projectId)) as any;
    return r ? JSON.parse(r.json) : null;
  }
  /** Marks jobs left running by a previous server process as interrupted. */
  interruptRunningJobs(): Job[] {
    const rows = (this.db.prepare("SELECT json FROM jobs WHERE status IN ('queued','running')").all() as any[]).map((r) => JSON.parse(r.json) as Job);
    for (const j of rows) {
      j.status = 'interrupted';
      j.detail = 'Interrupted because the local server stopped. Completed stages are saved.';
      j.updatedAt = new Date().toISOString();
      this.saveJob(j);
      if (j.kind === 'generate') this.db.prepare("UPDATE projects SET status = 'interrupted' WHERE id = ? AND status = 'generating'").run(j.projectId);
    }
    return rows;
  }
  approve(a: Approval) {
    this.tx(() => {
      this.db.prepare('INSERT OR IGNORE INTO approvals (project_id, version, approved_at, fingerprint) VALUES (?,?,?,?)').run(a.projectId, a.version, a.approvedAt, a.fingerprint);
      this.db.prepare('UPDATE projects SET approved_version = ? WHERE id = ?').run(a.version, a.projectId);
    });
  }
  approvals(projectId: string): Approval[] {
    return (this.db.prepare('SELECT * FROM approvals WHERE project_id = ? ORDER BY version').all(projectId) as any[]).map((r) => ({ projectId, version: r.version, approvedAt: r.approved_at, fingerprint: r.fingerprint }));
  }

  // ───── Engineering plans ─────
  private rowToPlanInfo(r: any): PlanInfo {
    return { projectId: r.project_id, version: r.version, planId: r.plan_id, createdAt: r.created_at, kind: r.kind, request: r.request, summary: r.summary, sourceDesignVersion: r.source_design_version, changes: r.changes_json ? JSON.parse(r.changes_json) : null };
  }
  listPlans(projectId: string): PlanInfo[] {
    return (this.db.prepare('SELECT project_id, version, plan_id, created_at, kind, request, summary, source_design_version, changes_json FROM plans WHERE project_id = ? ORDER BY version').all(projectId) as any[]).map((r) => this.rowToPlanInfo(r));
  }
  getPlan(projectId: string, version?: number): PlanRecord | null {
    const r = (version === undefined ? this.db.prepare('SELECT * FROM plans WHERE project_id = ? ORDER BY version DESC LIMIT 1').get(projectId) : this.db.prepare('SELECT * FROM plans WHERE project_id = ? AND version = ?').get(projectId, version)) as any;
    return r ? { ...this.rowToPlanInfo(r), doc: JSON.parse(r.doc_json) } : null;
  }
  commitPlan(rec: PlanRecord, expectedLatest: number): boolean {
    return this.tx(() => {
      const cur = this.db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM plans WHERE project_id = ?').get(rec.projectId) as any;
      if (cur.v !== expectedLatest) return false;
      this.db.prepare('INSERT INTO plans (project_id, version, plan_id, created_at, kind, request, summary, source_design_version, changes_json, doc_json) VALUES (?,?,?,?,?,?,?,?,?,?)').run(rec.projectId, rec.version, rec.planId, rec.createdAt, rec.kind, rec.request, rec.summary, rec.sourceDesignVersion, rec.changes ? JSON.stringify(rec.changes) : null, JSON.stringify(rec.doc));
      return true;
    });
  }
  addPlanMessage(t: PlanTurn) {
    const seq = (this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM plan_messages WHERE project_id = ?').get(t.projectId) as any).n;
    this.db.prepare('INSERT INTO plan_messages (id, project_id, seq, json) VALUES (?,?,?,?)').run(t.id, t.projectId, seq, JSON.stringify(t));
  }
  listPlanMessages(projectId: string, limit = 500): PlanTurn[] {
    return (this.db.prepare('SELECT json FROM (SELECT json, seq FROM plan_messages WHERE project_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq').all(projectId, limit) as any[]).map((r) => JSON.parse(r.json));
  }
  approvePlan(a: PlanApproval) {
    this.db.prepare('INSERT OR IGNORE INTO plan_approvals (project_id, version, approved_at, fingerprint) VALUES (?,?,?,?)').run(a.projectId, a.version, a.approvedAt, a.fingerprint);
  }
  planApprovals(projectId: string): PlanApproval[] {
    return (this.db.prepare('SELECT * FROM plan_approvals WHERE project_id = ? ORDER BY version').all(projectId) as any[]).map((r) => ({ projectId, version: r.version, approvedAt: r.approved_at, fingerprint: r.fingerprint }));
  }
  getPlanMeta(projectId: string): PlanMeta {
    const r = this.db.prepare('SELECT json FROM plan_meta WHERE project_id = ?').get(projectId) as any;
    return r ? JSON.parse(r.json) : { recommendations: [] };
  }
  setPlanMeta(projectId: string, m: PlanMeta) {
    this.db.prepare('INSERT INTO plan_meta (project_id, json) VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET json = excluded.json').run(projectId, JSON.stringify(m));
  }

  // ───── LLM bookkeeping ─────
  recordCall(c: CallRecord) {
    this.db.prepare('INSERT INTO llm_calls (at, project_id, role, purpose, ok, status, error_code, latency_ms, prompt_tokens, completion_tokens, total_tokens, cached) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(c.at, c.projectId ?? null, c.role, c.purpose, c.ok ? 1 : 0, c.status ?? null, c.errorCode ?? null, c.latencyMs, c.promptTokens, c.completionTokens, c.totalTokens, c.cached ? 1 : 0);
  }
  /** The most recent real (non-cached) provider call, for restoring an honest AI status after a restart. */
  lastCall(): { at: string; ok: boolean; errorCode: string | null } | null {
    const r = this.db.prepare('SELECT at, ok, error_code FROM llm_calls WHERE cached = 0 ORDER BY id DESC LIMIT 1').get() as { at: string; ok: number; error_code: string | null } | undefined;
    return r ? { at: r.at, ok: !!r.ok, errorCode: r.error_code } : null;
  }
  callStats(sinceIso: string) {
    return this.db.prepare('SELECT COUNT(*) AS calls, SUM(ok) AS ok, SUM(cached) AS cached, SUM(total_tokens) AS tokens, AVG(CASE WHEN cached = 0 AND ok = 1 THEN latency_ms END) AS avg_latency FROM llm_calls WHERE at >= ?').get(sinceIso) as any;
  }
  cacheGet(key: string): ChatResponse | null {
    const r = this.db.prepare('SELECT json FROM llm_cache WHERE key = ?').get(key) as any;
    return r ? JSON.parse(r.json) : null;
  }
  cacheSet(key: string, v: ChatResponse) {
    this.db.prepare('INSERT OR REPLACE INTO llm_cache (key, created_at, json) VALUES (?,?,?)').run(key, new Date().toISOString(), JSON.stringify(v));
  }
  loadUsage(): DailyUsage | null {
    const r = this.db.prepare("SELECT value FROM kv WHERE key = 'daily_usage'").get() as any;
    return r ? JSON.parse(r.value) : null;
  }
  saveUsage(u: DailyUsage) {
    this.db.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES ('daily_usage', ?)").run(JSON.stringify(u));
  }
}
