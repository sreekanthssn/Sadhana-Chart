require('dotenv').config();

const path = require('path');
const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const { Resend } = require('resend');
const nodemailer = require('nodemailer');

const app = express();
const PORT = process.env.PORT || 3000;
const isProd = process.env.NODE_ENV === 'production';

// ============================================================
//  DATABASE  (Neon Postgres, via the DATABASE_URL in your .env)
// ============================================================
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false } // Neon requires SSL
});

// ============================================================
//  EMAIL  (Resend). If no API key is set yet, codes are printed
//  to the server console instead, so you can still test locally.
// ============================================================
// Prefer Gmail (no domain needed); fall back to Resend; else log to console.
const mailer = (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD)
  ? nodemailer.createTransport({
      service: 'gmail',
      auth: { user: process.env.GMAIL_USER, pass: process.env.GMAIL_APP_PASSWORD }
    })
  : null;
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
const EMAIL_FROM = process.env.EMAIL_FROM || process.env.GMAIL_USER || 'onboarding@resend.dev';

// Generic sender used for all outgoing mail.
async function sendEmail(to, subject, html) {
  if (mailer) {
    await mailer.sendMail({ from: `"Varenium" <${process.env.GMAIL_USER}>`, to, subject, html });
    return;
  }
  if (resend) {
    await resend.emails.send({ from: EMAIL_FROM, to, subject, html });
    return;
  }
  console.log(`\n[EMAIL DISABLED] would send to ${to} | ${subject}\n`);
}

async function sendCodeEmail(to, subject, code) {
  try {
    await sendEmail(to, subject,
      `<p>Your Varenium verification code is <strong>${code}</strong>.</p>
       <p>It expires in 15 minutes. If you didn't request this, you can ignore this email.</p>`);
  } catch (err) {
    console.error('Email send failed:', err.message);
  }
}

// ============================================================
//  MIDDLEWARE
// ============================================================
app.set('trust proxy', 1); // required on Vercel so secure cookies work
app.use(express.json({ limit: '6mb' })); // large limit allows base64 avatar uploads
app.use(express.urlencoded({ extended: true }));

app.use(session({
  store: new PgSession({ pool, tableName: 'session', createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || 'dev-only-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    secure: isProd,       // https-only in production (Vercel), off locally
    sameSite: 'lax',
    maxAge: 1000 * 60 * 60 * 24 * 7 // 1 week
  }
}));

app.use(express.static(path.join(__dirname, 'public')));

// ============================================================
//  HELPERS
// ============================================================

// Shape a raw DB row into the fields the frontend expects. Never
// includes password_hash.
function toClientUser(row) {
  return {
    id: row.id,
    username: row.username,
    email: row.email,
    firstName: row.first_name,
    lastName: row.last_name,
    role: row.role,
    avatar: row.avatar_url,
    themeMode: row.theme_mode,
    colorTheme: row.color_theme,
    wantsReminder: row.wants_reminder !== false // on unless switched off
  };
}

// Make sure users.wants_reminder exists (on by default). Checked once per
// server start, so no manual database step is needed.
let reminderColumnReady = null;
function ensureReminderColumn() {
  if (!reminderColumnReady) {
    reminderColumnReady = (async () => {
      const { rows } = await pool.query(
        `SELECT 1 FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'users' AND column_name = 'wants_reminder'`
      );
      if (!rows.length) {
        await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS wants_reminder BOOLEAN NOT NULL DEFAULT true');
      }
    })().catch(err => { reminderColumnReady = null; throw err; }); // retry next time
  }
  return reminderColumnReady;
}

async function getUserById(id) {
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
  return rows[0] || null;
}

// Block a route unless the visitor is logged in.
function requireAuth(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'Not logged in' });
  next();
}

// Block a route unless the visitor is an admin or root. Attaches the
// current user to req.currentUser for the handler to use.
async function requireAdmin(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: 'Not logged in' });
  const me = await getUserById(req.session.userId);
  if (!me || (me.role !== 'admin' && me.role !== 'root')) {
    return res.status(403).json({ error: 'Admins only' });
  }
  req.currentUser = me;
  next();
}

// Who is allowed to manage whom. Root manages everyone; an admin
// manages only ordinary users.
function canManage(actor, target) {
  if (actor.role === 'root') return true;
  if (actor.role === 'admin' && target.role === 'user') return true;
  return false;
}

