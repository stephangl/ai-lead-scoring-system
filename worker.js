// worker.js
// Background worker that polls for unscored submissions, evaluates them
// using OpenAI with a strict evidence-based rubric, applies deterministic
// penalties for low-quality answers, and writes scores back to Postgres.
//
// Key design decisions:
// - AI scores are NOT trusted blindly. Deterministic penalties override
//   the AI when answers lack evidence (< 8 words, yes/no only, etc.)
// - Concurrent processing with FOR UPDATE SKIP LOCKED prevents duplicate work
// - Automatic retry with configurable max attempts
// - Score capping when core fields have no evidence

import "dotenv/config";
import pg from "pg";
import OpenAI from "openai";

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const CONCURRENCY = Number(process.env.WORKER_CONCURRENCY ?? 3);
const POLL_MS = Number(process.env.WORKER_POLL_MS ?? 2000);
const MAX_ATTEMPTS = Number(process.env.AI_MAX_ATTEMPTS ?? 3);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ── Evidence analysis helpers ────────────────────────────────────

function wordCount(s) {
  if (!s) return 0;
  return String(s).trim().split(/\s+/).filter(Boolean).length;
}

function looksLikeNonAnswer(s) {
  if (!s) return true;
  const t = String(s).trim().toLowerCase();
  return ["yes", "no", "y", "n", "na", "n/a", "none", "nope"].includes(t);
}

// ── Job fetching with row-level locking ──────────────────────────

async function fetchJobs(limit) {
  const { rows } = await pool.query(
    `
    WITH picked AS (
      SELECT id
      FROM public.lead_applications
      WHERE status IN ('submitted','ai_failed')
        AND ai_score IS NULL
        AND COALESCE(ai_attempts, 0) < $1
      ORDER BY created_at ASC
      LIMIT $2
      FOR UPDATE SKIP LOCKED
    )
    UPDATE public.lead_applications a
    SET status = 'processing_ai',
        ai_attempts = COALESCE(ai_attempts, 0) + 1,
        ai_error = NULL
    FROM picked
    WHERE a.id = picked.id
    RETURNING a.*
    `,
    [MAX_ATTEMPTS, limit]
  );
  return rows;
}

// ── AI scoring with deterministic overrides ──────────────────────

