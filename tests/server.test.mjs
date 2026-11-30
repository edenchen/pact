import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';

let server;
let baseUrl;

before(async () => {
  server = spawn(process.execPath, ['serve.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      PORT: '0',
      SUPABASE_URL: ' https://example.supabase.co\n',
      SUPABASE_ANON_KEY: ' public-test-key\n',
      SUPABASE_SERVICE_KEY: 'private-test-key',
      CHECKIN_SECRET: '',
      CRON_SECRET: 'private-cron-secret',
      EMAILS_ENABLED: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  baseUrl = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Server startup timed out')), 5000);
    let output = '';
    server.once('error', reject);
    server.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/http:\/\/localhost:\d+/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[0]);
      }
    });
  });
});

after(async () => {
  if (server && server.exitCode === null) {
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
});

test('serves the application and direct navigation routes', async () => {
  for (const path of ['/', '/index.html', '/dashboard', '/org/example']) {
    const response = await fetch(baseUrl + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.match(await response.text(), /<title>Pact/);
  }
  const head = await fetch(baseUrl, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
});

test('does not expose environment, source, dependencies, or git files', async () => {
  for (const path of ['/.env', '/.env.example', '/.git/config', '/.vercel/project.json', '/serve.mjs', '/package.json', '/node_modules/resend/package.json', '/%2eenv', '/%2egit/config']) {
    const response = await fetch(baseUrl + path);
    assert.equal(response.status, 404, path);
    assert.equal(await response.text(), 'Not Found', path);
  }
});

test('returns normalized public config without server credentials', async () => {
  const response = await fetch(baseUrl + '/api/config');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    supabaseUrl: 'https://example.supabase.co',
    supabaseAnonKey: 'public-test-key',
  });
});

test('handles invalid routes and methods without serving project files', async () => {
  const missing = await fetch(baseUrl + '/api/missing');
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'Not Found' });
  const invalid = await fetch(baseUrl + '/%zz');
  assert.equal(invalid.status, 400);
  const post = await fetch(baseUrl + '/dashboard', { method: 'POST' });
  assert.equal(post.status, 405);
});

test('keeps reminders disabled and rejects invalid checkin links', async () => {
  const reminders = await fetch(baseUrl + '/api/send-reminder');
  assert.deepEqual(await reminders.json(), { sent: 0, message: 'Email notifications disabled' });
  const checkin = await fetch(baseUrl + '/api/checkin?token=invalid');
  assert.match(await checkin.text(), /Invalid or expired link/);
});

test('rejects checkin tokens signed with the publicly available anonymous key', async () => {
  const payload = 'user:challenge:2026-11-30';
  const signature = createHmac('sha256', 'public-test-key').update(payload).digest('hex').slice(0, 16);
  const token = Buffer.from(`${payload}:${signature}`).toString('base64url');
  const response = await fetch(baseUrl + '/api/checkin?token=' + token);
  assert.match(await response.text(), /Invalid or expired link/);
});