// The score is computed on the SERVER so a user can't submit a fake one.
// Chanting: earliest rounds are worth the most. Count the earliest first,
// up to a 16-round cap. 16 rounds before 7am = 40, the chanting maximum.
function chantingPoints(session, early, mid, late) {
  // Japa, max 25. Rounds chanted in the communal Japa Session are worth most.
  const pts = session * 2.5 + early * 2.0 + mid * 1.5 + late * 1.0;
  return Math.min(pts, 25);
}

// Duration brackets: the highest minute-threshold reached wins.
// tiers are [minMinutes, points] in ascending order.
function bracketPoints(minutes, tiers) {
  let p = 0;
  for (const [t, pts] of tiers) if (minutes >= t) p = pts;
  return p;
}
const READING_TIERS = [[1, 7], [15, 15], [30, 20], [45, 30]]; // reading & lecture, max 30
const SEVA_TIERS    = [[1, 5], [15, 8], [30, 12], [45, 15]];   // seva, max 15

// Reading / lecture / service: minute-by-minute, full marks at 60 minutes.
// Reading tops out at 30, lecture and service at 15 each.
function computeScore(session, early, mid, late, reading, lecture, service) {
  const raw =
    chantingPoints(session, early, mid, late) +  // Japa, max 25
    bracketPoints(reading, READING_TIERS) +       // Reading, max 30
    bracketPoints(lecture, READING_TIERS) +       // Lecture, max 30
    bracketPoints(service, SEVA_TIERS);           // Seva, max 15
  let score = Math.round(raw);
  if (raw > 0 && score === 0) score = 1;   // any real effort scores at least 1
  return Math.min(score, 100);
}

// Start of the current week (most recent Sunday) in the devotee's own timezone.
// tzOffset is the browser's Date.getTimezoneOffset() in minutes (Toronto = 300).
// Returns a 'YYYY-MM-DD' string so it can be compared directly with log dates.
function parseTzOffset(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-840, Math.min(720, Math.round(n)));
}
function getWeekStartStr(tzOffset = 0) {
  const local = new Date(Date.now() - parseTzOffset(tzOffset) * 60000); // UTC fields now hold local time
  const start = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - local.getUTCDay()));
  return start.toISOString().slice(0, 10);
}

// Whole, non-negative numbers only, with a sane upper limit.
function cleanCount(v, max) {
  const n = Math.floor(Number(v) || 0);
  return Math.max(0, Math.min(max, n));
}
function normEmail(e) { return String(e || '').trim().toLowerCase(); }

// Generate a 6-digit code, store its hash, and return the plain code to email.
async function issueCode(userId, purpose) {
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const codeHash = bcrypt.hashSync(code, 10);
  const expires = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes
  await pool.query(
    `INSERT INTO verification_codes (user_id, code_hash, purpose, expires_at)
     VALUES ($1, $2, $3, $4)`,
    [userId, codeHash, purpose, expires]
  );
  return code;
}

// Find a matching, unused, unexpired code for this user + purpose.
async function findValidCode(userId, purpose, code) {
  const { rows } = await pool.query(
    `SELECT * FROM verification_codes
     WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL AND expires_at > now()
     ORDER BY created_at DESC`,
    [userId, purpose]
  );
  for (const row of rows) {
    if (bcrypt.compareSync(String(code), row.code_hash)) return row;
  }
  return null;
}

function shapeLog(r) {
  return {
    date: r.date,
    rounds: Number(r.rounds),
    roundsSession: Number(r.rounds_session),
    roundsEarly: Number(r.rounds_early),
    roundsMid: Number(r.rounds_mid),
    roundsLate: Number(r.rounds_late),
    reading: Number(r.reading),
    lecture: Number(r.lecture),
    service: Number(r.service),
    score: r.score
  };
}

