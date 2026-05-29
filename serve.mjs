import { createServer } from 'http';
import { readFile, stat } from 'fs/promises';
import { join, extname, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createHmac } from 'crypto';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Load .env file manually (no dependencies)
try {
  const envFile = await readFile(join(__dirname, '.env'), 'utf-8');
  for (const line of envFile.split('\n')) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx > 0) {
        const key = trimmed.slice(0, eqIdx).trim();
        const val = trimmed.slice(eqIdx + 1).trim();
        if (!process.env[key]) process.env[key] = val;
      }
    }
  }
} catch { /* no .env file */ }

const PORT = process.env.PORT || 3000;

const MIME_TYPES = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.webp': 'image/webp',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.txt': 'text/plain',
  '.xml': 'application/xml',
  '.pdf': 'application/pdf',
};

// ---------- Token helpers ----------
const TOKEN_SECRET = process.env.CHECKIN_SECRET || process.env.SUPABASE_ANON_KEY || 'pact-secret';

function makeCheckinToken(userId, challengeId, date) {
  const payload = `${userId}:${challengeId}:${date}`;
  const sig = createHmac('sha256', TOKEN_SECRET).update(payload).digest('hex').slice(0, 16);
  return Buffer.from(`${payload}:${sig}`).toString('base64url');
}

function verifyCheckinToken(token) {
  try {
    const decoded = Buffer.from(token, 'base64url').toString();
    const parts = decoded.split(':');
    if (parts.length !== 4) return null;
    const [userId, challengeId, date, sig] = parts;
    const expected = createHmac('sha256', TOKEN_SECRET).update(`${userId}:${challengeId}:${date}`).digest('hex').slice(0, 16);
    if (sig !== expected) return null;
    return { userId, challengeId, date };
  } catch { return null; }
}

// ---------- Supabase admin client (lazy init) ----------
let _sbAdmin = null;
async function getSupabaseAdmin() {
  if (_sbAdmin) return _sbAdmin;
  const { createClient } = await import('@supabase/supabase-js');
  // Use service_role key if available, otherwise anon key
  const key = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY;
  _sbAdmin = createClient(process.env.SUPABASE_URL, key);
  return _sbAdmin;
}

