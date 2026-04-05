-- schema.sql
-- PostgreSQL schema for the lead scoring system

CREATE TABLE IF NOT EXISTS public.lead_applications (
  id              SERIAL PRIMARY KEY,
  submission_id   TEXT UNIQUE,
  email           TEXT NOT NULL,
  first_name      TEXT,
  last_name       TEXT,
  phone           TEXT,
  state           TEXT,
  region          TEXT,

  -- Qualification fields
  experience_level        TEXT,
  background_info         TEXT,
  technical_skills        TEXT,
  available_for_video     BOOLEAN,
  available_for_interview BOOLEAN,
  willing_to_participate  BOOLEAN,
  comfortable_with_ai     BOOLEAN,
  weekly_availability     TEXT,
  schedule_preference     TEXT,
  why_good_fit            TEXT,
  relevant_skills         TEXT,

  -- Raw form data (stored as JSONB for debugging/auditing)
  raw_payload     JSONB,

  -- Processing status
  status          TEXT DEFAULT 'submitted',
  -- Possible values: submitted, invalid, processing_ai, ai_reviewed, ai_failed

  -- AI scoring outputs
  ai_score        INTEGER,
  ai_summary      TEXT,
  ai_strengths    TEXT,
  ai_concerns     TEXT,
  ai_error        TEXT,
  ai_attempts     INTEGER DEFAULT 0,
  ai_reviewed_at  TIMESTAMPTZ,

  -- Timestamps
  created_at      TIMESTAMPTZ DEFAULT now(),
  updated_at      TIMESTAMPTZ DEFAULT now()
);

-- Index for the worker polling query
CREATE INDEX IF NOT EXISTS idx_lead_apps_status_score
  ON public.lead_applications (status, ai_score, created_at);