// ============================================================
//  AUTH ROUTES
// ============================================================
app.post('/api/signup', async (req, res) => {
  try {
    const { firstName, lastName, password } = req.body;
    const username = String(req.body.username || '').trim();
    const email = normEmail(req.body.email);
    if (!username || !password || !email) {
      return res.status(400).json({ error: 'Username, email and password are required' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address' });
    }
    const dupe = await pool.query(
      'SELECT id FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = $2',
      [username, email]
    );
    if (dupe.rows.length) {
      return res.status(409).json({ error: 'That username or email is already taken' });
    }
    const hash = bcrypt.hashSync(password, 10);
    const avatar = `https://ui-avatars.com/api/?name=${encodeURIComponent(((firstName || '') + ' ' + (lastName || '')).trim())}`;
    const { rows } = await pool.query(
      `INSERT INTO users (username, email, password_hash, first_name, last_name, role, avatar_url)
       VALUES ($1, $2, $3, $4, $5, 'user', $6)
       RETURNING *`,
      [username, email, hash, firstName || null, lastName || null, avatar]
    );
    req.session.userId = rows[0].id;
    res.json(toClientUser(rows[0]));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong during signup' });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    const identifier = (username || '').trim();
    // Accept either a username or an email address (case-insensitive for email).
    const { rows } = await pool.query(
      'SELECT * FROM users WHERE username = $1 OR LOWER(email) = LOWER($1)',
      [identifier]
    );
    const user = rows[0];
    if (!user || !bcrypt.compareSync(password || '', user.password_hash)) {
      return res.status(401).json({ error: 'Invalid login or password' });
    }
    req.session.userId = user.id;
    res.json(toClientUser(user));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong during login' });
  }
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/me', requireAuth, async (req, res) => {
  const user = await getUserById(req.session.userId);
  if (!user) return res.status(401).json({ error: 'Not logged in' });
  res.json(toClientUser(user));
});

app.post('/api/forgot-password', async (req, res) => {
  try {
    const email = normEmail(req.body.email);
    const { rows } = await pool.query('SELECT * FROM users WHERE LOWER(email) = $1', [email]);
    if (!rows.length) {
      return res.status(404).json({ error: 'No account found with that email. Please check and try again, or contact an admin.' });
    }
    const code = await issueCode(rows[0].id, 'password_reset');
    await sendCodeEmail(rows[0].email, 'Your Varenium password reset code', code);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  }
});

app.post('/api/reset-password', async (req, res) => {
  try {
    const { code, newPassword } = req.body;
    const email = normEmail(req.body.email);
    if (!newPassword || newPassword.length < 8) {
      return res.status(400).json({ error: 'New password must be at least 8 characters' });
    }
    const { rows } = await pool.query('SELECT * FROM users WHERE LOWER(email) = $1', [email]);
    const user = rows[0];
    if (!user) return res.status(400).json({ error: 'Invalid or expired code' });
    const valid = await findValidCode(user.id, 'password_reset', code);
    if (!valid) return res.status(400).json({ error: 'Invalid or expired code' });
    const hash = bcrypt.hashSync(newPassword, 10);
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, user.id]);
    await pool.query('UPDATE verification_codes SET consumed_at = now() WHERE id = $1', [valid.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  }
});

// ============================================================
//  LOG ROUTES  (a user's own daily sadhana entries)
// ============================================================
app.get('/api/logs', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT to_char(log_date, 'YYYY-MM-DD') AS date, rounds, rounds_session, rounds_early, rounds_mid, rounds_late, reading, lecture, service, score
     FROM logs WHERE user_id = $1 ORDER BY log_date DESC`,
    [req.session.userId]
  );
  res.json(rows.map(shapeLog));
});

app.post('/api/logs', requireAuth, async (req, res) => {
  try {
    const { date, roundsSession = 0, roundsEarly = 0, roundsMid = 0, roundsLate = 0, reading = 0, lecture = 0, service = 0, tzOffset = 0 } = req.body;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
      return res.status(400).json({ error: 'A valid date (YYYY-MM-DD) is required' });
    }
    const rs = cleanCount(roundsSession, 200);
    const re = cleanCount(roundsEarly, 200);
    const rm = cleanCount(roundsMid, 200);
    const rl = cleanCount(roundsLate, 200);
    const r = rs + re + rm + rl;
    const rd = cleanCount(reading, 1440);
    const l = cleanCount(lecture, 1440);
    const s = cleanCount(service, 1440);
    const score = computeScore(rs, re, rm, rl, rd, l, s);

    // Server-side "history locked": block edits to an existing entry from a past week.
    const existing = await pool.query(
      'SELECT id FROM logs WHERE user_id = $1 AND log_date = $2',
      [req.session.userId, date]
    );
    if (existing.rows.length && date < getWeekStartStr(tzOffset)) {
      return res.status(403).json({ error: 'History locked: entries from previous weeks cannot be edited' });
    }

    const { rows } = await pool.query(
      `INSERT INTO logs (user_id, log_date, rounds, rounds_session, rounds_early, rounds_mid, rounds_late, reading, lecture, service, score)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (user_id, log_date)
       DO UPDATE SET rounds = $3, rounds_session = $4, rounds_early = $5, rounds_mid = $6, rounds_late = $7, reading = $8, lecture = $9, service = $10, score = $11, updated_at = now()
       RETURNING to_char(log_date, 'YYYY-MM-DD') AS date, rounds, rounds_session, rounds_early, rounds_mid, rounds_late, reading, lecture, service, score`,
      [req.session.userId, date, r, rs, re, rm, rl, rd, l, s, score]
    );
    res.json(shapeLog(rows[0]));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save the entry' });
  }
});

app.delete('/api/logs/:date', requireAuth, async (req, res) => {
  await pool.query('DELETE FROM logs WHERE user_id = $1 AND log_date = $2', [req.session.userId, req.params.date]);
  res.json({ ok: true });
});

// Clear ALL of the current user's logs.
app.delete('/api/logs', requireAuth, async (req, res) => {
  await pool.query('DELETE FROM logs WHERE user_id = $1', [req.session.userId]);
  res.json({ ok: true });
});

// ============================================================
//  JOURNAL ROUTES
// ============================================================
app.get('/api/journal', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT to_char(entry_date, 'YYYY-MM-DD') AS date, text
     FROM journals WHERE user_id = $1 ORDER BY entry_date DESC`,
    [req.session.userId]
  );
  res.json(rows);
});

