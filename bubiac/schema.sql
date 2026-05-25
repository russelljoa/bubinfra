-- ===================================================================
-- schema.sql  --  BU Blockchain Club database schema
-- -------------------------------------------------------------------
-- The relational backbone described in Section 5 of the architecture
-- plan. Run this ONCE against the RDS PostgreSQL instance after the
-- stateful stack is deployed (see README, "Initialize the database").
--
-- Design notes (plan Sec 5):
--   * Case studies and market reports are NOT separate tables -- they
--     are ordinary `posts` rows carrying a tag.
--   * "verified" is a STATUS (a boolean on users), not a role.
-- ===================================================================

-- ---- users -------------------------------------------------------
-- One row per account; links to the Cognito identity via cognito_sub.
CREATE TABLE IF NOT EXISTS users (
  id          BIGSERIAL PRIMARY KEY,
  cognito_sub TEXT UNIQUE NOT NULL,
  email       TEXT UNIQUE NOT NULL,
  name        TEXT,
  verified    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---- user_roles --------------------------------------------------
-- A user may hold more than one role. Allowed values are the five
-- roles from plan Sec 6.1.
CREATE TABLE IF NOT EXISTS user_roles (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role    TEXT   NOT NULL CHECK (role IN ('admin','builder','outreach','publisher','member')),
  PRIMARY KEY (user_id, role)
);

-- ---- posts -------------------------------------------------------
-- Blog posts, including case studies and market reports.
CREATE TABLE IF NOT EXISTS posts (
  id           BIGSERIAL PRIMARY KEY,
  title        TEXT NOT NULL,
  slug         TEXT UNIQUE NOT NULL,
  body         TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published')),
  author_id    BIGINT REFERENCES users(id) ON DELETE SET NULL,
  published_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---- tags --------------------------------------------------------
CREATE TABLE IF NOT EXISTS tags (
  id   BIGSERIAL PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  slug TEXT UNIQUE NOT NULL
);

-- ---- post_tags ---------------------------------------------------
-- Join table. Section pages query posts through this table by tag.
CREATE TABLE IF NOT EXISTS post_tags (
  post_id BIGINT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  tag_id  BIGINT NOT NULL REFERENCES tags(id)  ON DELETE CASCADE,
  PRIMARY KEY (post_id, tag_id)
);

-- ---- repos -------------------------------------------------------
-- Highlighted GitHub repositories for the Builders section.
CREATE TABLE IF NOT EXISTS repos (
  id           BIGSERIAL PRIMARY KEY,
  github_url   TEXT NOT NULL,
  name         TEXT NOT NULL,
  blurb        TEXT,
  image_s3_key TEXT,
  stars        INTEGER DEFAULT 0,
  featured     BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order   INTEGER NOT NULL DEFAULT 0
);

-- ---- treasury_snapshots -----------------------------------------
-- Manually entered treasury values over time (Investments graph).
CREATE TABLE IF NOT EXISTS treasury_snapshots (
  id         BIGSERIAL PRIMARY KEY,
  date       DATE NOT NULL,
  value_usd  NUMERIC(14,2) NOT NULL,
  note       TEXT,
  created_by BIGINT REFERENCES users(id) ON DELETE SET NULL
);

-- ---- social_posts ------------------------------------------------
-- Curated Instagram / X highlights for the Outreach section.
CREATE TABLE IF NOT EXISTS social_posts (
  id           BIGSERIAL PRIMARY KEY,
  platform     TEXT NOT NULL CHECK (platform IN ('instagram','x')),
  url          TEXT NOT NULL,
  caption      TEXT,
  image_s3_key TEXT,
  event_date   DATE,
  sort_order   INTEGER NOT NULL DEFAULT 0
);

-- ---- alumni ------------------------------------------------------
-- Alumni directory entries; created via the enrollment form.
CREATE TABLE IF NOT EXISTS alumni (
  id           BIGSERIAL PRIMARY KEY,
  user_id      BIGINT UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  grad_year    INTEGER,
  current_role TEXT,
  company      TEXT,
  linkedin     TEXT,
  bio          TEXT
);

-- ---- subscribers -------------------------------------------------
-- Mailing list subscribers, double opt-in.
CREATE TABLE IF NOT EXISTS subscribers (
  id            BIGSERIAL PRIMARY KEY,
  email         TEXT UNIQUE NOT NULL,
  confirmed     BOOLEAN NOT NULL DEFAULT FALSE,
  confirm_token TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---- sponsor_inquiries -------------------------------------------
-- Submissions from the sponsor inquiry form.
CREATE TABLE IF NOT EXISTS sponsor_inquiries (
  id            BIGSERIAL PRIMARY KEY,
  org_name      TEXT NOT NULL,
  contact_email TEXT NOT NULL,
  message       TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---- helpful indexes --------------------------------------------
CREATE INDEX IF NOT EXISTS idx_posts_status      ON posts(status);
CREATE INDEX IF NOT EXISTS idx_posts_published   ON posts(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_post_tags_tag     ON post_tags(tag_id);
CREATE INDEX IF NOT EXISTS idx_treasury_date     ON treasury_snapshots(date);
CREATE INDEX IF NOT EXISTS idx_repos_sort        ON repos(sort_order);
CREATE INDEX IF NOT EXISTS idx_social_sort       ON social_posts(sort_order);