async function scoreOne(row) {
  const applicant = {
    name: [row.first_name, row.last_name].filter(Boolean).join(" "),
    email: row.email,
    phone: row.phone,
    state: row.state,
    region: row.region,
    experience_level: row.experience_level,
    background_info: row.background_info,
    technical_skills: row.technical_skills,
    available_for_video: row.available_for_video,
    available_for_interview: row.available_for_interview,
    willing_to_participate: row.willing_to_participate,
    comfortable_with_ai: row.comfortable_with_ai,
    weekly_availability: row.weekly_availability,
    schedule_preference: row.schedule_preference,
    why_good_fit: row.why_good_fit,
    relevant_skills: row.relevant_skills,
  };

  // Pre-compute evidence metrics for deterministic penalty logic
  const evidence = {
    experience_words: wordCount(row.experience_level),
    background_words: wordCount(row.background_info),
    why_good_fit_words: wordCount(row.why_good_fit),
    relevant_skills_words: wordCount(row.relevant_skills),
    experience_is_nonanswer: looksLikeNonAnswer(row.experience_level),
    background_is_nonanswer: looksLikeNonAnswer(row.background_info),
    notes: "Answers < 8 words or pure yes/no are treated as no-evidence.",
  };

  // Send to OpenAI with strict rubric
  const resp = await openai.chat.completions.create({
    model: "gpt-4o-mini",
    temperature: 0.1,
    response_format: { type: "json_object" },
    messages: [
      {
        role: "system",
        content: `
You are an evaluator for a lead qualification program. Be strict and evidence-based.

Rules:
- Do NOT assume details that are not explicitly provided.
- If a question asks "explain" and the answer is only "yes/no" (or < 8 words), treat it as NO EVIDENCE and score that area low.
- Prefer specificity: names of activities, frequency, roles, concrete examples.
- Penalize vague claims ("leadership", "passion", "helping") without proof.

Score rubric (0-100):
- 0-30: little evidence, mostly vague, missing details, or non-answers
- 31-55: some evidence but thin; limited specifics
- 56-75: solid evidence with some specifics; credible fit
- 76-90: strong evidence, multiple concrete examples, clearly qualified
- 91-100: exceptional; leadership track record + strong commitment + clear communication

Return STRICT JSON only with keys:
- overall_score (integer 0-100)
- summary (2-4 sentences, mention evidence quality)
- strengths (array of 3-6 short bullet strings)
- concerns (array of 2-6 short bullet strings)
- evidence_flags (object with booleans/notes about missing details)
        `.trim(),
      },
      {
        role: "user",
        content: `
Applicant data:
${JSON.stringify(applicant, null, 2)}

Evidence metrics:
${JSON.stringify(evidence, null, 2)}

Now evaluate strictly using the rubric.
        `.trim(),
      },
    ],
  });

  const out = JSON.parse(resp.choices[0].message.content);

  // Extract AI outputs
  const summary = typeof out.summary === "string" ? out.summary : null;
  const strengths = Array.isArray(out.strengths)
    ? out.strengths.map(String).join("\n")
    : null;
  let concernsArr = Array.isArray(out.concerns) ? out.concerns.map(String) : [];
  const flags =
    out.evidence_flags && typeof out.evidence_flags === "object"
      ? out.evidence_flags
      : {};

  // ── Deterministic penalties ──────────────────────────────────
  // These override the AI score when hard evidence is missing.
  // The AI can be generous with vague answers; these penalties ensure
  // the final score reflects actual evidence quality.

  let score = Number.isFinite(out.overall_score) ? out.overall_score : 0;

  if (evidence.experience_is_nonanswer || evidence.experience_words < 8) {
    score -= 15;
    concernsArr.push("Low detail: experience/background answer lacks explanation.");
  }
  if (evidence.background_is_nonanswer || evidence.background_words < 8) {
    score -= 15;
    concernsArr.push("Low detail: background involvement answer lacks explanation.");
  }
  if (evidence.why_good_fit_words < 8) {
    score -= 10;
    concernsArr.push("Low detail: 'why good fit' answer is too brief.");
  }
  if (evidence.relevant_skills_words < 8) {
    score -= 10;
    concernsArr.push("Low detail: relevant skills answer is too brief.");
  }

  // Hard cap: if BOTH core fields have no evidence, cap at 35
  if (
    (evidence.experience_is_nonanswer || evidence.experience_words < 8) &&
    (evidence.background_is_nonanswer || evidence.background_words < 8)
  ) {
    score = Math.min(score, 35);
    concernsArr.push("Insufficient evidence in core areas; score capped.");
  }

  score = Math.max(0, Math.min(100, score));

  const concerns = [...new Set(concernsArr)].join("\n") || null;
  const flagsLine = `evidence_flags=${JSON.stringify(flags)}`;
  const concernsWithFlags = concerns ? `${concerns}\n${flagsLine}` : flagsLine;

  // Write score back to database
  const upd = await pool.query(
    `
    UPDATE public.lead_applications
    SET ai_score = $2,
        ai_summary = $3,
        ai_strengths = $4,
        ai_concerns = $5,
        status = 'ai_reviewed',
        ai_reviewed_at = now()
    WHERE id = $1
    RETURNING id, ai_score, status
    `,
    [row.id, score, summary, strengths, concernsWithFlags]
  );

  console.log("Scored:", upd.rows[0]);
}

// ── Error handling ───────────────────────────────────────────────

async function markFailed(id, err) {
  await pool.query(
    `
    UPDATE public.lead_applications
    SET status = 'ai_failed',
        ai_error = $2
    WHERE id = $1
    `,
    [id, String(err?.message || err)]
  );
}

// ── Main worker loop ─────────────────────────────────────────────

async function workerLoop() {
  const r = await pool.query("select current_database() as db");
  console.log("Worker started. DB:", r.rows[0].db);

  while (true) {
    try {
      const jobs = await fetchJobs(CONCURRENCY);

      if (jobs.length === 0) {
        await sleep(POLL_MS);
        continue;
      }

      await Promise.allSettled(
        jobs.map(async (job) => {
          try {
            if (job.status === "invalid") return;
            await scoreOne(job);
            console.log("Scored", job.id);
          } catch (err) {
            console.error("Score failed", job.id, err);
            await markFailed(job.id, err);
          }
        })
      );
    } catch (err) {
      console.error("Worker loop error:", err);
      await sleep(POLL_MS);
    }
  }
}

workerLoop().catch((e) => {
  console.error("Fatal worker error:", e);
  process.exit(1);
});
