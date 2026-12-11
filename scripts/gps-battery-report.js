/**
 * Read-only GPS battery/drain report across the whole tracker fleet.
 * Authenticates the same way as load-pm-schedule-login.js (OAuth authorization-code
 * + PKCE against the jag-web Keycloak client) — no SSH, no DB password, no
 * manual token-copying. Never writes anything.
 *
 * Uses port 5174 for the callback so it can run alongside the jag-web dev server
 * on 5173 without needing you to stop it.
 *
 *   node scripts/gps-battery-report.js
 */
'use strict';
const http = require('http');
const crypto = require('crypto');
const { exec } = require('child_process');

const AUTH = 'https://auth.jagcorporate.com/realms/jag/protocol/openid-connect';
const CLIENT_ID = 'jag-web';
const PORT = 5174;
const REDIRECT = `http://localhost:${PORT}/callback`;
const API_BASE = 'https://jagcorporate.com/api/v1/ims';

const b64url = (b) => b.toString('base64url');
const verifier = b64url(crypto.randomBytes(32));
const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
const state = b64url(crypto.randomBytes(16));

const authUrl = `${AUTH}/auth?` + new URLSearchParams({
  client_id: CLIENT_ID, response_type: 'code', redirect_uri: REDIRECT,
  scope: 'openid profile email', state,
  code_challenge: challenge, code_challenge_method: 'S256',
}).toString();

async function exchange(code) {
  const res = await fetch(`${AUTH}/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: CLIENT_ID, code,
      redirect_uri: REDIRECT, code_verifier: verifier,
    }),
  });
  if (!res.ok) throw new Error(`Token exchange failed: ${res.status} ${await res.text()}`);
  return (await res.json()).access_token;
}

function fmtHours(h) {
  if (h === null || h === undefined) return '—';
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

async function run(token) {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const trackersRes = await fetch(`${API_BASE}/gps/trackers`, { headers });
  if (!trackersRes.ok) throw new Error(`GET /gps/trackers failed: ${trackersRes.status} ${await trackersRes.text()}`);
  const trackersBody = await trackersRes.json();
  const trackers = trackersBody.data.trackers.filter(t => t.status !== 'RETIRED');

  console.log(`\n${trackers.length} active tracker(s). Pulling battery history for each...\n`);

  const rows = [];
  for (const t of trackers) {
    const label = t.vehicle_registration || t.device_serial;
    if (t.traccar_device_id === null) {
      rows.push({ label, serial: t.device_serial, model: t.model, level: '—', charging: '—', rate: '—', remaining: '—', note: 'not registered in Traccar' });
      continue;
    }
    const batRes = await fetch(`${API_BASE}/gps/trackers/${t.id}/battery`, { headers });
    if (!batRes.ok) {
      rows.push({ label, serial: t.device_serial, model: t.model, level: '—', charging: '—', rate: '—', remaining: '—', note: `battery fetch failed (${batRes.status})` });
      continue;
    }
    const bat = (await batRes.json()).data;
    let note = '';
    if (bat.discharge_pct_per_hour === null) note = 'not enough data yet';
    else if (bat.discharge_pct_per_hour > 5) note = 'HIGH DRAIN — investigate';
    else if (bat.discharge_pct_per_hour > 2) note = 'moderate drain';
    else note = 'efficient';

    rows.push({
      label,
      serial: t.device_serial,
      model: t.model || '—',
      level: bat.latest_level !== null ? `${bat.latest_level}%` : '—',
      charging: bat.is_charging ? 'charging' : '—',
      rate: bat.discharge_pct_per_hour !== null ? `${bat.discharge_pct_per_hour}%/hr (${(bat.discharge_pct_per_hour * 24).toFixed(1)}%/day)` : '—',
      remaining: fmtHours(bat.estimated_hours_remaining),
      note,
    });
  }

  console.log('VEHICLE/TRACKER'.padEnd(16), 'MODEL'.padEnd(14), 'BATT'.padEnd(6), 'STATUS'.padEnd(10), 'DRAIN RATE'.padEnd(24), 'EST. REMAINING'.padEnd(16), 'NOTE');
  for (const r of rows) {
    console.log(
      r.label.padEnd(16), r.model.padEnd(14), r.level.padEnd(6), r.charging.padEnd(10),
      r.rate.padEnd(24), r.remaining.padEnd(16), r.note,
    );
  }
  console.log('');
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, REDIRECT);
  if (!u.pathname.startsWith('/callback')) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<h2 style="font-family:sans-serif">Signed in — you can close this tab and return to the terminal.</h2>');
  try {
    if (u.searchParams.get('state') !== state) throw new Error('state mismatch (possible stale login) — just run the command again.');
    const token = await exchange(u.searchParams.get('code'));
    await run(token);
  } catch (e) { console.error('\n' + (e.message || e)); }
  finally { server.close(); setTimeout(() => process.exit(0), 300); }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is busy — free it and run again.`);
  else console.error(e);
  process.exit(1);
});

server.listen(PORT, () => {
  console.log('\nOpening your browser to sign in to JAG...');
  console.log('If it does not open automatically, paste this into your browser:\n\n' + authUrl + '\n');
  exec(`start "" "${authUrl}"`, () => {});
});