app.post('/api/journal', requireAuth, async (req, res) => {
  const { date, text = '' } = req.body;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
    return res.status(400).json({ error: 'A valid date (YYYY-MM-DD) is required' });
  }
  const { rows } = await pool.query(
    `INSERT INTO journals (user_id, entry_date, text)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id, entry_date)
     DO UPDATE SET text = $3, updated_at = now()
     RETURNING to_char(entry_date, 'YYYY-MM-DD') AS date, text`,
    [req.session.userId, date, text]
  );
  res.json(rows[0]);
});

app.delete('/api/journal/:date', requireAuth, async (req, res) => {
  await pool.query('DELETE FROM journals WHERE user_id = $1 AND entry_date = $2', [req.session.userId, req.params.date]);
  res.json({ ok: true });
});

// ============================================================
//  LEADERBOARD  (weekly score totals, visible to all logged-in users)
// ============================================================
app.get('/api/leaderboard', requireAuth, async (req, res) => {
  const thisWeek = getWeekStartStr(req.query.tz); // YYYY-MM-DD, viewer's local week
  const lastWeek = new Date(thisWeek + 'T00:00:00Z');
  lastWeek.setUTCDate(lastWeek.getUTCDate() - 7);

  // ?week=last shows the just-completed week (Sun-Sat), so the Sunday
  // istagosthi board still shows the week everyone just finished.
  const isLast = req.query.week === 'last';
  const startStr = isLast ? lastWeek.toISOString().slice(0, 10) : thisWeek;
  const endStr = thisWeek; // only used for 'last'

  const dateCond = isLast
    ? 'l.log_date >= $1 AND l.log_date < $2'
    : 'l.log_date >= $1';
  const params = isLast ? [startStr, endStr] : [startStr];

  // JOIN + HAVING excludes anyone whose total is 0 for the period.
  const { rows } = await pool.query(
    `SELECT u.username,
            COALESCE(NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), ''), u.username) AS "displayName",
            COALESCE(SUM(l.score), 0)::int AS score
     FROM users u
     JOIN logs l ON l.user_id = u.id AND ${dateCond}
     GROUP BY u.id
     HAVING COALESCE(SUM(l.score), 0) > 0
     ORDER BY score DESC, "displayName" ASC`,
    params
  );
  res.json(rows);
});