// ---------- Server ----------
const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  // API routes
  if (pathname === '/api/config' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      supabaseUrl: process.env.SUPABASE_URL || '',
      supabaseAnonKey: process.env.SUPABASE_ANON_KEY || '',
    }));
    return;
  }

  // ---------- Cron: Send 11pm reminders ----------
  if (pathname === '/api/send-reminder' && req.method === 'GET') {
    // Email notifications are off by default. Set EMAILS_ENABLED=true to re-enable.
    if (process.env.EMAILS_ENABLED !== 'true') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sent: 0, message: 'Email notifications disabled' }));
      return;
    }

    // Verify cron secret (Vercel sends this automatically)
    const cronSecret = process.env.CRON_SECRET;
    if (cronSecret) {
      const auth = req.headers['authorization'];
      if (auth !== `Bearer ${cronSecret}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
    }

    try {
      const sb = await getSupabaseAdmin();
      const today = new Date().toISOString().split('T')[0];

      // Get all active challenges with their pact members
      const { data: challenges } = await sb.from('challenges').select('*').eq('active', true);
      if (!challenges || !challenges.length) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sent: 0, message: 'No active challenges' }));
        return;
      }

      const challengeIds = challenges.map(c => c.id);

      // Get pact members
      const { data: pactMembers } = await sb.from('pact_members').select('*').in('challenge_id', challengeIds);
      if (!pactMembers || !pactMembers.length) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sent: 0, message: 'No pact members' }));
        return;
      }

      // Get today's check-ins
      const { data: checkIns } = await sb.from('check_ins').select('*')
        .in('challenge_id', challengeIds)
        .eq('check_date', today)
        .eq('completed', true);
      const checkedIn = new Set((checkIns || []).map(ci => `${ci.challenge_id}:${ci.user_id}`));

      // Find who hasn't checked in
      const reminders = []; // { userId, challengeId, challengeName }
      for (const pm of pactMembers) {
        const key = `${pm.challenge_id}:${pm.user_id}`;
        if (!checkedIn.has(key)) {
          const challenge = challenges.find(c => c.id === pm.challenge_id);
          if (challenge && challenge.start_date <= today) {
            reminders.push({ userId: pm.user_id, challengeId: pm.challenge_id, challengeName: challenge.name, challengeType: challenge.challenge_type });
          }
        }
      }

      if (!reminders.length) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ sent: 0, message: 'Everyone checked in!' }));
        return;
      }

      // Get user emails from profiles
      const userIds = [...new Set(reminders.map(r => r.userId))];
      const { data: profiles } = await sb.from('profiles').select('id, email, display_name').in('id', userIds);
      const profileMap = {};
      (profiles || []).forEach(p => { profileMap[p.id] = p; });

      // Group reminders by user
      const byUser = {};
      for (const r of reminders) {
        if (!byUser[r.userId]) byUser[r.userId] = [];
        byUser[r.userId].push(r);
      }

      // Send emails via Resend
      const { Resend } = await import('resend');
      const resend = new Resend(process.env.RESEND_API_KEY);
      const baseUrl = process.env.APP_URL || 'https://makepact.vercel.app';

      let sentCount = 0;
      for (const [userId, userReminders] of Object.entries(byUser)) {
        const profile = profileMap[userId];
        if (!profile?.email) continue;

        const name = profile.display_name || profile.email.split('@')[0];

        // Build pact cards with check-in buttons
        const pactCards = userReminders.map(r => {
          const token = makeCheckinToken(userId, r.challengeId, today);
          const checkinUrl = `${baseUrl}/api/checkin?token=${token}`;
          const actionText = r.challengeType === 'avoid' ? 'I stayed clean' : 'I did it';

          return `
            <div style="background: #ffffff; border-radius: 16px; padding: 20px; margin-bottom: 12px; border: 1px solid #eee;">
              <p style="margin: 0 0 4px 0; font-size: 16px; font-weight: 700; color: #1E2432;">${r.challengeName}</p>
              <p style="margin: 0 0 16px 0; font-size: 13px; color: #888;">You haven't checked in today</p>
              <a href="${checkinUrl}" style="display: inline-block; background: linear-gradient(135deg, #7BAF7A 0%, #5B8C5A 100%); color: #fff; padding: 12px 32px; border-radius: 12px; text-decoration: none; font-weight: 700; font-size: 14px;">${actionText}</a>
            </div>
          `;
        }).join('');

        const html = `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin: 0; padding: 0; background: #FAF7F2; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
  <div style="max-width: 440px; margin: 0 auto; padding: 32px 20px;">
    <div style="text-align: center; margin-bottom: 24px;">
      <h1 style="margin: 0; font-size: 24px; color: #1E2432; font-weight: 800;">Pact</h1>
    </div>
    <p style="font-size: 15px; color: #1E2432; margin: 0 0 8px 0;">Hey ${name},</p>
    <p style="font-size: 14px; color: #666; margin: 0 0 24px 0; line-height: 1.6;">
      The day's almost over and you haven't logged your pact${userReminders.length > 1 ? 's' : ''} yet. Tap below to check in — it takes one second.
    </p>
    ${pactCards}
    <p style="font-size: 12px; color: #aaa; text-align: center; margin-top: 32px; line-height: 1.6;">
      Keep the streak alive.<br>
      <a href="${baseUrl}" style="color: #D4920B; text-decoration: none;">Open Pact</a>
    </p>
  </div>
</body>
</html>`;

        try {
          await resend.emails.send({
            from: process.env.EMAIL_FROM || 'Pact <onboarding@resend.dev>',
            to: profile.email,
            subject: `Don't break your pact${userReminders.length > 1 ? 's' : ''} — check in now`,
            html,
          });
          sentCount++;
        } catch (emailErr) {
          console.error(`Failed to email ${profile.email}:`, emailErr.message);
        }
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sent: sentCount, reminders: reminders.length }));
    } catch (err) {
      console.error('Reminder error:', err);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // ---------- One-click check-in from email ----------
  if (pathname === '/api/checkin' && req.method === 'GET') {
    const token = url.searchParams.get('token');
    const data = token ? verifyCheckinToken(token) : null;

    if (!data) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(checkinResultPage(false, 'Invalid or expired link', 'This check-in link is no longer valid.'));
      return;
    }

    try {
      const sb = await getSupabaseAdmin();

      // Check if already checked in
      const { data: existing } = await sb.from('check_ins').select('id')
        .eq('challenge_id', data.challengeId)
        .eq('user_id', data.userId)
        .eq('check_date', data.date)
        .eq('completed', true)
        .maybeSingle();

      if (existing) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(checkinResultPage(true, 'Already checked in!', 'You already logged this pact today. Nice work.'));
        return;
      }

      // Upsert check-in
      const { error } = await sb.from('check_ins').upsert({
        challenge_id: data.challengeId,
        user_id: data.userId,
        check_date: data.date,
        completed: true,
        created_at: new Date().toISOString(),
      }, { onConflict: 'challenge_id,user_id,check_date' });

      if (error) throw error;

      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(checkinResultPage(true, 'Checked in!', 'Your pact is logged for today. Keep the streak alive.'));
    } catch (err) {
      console.error('Checkin error:', err);
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(checkinResultPage(false, 'Something went wrong', err.message));
    }
    return;
  }

  // Serve static files
  let filePath = join(__dirname, pathname === '/' ? 'index.html' : pathname);

  try {
    const fileStat = await stat(filePath);
    if (fileStat.isDirectory()) {
      filePath = join(filePath, 'index.html');
    }
    const data = await readFile(filePath);
    const ext = extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  } catch {
    // SPA fallback: non-file, non-API requests return index.html
    if (!pathname.startsWith('/api/')) {
      try {
        const indexData = await readFile(join(__dirname, 'index.html'));
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(indexData);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
      }
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not Found' }));
    }
  }
});

