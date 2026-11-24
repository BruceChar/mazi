/**
 * memory/v2/schema.ts —— V2 五表 DDL（PGlite / pgvector）。
 *
 * 唯一设计源：docs/runtime/memory-v2/schema.sql；本文件由它生成，禁止手改。
 * 测试 memory-v2-schema.test.ts 校验两者内容一致。
 */

export const SCHEMA_SQL = String.raw`
-- =============================================================================
-- AHF Runtime 记忆系统 V2 —— PGlite / PostgreSQL + pgvector DDL
--
-- 契约源：docs/runtime/AHF_RUNTIME_MEMORY_V2.md（五表 + 字段语义）
-- 实施设计：docs/runtime/AHF_RUNTIME_MEMORY_V2_IMPLEMENTATION_DESIGN.md
-- 补丁说明见设计文档 §13；本文件只标注 P-xx，不自行解释语义。
--
-- 执行前提：CREATE EXTENSION IF NOT EXISTS vector;
--   依赖：@electric-sql/pglite@0.6.0 + @electric-sql/pglite-pgvector@0.1.0
--   （0.6.0 不再内置 pgvector，@electric-sql/pglite/vector 子路径不存在）。
-- 幂等：所有对象使用 IF NOT EXISTS；已存在的约束先 DROP 再 ADD。
-- 已在本机 PGlite 上实际执行通过（含延迟外键、活跃唯一键、取代顺序、余弦查询）。
-- M0 将本文件内容转为 packages/runtime/src/memory/v2/schema.ts 的 SCHEMA_SQL 常量，
-- 修改必须同时改两处（构建期校验：两文件内容哈希一致）。
--
-- 顺序约束：memories 与 memory_versions 互相引用，故先生成两张表，
-- 再补 DEFERRABLE 外键（契约 §4.2 的循环依赖说明）。
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 4.2 memories（主表：指针 + 缓存 + 动力学）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memories (
  id                      UUID PRIMARY KEY,
  user_id                 TEXT DEFAULT 'local',
  type                    TEXT NOT NULL,
  content                 TEXT NOT NULL,
  conditions              TEXT,
  entity                  TEXT,
  topic                   TEXT,
  modality                TEXT,
  emotion                 TEXT,
  status                  TEXT DEFAULT 'active',
  current_version_id      UUID,
  superseded_by           UUID,
  confidence              REAL NOT NULL,
  importance              REAL DEFAULT 0.5,
  injection_blocked       BOOLEAN DEFAULT FALSE,
  observed_at             TIMESTAMPTZ NOT NULL,
  valid_from              TIMESTAMPTZ,
  valid_to                TIMESTAMPTZ,
  ttl_hint                TEXT,
  expires_at              TIMESTAMPTZ,
  source_session_id       TEXT,
  source_ref              JSONB,
  privacy_class           TEXT DEFAULT 'standard',
  needs_review            BOOLEAN DEFAULT FALSE,
  classification_reason   TEXT,
  embedding               vector(768),
  embedding_model_version TEXT,
  captured_at             TIMESTAMPTZ,
  updated_at              TIMESTAMPTZ,

  -- P-01：§6.0 精确键查重落列（'q:' quote 集合哈希 / 'e:' 会话段键）
  dedup_key               TEXT,
  -- P-04：corrected 重置与重放锚点所需的“来源先验”
  confidence_prior        REAL NOT NULL DEFAULT 0.5,
  -- P-05：在线沉默衰减的每日幂等标记（UTC 日期）
  last_decay_checkpoint   DATE,

  CONSTRAINT chk_type CHECK (type IN
    ('fact_state','fact_durable','fact_constant',
     'episodic','behavior','causal','trait')),
  CONSTRAINT chk_modality CHECK (modality IS NULL OR modality IN
    ('active_choice','explicit_feedback','passive_accept','inferred')),
  CONSTRAINT chk_status CHECK (status IN
    ('active','superseded','expired','archived')),
  CONSTRAINT chk_privacy CHECK (privacy_class IN
    ('standard','sensitive','top')),
  CONSTRAINT chk_ttl CHECK (ttl_hint IN
    ('days','weeks','months','until_event','durable')),
  CONSTRAINT chk_ttl_epibeh CHECK
    (type NOT IN ('episodic','behavior') OR ttl_hint = 'until_event')
);

-- -----------------------------------------------------------------------------
-- 4.3 memory_versions（追加式历史：晋升列 + 全字段快照）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_versions (
  id            UUID PRIMARY KEY,
  memory_id     UUID NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  version       INT NOT NULL,
  content       TEXT NOT NULL,
  conditions    TEXT,
  confidence    REAL,
  snapshot      JSONB NOT NULL,
  change_reason TEXT NOT NULL,
  source_ref    JSONB,
  created_at    TIMESTAMPTZ,
  UNIQUE (memory_id, version),

  CONSTRAINT chk_change_reason CHECK (change_reason IN
    ('distill','user_correction','conflict_feedback','manual',
     'backfill','state_transition'))
);

-- 循环依赖：memories.current_version_id ↔ memory_versions.id
-- 采用契约声明的“流程保证 + 兜底扫描”，本字段无物理非空保证。
ALTER TABLE memories DROP CONSTRAINT IF EXISTS fk_current_version;
ALTER TABLE memories
  ADD CONSTRAINT fk_current_version FOREIGN KEY (current_version_id)
  REFERENCES memory_versions(id) DEFERRABLE INITIALLY DEFERRED;

-- 删除被指向的记忆（取代链后继）时指针置空，取代痕迹留在版本 history。
ALTER TABLE memories DROP CONSTRAINT IF EXISTS fk_superseded_by;
ALTER TABLE memories
  ADD CONSTRAINT fk_superseded_by FOREIGN KEY (superseded_by)
  REFERENCES memories(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_mem_status  ON memories(status);
CREATE INDEX IF NOT EXISTS idx_mem_entity  ON memories(entity) WHERE entity IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mem_topic   ON memories(topic)  WHERE topic  IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mem_active  ON memories(status, type) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_mem_session ON memories(source_session_id)
  WHERE type = 'episodic' AND status = 'active';

-- P-01：活跃记忆的 (type, dedup_key) 唯一。唯一索引是完整性护栏，
-- 不是查重主路径；冲突必须显式抛错转人工，禁止静默覆盖。
CREATE UNIQUE INDEX IF NOT EXISTS uq_mem_active_key ON memories(type, dedup_key)
  WHERE status = 'active' AND dedup_key IS NOT NULL;

-- 删除共享 source 扫描的候选圈定（§7.2 ①b）。
CREATE INDEX IF NOT EXISTS idx_mem_source_ref ON memories USING gin (source_ref jsonb_path_ops);

-- 过期扫描（§7.1）；只索引活跃行，减少空扫。
CREATE INDEX IF NOT EXISTS idx_mem_expires ON memories(expires_at)
  WHERE status = 'active' AND expires_at IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 4.4 memory_usage（动力学历史的数据底座）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_usage (
  id         UUID PRIMARY KEY,
  memory_id  UUID NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  session_id TEXT,
  event      TEXT NOT NULL,
  created_at TIMESTAMPTZ,

  CONSTRAINT chk_event CHECK (event IN
    ('hit','adopted','contradicted','corrected','privacy_demoted'))
);

CREATE INDEX IF NOT EXISTS idx_usage_agg ON memory_usage(memory_id, event, created_at);

-- 同会话同日同记忆的 contradicted 去重（§6.3 冲突衰减幂等）。
CREATE UNIQUE INDEX IF NOT EXISTS uq_usage_contradicted_day
  ON memory_usage (memory_id, session_id, ((created_at AT TIME ZONE 'UTC')::date))
  WHERE event = 'contradicted' AND session_id IS NOT NULL;

-- -----------------------------------------------------------------------------
-- 4.5 ingestion_jobs（补蒸工具链 + episodic 延迟蒸馏）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ingestion_jobs (
  id            UUID PRIMARY KEY,
  session_id    TEXT NOT NULL,
  archive_path  TEXT NOT NULL,
  line_start    INT NOT NULL,
  line_end      INT NOT NULL,
  turn_ids      JSONB,
  distill_kind  TEXT NOT NULL DEFAULT 'immediate'
                CHECK (distill_kind IN ('immediate','episodic_deferred')),
  status        TEXT DEFAULT 'pending'
                CHECK (status IN ('pending','distilled','failed','cancelled')),
  attempt_count INT DEFAULT 0,
  last_error    TEXT,
  distilled_at  TIMESTAMPTZ,
  created_at    TIMESTAMPTZ,

  -- P-03：fallback 保险丝起算点；成功写入/切换后清空。
  first_pending_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_jobs_pending ON ingestion_jobs(status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_jobs_session ON ingestion_jobs(session_id);
CREATE INDEX IF NOT EXISTS idx_jobs_kind_status
  ON ingestion_jobs(distill_kind, status) WHERE status = 'pending';

-- -----------------------------------------------------------------------------
-- 4.6 deletion_log（墓碑，源级；永久保留）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS deletion_log (
  id            UUID PRIMARY KEY,
  scope_type    TEXT NOT NULL CHECK (scope_type IN ('memory','session','entity','all')),
  scope_value   TEXT,
  sources       JSONB NOT NULL,
  lines_removed INT,
  loss_flag     BOOLEAN DEFAULT FALSE,
  requested_at  TIMESTAMPTZ
);

-- 墓碑逐 turn 前置检查（quote_hash / (path,line) 命中）的候选圈定。
CREATE INDEX IF NOT EXISTS idx_deletion_sources ON deletion_log USING gin (sources jsonb_path_ops);

-- -----------------------------------------------------------------------------
-- 迁移记录（schema 版本；应用层 repair 依赖）
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS memory_schema_migrations (
  version    INT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL
);
`;