// ============================================================
//  DAILY REMINDER  (triggered once a day by Vercel Cron)
//  Emails devotees who have not logged their sadhana for today.
//  Protected by CRON_SECRET: Vercel sends it as a Bearer token.
// ============================================================
app.get('/api/cron/daily-reminder', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const auth = req.headers.authorization || '';
  if (!secret || auth !== 'Bearer ' + secret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // "Today" in Toronto time, as YYYY-MM-DD (en-CA gives ISO format).
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });

  await ensureReminderColumn();

  const { rows } = await pool.query(
    `SELECT u.email,
            COALESCE(NULLIF(TRIM(COALESCE(u.first_name,'') || ' ' || COALESCE(u.last_name,'')), ''), u.username) AS name
     FROM users u
     WHERE u.email IS NOT NULL AND u.email <> ''
       AND u.email NOT ILIKE '%@example.com' -- placeholder for devotees without email
       AND u.wants_reminder
       AND NOT EXISTS (
         SELECT 1 FROM logs l WHERE l.user_id = u.id AND l.log_date = $1
       )`,
    [today]
  );

  let sent = 0, failed = 0;
  for (const u of rows) {
    const html =
      `<div style="font-family:system-ui,Arial,sans-serif; font-size:15px; color:#1f2937;">
         <p>Hare Krishna ${u.name},</p>
         <p>A gentle reminder to fill in your sadhana for today on Varenium.</p>
         <p style="margin:1.25rem 0;">
           <a href="https://sadhana-chart-eight.vercel.app"
              style="background:#C2410C; color:#fff; padding:10px 18px; border-radius:8px; text-decoration:none;">
             Log today's sadhana
           </a>
         </p>
         <p style="color:#6b7280; font-size:13px;">Your servant, Varenium</p>
       </div>`;
    try { await sendEmail(u.email, 'Your daily sadhana \u2014 Varenium', html); sent++; }
    catch (err) { failed++; console.error('Reminder failed for', u.email, err.message); }
  }
  res.json({ ok: true, date: today, pending: rows.length, sent, failed });
});

// ============================================================
//  ACCOUNT ROUTES  (the logged-in user editing their own profile)
// ============================================================

// Non-sensitive updates: name, avatar, theme. Any field left out is unchanged.
app.patch('/api/me', requireAuth, async (req, res) => {
  try {
    const { firstName, lastName, avatar, themeMode, colorTheme, wantsReminder } = req.body;
    await ensureReminderColumn();
    const { rows } = await pool.query(
      `UPDATE users SET
         first_name  = COALESCE($2, first_name),
         last_name   = COALESCE($3, last_name),
         avatar_url  = COALESCE($4, avatar_url),
         theme_mode  = COALESCE($5, theme_mode),
         color_theme = COALESCE($6, color_theme),
         wants_reminder = COALESCE($7::boolean, wants_reminder)
       WHERE id = $1
       RETURNING *`,
      [req.session.userId, firstName ?? null, lastName ?? null, avatar ?? null, themeMode ?? null, colorTheme ?? null,
       typeof wantsReminder === 'boolean' ? wantsReminder : null]
    );
    res.json(toClientUser(rows[0]));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not save your settings' });
  }
});

// Sensitive change (email or username): step 1, request a code sent to the
// email currently on file.
app.post('/api/me/request-change', requireAuth, async (req, res) => {
  try {
    const { type } = req.body;
    const newValue = type === 'email' ? normEmail(req.body.newValue) : String(req.body.newValue || '').trim();
    if (!['email', 'username'].includes(type) || !newValue) {
      return res.status(400).json({ error: 'type must be "email" or "username", with a newValue' });
    }
    const me = await getUserById(req.session.userId);
    const column = type === 'email' ? 'email' : 'username';
    const taken = await pool.query(`SELECT id FROM users WHERE LOWER(${column}) = LOWER($1) AND id <> $2`, [newValue, me.id]);
    if (taken.rows.length) return res.status(409).json({ error: `That ${type} is already in use` });

    const purpose = type === 'email' ? 'email_change' : 'username_change';
    const code = await issueCode(me.id, purpose);
    // Sent to the CURRENT email on file, which proves control of the account.
    await sendCodeEmail(me.email, `Confirm your ${type} change`, code);
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  }
});

