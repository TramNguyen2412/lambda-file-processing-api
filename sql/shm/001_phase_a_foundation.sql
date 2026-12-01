-- Service Health & Incident Management Platform
-- Phase A Foundation Schema (Aurora PostgreSQL)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  user_id       UUID PRIMARY KEY,          -- = Cognito sub
  email         TEXT NOT NULL UNIQUE,      -- normalized lowercase
  display_name  TEXT NOT NULL,
  email_bounced BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS workspaces (
  workspace_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                TEXT NOT NULL,
  slug                TEXT NOT NULL UNIQUE,
  status_page_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  owner_id            UUID NOT NULL REFERENCES users(user_id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id  UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  user_id       UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  role          TEXT NOT NULL DEFAULT 'responder',
  joined_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, user_id),
  CONSTRAINT valid_role CHECK (role IN ('owner','admin','responder','viewer'))
);
CREATE INDEX IF NOT EXISTS idx_workspace_members_user ON workspace_members(user_id);

CREATE TABLE IF NOT EXISTS invitations (
  invitation_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  UUID NOT NULL REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
  inviter_id    UUID NOT NULL REFERENCES users(user_id),
  email         TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'responder',
  token_hash    TEXT NOT NULL UNIQUE,       -- CHỈ lưu sha256(rawToken)
  status        TEXT NOT NULL DEFAULT 'pending',
  accepted_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  expires_at    TIMESTAMPTZ NOT NULL,
  accepted_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT valid_inv_role CHECK (role IN ('admin','responder','viewer')),
  CONSTRAINT valid_inv_status CHECK (status IN ('pending','accepted','expired','cancelled'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_invitations_pending
  ON invitations(workspace_id, LOWER(email))
  WHERE status = 'pending';
