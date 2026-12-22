/**
 * SQLite 데이터 계층.
 * PRD 원안은 PostgreSQL + Prisma이지만, 로컬 1-커맨드 실행을 위해 v1은
 * better-sqlite3를 사용한다. JSONB 컬럼은 TEXT(JSON 직렬화)로 대체하며
 * repo.ts에서 파싱을 캡슐화하므로 추후 Prisma/PostgreSQL 전환 시
 * repo.ts만 교체하면 된다.
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 실행 위치와 무관하게 apps/api/data 로 고정 */
const API_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DATA_DIR = path.join(API_ROOT, 'data');
export const STORAGE_DIR = path.join(DATA_DIR, 'storage');

export function openDb(): Database.Database {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(path.join(STORAGE_DIR, 'screenshots'), { recursive: true });
  fs.mkdirSync(path.join(STORAGE_DIR, 'traces'), { recursive: true });

  const db = new Database(path.join(DATA_DIR, 'qa.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

function migrate(db: Database.Database) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS site_profiles (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    start_urls TEXT NOT NULL DEFAULT '[]',
    locale TEXT NOT NULL DEFAULT 'it-IT',
    scope_rules TEXT NOT NULL DEFAULT '{"include":[],"exclude":[]}',
    param_rules TEXT NOT NULL DEFAULT '{}',
    selector_overrides TEXT NOT NULL DEFAULT '{}',
    data_issue_signatures TEXT NOT NULL DEFAULT '[]',
    legacy_domains TEXT NOT NULL DEFAULT '[]',
    safety_caps TEXT NOT NULL DEFAULT '{}',
    ignore_robots INTEGER NOT NULL DEFAULT 0,
    skip_unchanged INTEGER NOT NULL DEFAULT 0,
    guide_bindings TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS page_templates (
    id TEXT PRIMARY KEY,
    site_profile_id TEXT NOT NULL REFERENCES site_profiles(id) ON DELETE CASCADE,
    path_pattern TEXT NOT NULL,
    semantic_name TEXT NOT NULL,
    identity_params TEXT NOT NULL DEFAULT '[]',
    check_scenarios TEXT NOT NULL DEFAULT '{}',
    sampling_strategy TEXT NOT NULL DEFAULT 'ALL',
    sample_size INTEGER NOT NULL DEFAULT 5,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(site_profile_id, path_pattern)
  );

  CREATE TABLE IF NOT EXISTS page_instances (
    id TEXT PRIMARY KEY,
    template_id TEXT NOT NULL REFERENCES page_templates(id) ON DELETE CASCADE,
    normalized_url TEXT NOT NULL,
    identity_values TEXT NOT NULL DEFAULT '{}',
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    is_active INTEGER NOT NULL DEFAULT 1,
    content_fingerprint TEXT,
    UNIQUE(template_id, normalized_url)
  );

  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    site_profile_id TEXT NOT NULL REFERENCES site_profiles(id) ON DELETE CASCADE,
    scope_level TEXT NOT NULL,
    status TEXT NOT NULL,
    triggered_by TEXT NOT NULL DEFAULT 'MANUAL',
    start_urls TEXT NOT NULL DEFAULT '[]',
    deep_target TEXT,
    approved_template_ids TEXT NOT NULL DEFAULT '[]',
    started_at TEXT,
    finished_at TEXT,
    stats TEXT NOT NULL DEFAULT '{}',
    error TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS qa_jobs (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    page_instance_id TEXT NOT NULL REFERENCES page_instances(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'QUEUED',
    levels_executed TEXT NOT NULL DEFAULT '[]',
    duration_ms INTEGER,
    retry_count INTEGER NOT NULL DEFAULT 0,
    error TEXT
  );

  CREATE TABLE IF NOT EXISTS findings (
    id TEXT PRIMARY KEY,
    qa_job_id TEXT NOT NULL REFERENCES qa_jobs(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    level TEXT NOT NULL,
    check_id TEXT NOT NULL,
    verdict TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '{}',
    screenshot_key TEXT,
    trace_key TEXT,
    diff_tag TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_findings_run ON findings(run_id);

  CREATE TABLE IF NOT EXISTS ai_summaries (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    audience TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    content TEXT,
    model TEXT,
    generated_at TEXT,
    UNIQUE(run_id, audience)
  );

  CREATE TABLE IF NOT EXISTS link_checks (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    source_instance_id TEXT,
    target_url TEXT NOT NULL,
    category TEXT NOT NULL,
    http_status INTEGER,
    redirect_chain TEXT NOT NULL DEFAULT '[]',
    reachable INTEGER NOT NULL DEFAULT 0,
    UNIQUE(run_id, target_url)
  );

  CREATE TABLE IF NOT EXISTS schedules (
    id TEXT PRIMARY KEY,
    site_profile_id TEXT NOT NULL REFERENCES site_profiles(id) ON DELETE CASCADE,
    cron TEXT NOT NULL,
    scope_level TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run_at TEXT
  );
  `);

  // 기존 DB 마이그레이션: site_profiles.start_urls 컬럼이 없으면 추가
  const profileCols = db.prepare(`PRAGMA table_info(site_profiles)`).all() as { name: string }[];
  if (!profileCols.some((c) => c.name === 'start_urls')) {
    db.exec(`ALTER TABLE site_profiles ADD COLUMN start_urls TEXT NOT NULL DEFAULT '[]'`);
  }
  // 기존 DB 마이그레이션: site_profiles.guide_bindings (프로덕트 가이드 AI 검사 바인딩)
  if (!profileCols.some((c) => c.name === 'guide_bindings')) {
    db.exec(`ALTER TABLE site_profiles ADD COLUMN guide_bindings TEXT NOT NULL DEFAULT '[]'`);
  }
  // 기존 DB 마이그레이션: runs.deep_target (정밀 재검사 대상)
  const runCols = db.prepare(`PRAGMA table_info(runs)`).all() as { name: string }[];
  if (!runCols.some((c) => c.name === 'deep_target')) {
    db.exec(`ALTER TABLE runs ADD COLUMN deep_target TEXT`);
  }
  // 기존 DB 마이그레이션: 대표 페이지 선정 (페이지별 화면 요소 목록, 유형별 PG 검사 대상 설정)
  const instanceCols = db.prepare(`PRAGMA table_info(page_instances)`).all() as { name: string }[];
  if (!instanceCols.some((c) => c.name === 'structure_features')) {
    db.exec(`ALTER TABLE page_instances ADD COLUMN structure_features TEXT`);
  }
  const templateCols = db.prepare(`PRAGMA table_info(page_templates)`).all() as { name: string }[];
  if (!templateCols.some((c) => c.name === 'guide_sampling')) {
    db.exec(`ALTER TABLE page_templates ADD COLUMN guide_sampling TEXT NOT NULL DEFAULT 'REPRESENTATIVE'`);
  }
}
