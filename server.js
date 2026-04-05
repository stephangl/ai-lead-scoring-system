// server.js
// Webhook server that receives form submissions, validates/parses fields,
// and stores them in PostgreSQL with upsert conflict handling.

import express from "express";
import "dotenv/config";
import pg from "pg";
import multer from "multer";

const { Pool } = pg;
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.urlencoded({ extended: true }));
app.use(express.json());

const upload = multer();
const pool = new Pool({ connectionString: process.env.DATABASE_URL });

app.get("/", (req, res) => res.send("Server running"));

// ── Utility helpers ──────────────────────────────────────────────

function toStr(v) {
  if (v == null) return null;
  if (typeof v === "string") return v.trim();
  return String(v).trim();
}

function toBool(v) {
  const s = toStr(v)?.toLowerCase();
  if (!s) return null;
  if (["yes", "y", "true", "1"].includes(s)) return true;
  if (["no", "n", "false", "0"].includes(s)) return false;
  return null;
}

// ── Form payload parsing ─────────────────────────────────────────
// Supports Jotform's rawRequest wrapper format as well as direct JSON.

function getFormPayload(reqBody) {
  const wrapper = reqBody ?? {};
  if (typeof wrapper?.rawRequest === "string") {
    try {
      const parsed = JSON.parse(wrapper.rawRequest);
      return { wrapper, payload: parsed };
    } catch {}
  }
  return { wrapper, payload: wrapper };
}

// Dynamic field picker: matches by Jotform "unique name" suffix
// so the webhook works regardless of which question number (q#) is assigned.
function pickByUniqueName(payload, uniqueName) {
  const suffix = `_${uniqueName}`.toLowerCase();
  for (const k of Object.keys(payload || {})) {
    if (k.toLowerCase().endsWith(suffix)) {
      return toStr(payload[k]);
    }
  }
  return null;
}

// Conditional field picker: iterates through a set of mutually exclusive
// fields (e.g., one per US state) and returns the first non-empty value.
function pickConditionalField(payload, fieldKeys) {
  for (const k of fieldKeys) {
    const v = toStr(payload?.[k]);
    if (v) return v;
  }
  return null;
}

// ── Webhook endpoint ─────────────────────────────────────────────

app.post("/webhooks/intake", upload.none(), async (req, res) => {
  try {
    // Validate webhook secret
    const secret = req.query?.secret;
    if (!process.env.WEBHOOK_SECRET || secret !== process.env.WEBHOOK_SECRET) {
      return res.status(401).send("Unauthorized");
    }

    const { wrapper, payload } = getFormPayload(req.body);

    // Extract submission ID from multiple possible locations
    const submissionId =
      toStr(wrapper?.submissionID) ||
      toStr(payload?.event_id) ||
      toStr(payload?.path) ||
      null;

    // Parse applicant fields
    const firstName = payload?.q57_name?.first
      ? String(payload.q57_name.first).trim()
      : null;
    const lastName = payload?.q57_name?.last
      ? String(payload.q57_name.last).trim()
      : null;

    const email = toStr(payload?.q58_email);
    const phone = payload?.q59_phoneNumber?.full
      ? String(payload.q59_phoneNumber.full).trim()
      : null;

    const state = toStr(payload?.q7_whatState7);
    const region = pickByUniqueName(payload, "whatCitytown");

    // Qualification fields
    const experienceLevel = toStr(payload?.q61_typeA61);
    const backgroundInfo = toStr(payload?.q62_haveYou);
    const technicalSkills = toStr(payload?.q63_rateYour);

    const availableForVideo = toBool(payload?.q64_areYou);
    const availableForInterview = toBool(payload?.q65_wouldYou);
    const willingToParticipate = toBool(payload?.q66_areYou66);
    const comfortableWithAI = toBool(payload?.q71_areYou71);

    const weeklyAvailability = toStr(payload?.q67_whatIs);
    const schedulePreference = toStr(payload?.q68_weHave);

    const whyGoodFit = toStr(payload?.q69_inA);
    const relevantSkills = toStr(payload?.q70_doYou);

    // Basic validation
    let status = "submitted";
    if (!email || !state) status = "invalid";

    const safeEmail = email ?? "missing@example.com";

    // Upsert into database (INSERT ... ON CONFLICT DO UPDATE)
    await pool.query(
      `
      INSERT INTO public.lead_applications
        (submission_id, email, first_name, last_name, phone,
         state, region, experience_level, background_info, technical_skills,
         available_for_video, available_for_interview,
         willing_to_participate, comfortable_with_ai,
         weekly_availability, schedule_preference,
         why_good_fit, relevant_skills,
         raw_payload, status)
      VALUES
        ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20)
      ON CONFLICT (submission_id) DO UPDATE
        SET email = EXCLUDED.email,
            first_name = EXCLUDED.first_name,
            last_name = EXCLUDED.last_name,
            phone = EXCLUDED.phone,
            state = EXCLUDED.state,
            region = EXCLUDED.region,
            experience_level = EXCLUDED.experience_level,
            background_info = EXCLUDED.background_info,
            technical_skills = EXCLUDED.technical_skills,
            available_for_video = EXCLUDED.available_for_video,
            available_for_interview = EXCLUDED.available_for_interview,
            willing_to_participate = EXCLUDED.willing_to_participate,
            comfortable_with_ai = EXCLUDED.comfortable_with_ai,
            weekly_availability = EXCLUDED.weekly_availability,
            schedule_preference = EXCLUDED.schedule_preference,
            why_good_fit = EXCLUDED.why_good_fit,
            relevant_skills = EXCLUDED.relevant_skills,
            raw_payload = EXCLUDED.raw_payload,
            status = EXCLUDED.status
      `,
      [
        submissionId, safeEmail, firstName, lastName, phone,
        state, region, experienceLevel, backgroundInfo, technicalSkills,
        availableForVideo, availableForInterview,
        willingToParticipate, comfortableWithAI,
        weeklyAvailability, schedulePreference,
        whyGoodFit, relevantSkills,
        JSON.stringify(payload), status,
      ]
    );

    return res.status(200).send("OK");
  } catch (err) {
    console.error("Webhook failed:", err);
    return res.status(500).send("Server error");
  }
});

app.listen(PORT, async () => {
  console.log(`Server listening on http://localhost:${PORT}`);
  try {
    const r = await pool.query("select current_database() as db");
    console.log("DB connected:", r.rows[0].db);
  } catch (e) {
    console.error("DB connection error:", e);
  }
});