// Sensitive change: step 2, confirm the code and apply the change.
app.post('/api/me/confirm-change', requireAuth, async (req, res) => {
  try {
    const { type, code } = req.body;
    const newValue = type === 'email' ? normEmail(req.body.newValue) : String(req.body.newValue || '').trim();
    if (!['email', 'username'].includes(type) || !newValue) {
      return res.status(400).json({ error: 'Bad request' });
    }
    const me = await getUserById(req.session.userId);

    // Optional username-change cooldown. Set to 0 to disable.
    const COOLDOWN_DAYS = 7;
    if (type === 'username' && me.last_username_change_at) {
      const nextAllowed = new Date(me.last_username_change_at).getTime() + COOLDOWN_DAYS * 86400000;
      if (Date.now() < nextAllowed) {
        return res.status(429).json({ error: `You can change your username again after ${COOLDOWN_DAYS} days` });
      }
    }

    const purpose = type === 'email' ? 'email_change' : 'username_change';
    const valid = await findValidCode(me.id, purpose, code);
    if (!valid) return res.status(400).json({ error: 'Invalid or expired code' });

    const column = type === 'email' ? 'email' : 'username';
    const taken = await pool.query(`SELECT id FROM users WHERE LOWER(${column}) = LOWER($1) AND id <> $2`, [newValue, me.id]);
    if (taken.rows.length) return res.status(409).json({ error: `That ${type} is already in use` });

    if (type === 'email') {
      await pool.query('UPDATE users SET email = $1 WHERE id = $2', [newValue, me.id]);
    } else {
      await pool.query('UPDATE users SET username = $1, last_username_change_at = now() WHERE id = $2', [newValue, me.id]);
    }
    await pool.query('UPDATE verification_codes SET consumed_at = now() WHERE id = $1', [valid.id]);
    res.json(toClientUser(await getUserById(me.id)));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong' });
  }
});

// ============================================================
//  ADMIN ROUTES  (every check is enforced here on the server)
// ============================================================
app.get('/api/admin/users', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM users ORDER BY created_at ASC');
  res.json(rows.map(toClientUser));
});

app.post('/api/admin/users/:id/promote', requireAdmin, async (req, res) => {
  const target = await getUserById(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (!canManage(req.currentUser, target)) return res.status(403).json({ error: 'Not allowed' });
  if (target.role !== 'user') return res.status(400).json({ error: 'Only ordinary users can be promoted' });

  const count = await pool.query(`SELECT COUNT(*) FROM users WHERE role IN ('admin', 'root')`);
  if (Number(count.rows[0].count) >= 19) return res.status(400).json({ error: 'Admin limit reached' });

  await pool.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [target.id]);
  res.json({ ok: true });
});

app.post('/api/admin/users/:id/demote', requireAdmin, async (req, res) => {
  if (req.currentUser.role !== 'root') return res.status(403).json({ error: 'Only root can demote admins' });
  const target = await getUserById(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.role !== 'admin') return res.status(400).json({ error: 'Only admins can be demoted' });

  await pool.query(`UPDATE users SET role = 'user' WHERE id = $1`, [target.id]);
  res.json({ ok: true });
});

app.post('/api/admin/users/:id/reset-password', requireAdmin, async (req, res) => {
  const target = await getUserById(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (!canManage(req.currentUser, target)) return res.status(403).json({ error: 'Not allowed' });

  const { newPassword } = req.body;
  if (!newPassword || newPassword.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }
  const hash = bcrypt.hashSync(newPassword, 10);
  await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, target.id]);
  res.json({ ok: true });
});

app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  const target = await getUserById(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (target.id === req.currentUser.id) return res.status(400).json({ error: 'You cannot delete yourself' });
  if (!canManage(req.currentUser, target)) return res.status(403).json({ error: 'Not allowed' });

  await pool.query('DELETE FROM users WHERE id = $1', [target.id]);
  res.json({ ok: true });
});

// Read-only views of a devotee's entries / journal, for admins.
app.get('/api/admin/users/:username/logs', requireAdmin, async (req, res) => {
  const u = await pool.query('SELECT id FROM users WHERE username = $1', [req.params.username]);
  if (!u.rows.length) return res.status(404).json({ error: 'User not found' });
  const { rows } = await pool.query(
    `SELECT to_char(log_date, 'YYYY-MM-DD') AS date, rounds, rounds_session, rounds_early, rounds_mid, rounds_late, reading, lecture, service, score
     FROM logs WHERE user_id = $1 ORDER BY log_date DESC`,
    [u.rows[0].id]
  );
  res.json(rows.map(shapeLog));
});

app.get('/api/admin/users/:username/journal', requireAdmin, async (req, res) => {
  const u = await pool.query('SELECT id FROM users WHERE username = $1', [req.params.username]);
  if (!u.rows.length) return res.status(404).json({ error: 'User not found' });
  const { rows } = await pool.query(
    `SELECT to_char(entry_date, 'YYYY-MM-DD') AS date, text
     FROM journals WHERE user_id = $1 ORDER BY entry_date DESC`,
    [u.rows[0].id]
  );
  res.json(rows);
});

// ============================================================
//  START (local) / EXPORT (Vercel)
// ============================================================
if (require.main === module) {
  app.listen(PORT, () => console.log(`Server running at http://localhost:${PORT}`));
}
module.exports = app;
