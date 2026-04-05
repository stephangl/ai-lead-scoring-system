# AI-Powered Lead Scoring System

An automated lead qualification pipeline that receives form submissions via webhook, stores them in PostgreSQL, and scores each applicant using OpenAI with a strict evidence-based rubric and deterministic penalty overrides.

Built to solve a real problem: an organization receiving hundreds of applications that needed to be evaluated consistently, quickly, and at scale without relying on manual review.

## How It Works

```
┌─────────────┐     ┌──────────────┐     ┌──────────────┐     ┌──────────────┐
│  Jotform     │────▶│  Express.js  │────▶│  PostgreSQL  │────▶│  AI Scoring  │
│  Submission  │     │  Webhook     │     │  Database    │     │  Worker      │
└─────────────┘     └──────────────┘     └──────────────┘     └──────────────┘
                     • Validates data     • Upsert with        • Polls for new
                     • Parses 20+ fields    conflict handling    submissions
                     • Auth via secret    • Stores raw JSON    • OpenAI evaluation
                     • Handles Jotform    • Status tracking    • Deterministic
                       rawRequest format                         penalties applied
                                                               • Score written back
```

## Architecture Decisions

**Why not just use the AI score directly?**

AI models can be generous with vague answers. A response like "I'm passionate about helping people" might get a 65 from GPT-4, but it contains zero evidence of actual qualification. The system addresses this with deterministic penalties:

- Answers under 8 words on key fields trigger automatic score deductions (-10 to -15 points)
- Pure yes/no responses on "explain" questions are flagged as non-answers
- If both core experience fields lack evidence, the score is hard-capped at 35 regardless of what the AI returns

This hybrid approach (AI evaluation + rule-based overrides) produces more reliable rankings than either method alone.

**Why polling instead of event-driven?**

The worker uses `FOR UPDATE SKIP LOCKED` polling, which means:
- Multiple workers can run concurrently without processing the same row
- Failed jobs are automatically retried (configurable max attempts)
- No external message queue dependency needed
- Simple to deploy and monitor

**Why store raw payloads?**

Every submission's complete JSON is stored in a JSONB column. This serves as an audit trail and makes it possible to re-process submissions if the scoring rubric changes, without losing any data.

## Tech Stack

| Component | Technology |
|-----------|-----------|
| Server | Node.js, Express.js |
| Database | PostgreSQL |
| AI Scoring | OpenAI API (gpt-4o-mini) |
| Form Intake | Jotform Webhooks |
| Data Parsing | Custom field mappers with dynamic name matching |
| Concurrency | `FOR UPDATE SKIP LOCKED` row-level locking |

## Project Structure

```
ai-lead-scoring-system/
├── server.js          # Webhook server: receives and stores submissions
├── worker.js          # Background worker: AI scoring with penalties
├── package.json
├── .env.example       # Environment variable template
├── .gitignore
├── database/
│   └── schema.sql     # PostgreSQL table and index definitions
├── screenshots/       # Portfolio screenshots
└── README.md
```

## Setup

### 1. Database
```bash
psql -d your_database -f database/schema.sql
```

### 2. Environment
```bash
cp .env.example .env
# Fill in your DATABASE_URL, WEBHOOK_SECRET, and OPENAI_API_KEY
```

### 3. Install & Run
```bash
npm install

# Terminal 1: Start the webhook server
npm start

# Terminal 2: Start the scoring worker
npm run worker
```

### 4. Configure Webhook
Point your form provider's webhook to:
```
POST https://your-domain.com/webhooks/intake?secret=your-secret-here
```

## Scoring Rubric

| Score Range | Meaning |
|------------|---------|
| 0-30 | Little evidence, mostly vague or non-answers |
| 31-55 | Some evidence but thin, limited specifics |
| 56-75 | Solid evidence with specifics, credible fit |
| 76-90 | Strong evidence, multiple concrete examples |
| 91-100 | Exceptional, rare; clear leadership + commitment |

### Deterministic Penalties

| Condition | Penalty |
|-----------|---------|
| Experience field < 8 words or non-answer | -15 points |
| Background field < 8 words or non-answer | -15 points |
| "Why good fit" field < 8 words | -10 points |
| Relevant skills field < 8 words | -10 points |
| Both core fields lack evidence | Score capped at 35 |

## Status Flow

```
submitted → processing_ai → ai_reviewed
    │                            
    ├→ invalid (missing required fields)
    │
    └→ ai_failed (retried up to MAX_ATTEMPTS)
```

## Author

**Stephan Looten**
Marketing Technology Specialist with 9+ years of experience blending marketing strategy with technical execution.

- [LinkedIn](https://linkedin.com/in/stephan-gl)
- [Email](mailto:sglooten@gmail.com)