// ---------- Check-in result page ----------
function checkinResultPage(success, title, message) {
  const icon = success
    ? '<div style="width:64px;height:64px;border-radius:50%;background:rgba(91,140,90,0.12);display:flex;align-items:center;justify-content:center;margin:0 auto 16px"><svg width="32" height="32" fill="none" viewBox="0 0 24 24" stroke="#5B8C5A" stroke-width="2.5"><path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg></div>'
    : '<div style="width:64px;height:64px;border-radius:50%;background:rgba(220,80,60,0.12);display:flex;align-items:center;justify-content:center;margin:0 auto 16px"><svg width="32" height="32" fill="none" viewBox="0 0 24 24" stroke="#DC503C" stroke-width="2.5"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg></div>';

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} — Pact</title>
  <style>
    body { margin: 0; padding: 0; background: #FAF7F2; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; display: flex; align-items: center; justify-content: center; min-height: 100vh; }
    .card { background: white; border-radius: 20px; padding: 40px 32px; max-width: 360px; width: 90%; text-align: center; box-shadow: 0 4px 24px rgba(30,36,50,0.08); }
    h1 { font-size: 22px; color: #1E2432; margin: 0 0 8px; font-weight: 800; }
    p { font-size: 14px; color: #666; margin: 0 0 24px; line-height: 1.6; }
    a.btn { display: inline-block; background: linear-gradient(135deg, #F0C75E, #D4920B); color: #fff; padding: 12px 28px; border-radius: 12px; text-decoration: none; font-weight: 700; font-size: 14px; }
  </style>
</head>
<body>
  <div class="card">
    ${icon}
    <h1>${title}</h1>
    <p>${message}</p>
    <a href="https://makepact.vercel.app" class="btn">Open Pact</a>
  </div>
</body>
</html>`;
}

server.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
