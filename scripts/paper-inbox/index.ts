/**
 * JAG Paper Inbox — folder watcher (run on Robert's PC)
 *
 * Drop scans (phone photos, scanner PDFs) into an inbox folder, run this, and every
 * paper ends up renamed and filed by date — and, for business folders, queued in
 * JAG → Finance → Paper Inbox, already read, waiting to be filed as an expense.
 *
 * Two folder modes (inbox-config.json):
 *
 *   "jag"   → POST /api/v1/finance/paper-inbox (one file per request). JAG stores the scan,
 *             reads it (Gemini), and queues it as NEW. The local file is then moved to
 *             Filed\<name>\YYYY\MM\2026-11-14_Massy-Stores_1250.00.jpg
 *
 *   "local" → PERSONAL papers. Never leaves this computer. Read with the local Ollama
 *             (vision model for photos, text model for PDFs with a text layer), appended to
 *             Filed\<name>\register.csv (opens in Excel), and filed the same way.
 *
 * Failures: an unreachable API / Ollama leaves the file where it is (try again later).
 * A file JAG refuses goes to <inbox>\_failed\ with a .error note. A scan JAG already has
 * goes to Filed\<name>\_duplicates\.
 *
 * Config:  inbox-config.json  (copy inbox-config.example.json)
 * Secrets: .env.paper-inbox   — falls back to ../stmt-watcher/.env.stmt-watcher, so the
 *          Keycloak details already set up for the statement watcher are reused.
 */

import * as fs     from 'fs';
import * as path   from 'path';
import { execFileSync } from 'child_process';

// ── Env ───────────────────────────────────────────────────────────────────────

function loadEnvFile(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const key = t.slice(0, eq).trim();
    const val = t.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (!process.env[key]) process.env[key] = val;
  }
  return true;
}
const HERE = path.resolve(__dirname, '..');
if (!loadEnvFile(path.join(HERE, '.env.paper-inbox'))) {
  loadEnvFile(path.join(HERE, '..', 'stmt-watcher', '.env.stmt-watcher'));
}

const KC_URL       = process.env['KC_URL']       ?? 'https://auth.jagcorporate.com';
const KC_REALM     = process.env['KC_REALM']     ?? 'jag';
const KC_CLIENT    = process.env['KC_CLIENT']    ?? 'jag-api';
const KC_SECRET    = process.env['KC_SECRET']    ?? '';
const KC_USERNAME  = process.env['KC_USERNAME']  ?? '';
const KC_PASSWORD  = process.env['KC_PASSWORD']  ?? '';
const API_URL      = process.env['JAG_API_URL']  ?? 'https://api.jagcorporate.com';
// Deliberately NOT LLM_URL / LLM_MODEL: in .env.stmt-watcher those point at LM Studio's
// OpenAI-compatible server, which answers Ollama's /api/chat with an error.
const OLLAMA_URL   = process.env['OLLAMA_URL']   ?? 'http://localhost:11434';
const VISION_MODEL = process.env['OLLAMA_MODEL_VISION'] ?? 'llava';
const TEXT_MODEL   = process.env['OLLAMA_MODEL_TEXT']   ?? 'llama3.2';
const DRY_RUN      = process.env['DRY_RUN'] === 'true' || process.argv.includes('--dry-run');

// ── Config ────────────────────────────────────────────────────────────────────

interface InboxFolder {
  name: string;                 // used for the Filed\<name>\ folder
  mode: 'jag' | 'local';
  path: string;
  entity_id?: string;           // jag mode: pre-selects "whose expense" in JAG
}
interface Config { filing_root: string; folders: InboxFolder[]; }

function loadConfig(): Config {
  const file = process.env['INBOX_CONFIG'] ?? path.join(HERE, 'inbox-config.json');
  if (!fs.existsSync(file)) {
    throw new Error(`inbox-config.json not found in ${HERE} — copy inbox-config.example.json and edit the paths.`);
  }
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as Config;
  if (!cfg.filing_root || !Array.isArray(cfg.folders) || cfg.folders.length === 0) {
    throw new Error('inbox-config.json needs "filing_root" and at least one entry in "folders".');
  }
  for (const f of cfg.folders) {
    if (!f.name || !f.path || (f.mode !== 'jag' && f.mode !== 'local')) {
      throw new Error(`Bad folder entry ${JSON.stringify(f)} — needs name, path and mode "jag" or "local".`);
    }
  }
  return cfg;
}

// ── File naming (keep in step with jag-api/src/lib/paper-inbox.ts) ───────────

function archiveFileName(
  f: { date: string | null; vendor: string | null; total: number | null; currency: string | null },
  originalName: string,
): string {
  const dot = originalName.lastIndexOf('.');
  const ext = dot > 0 && dot < originalName.length - 1 ? originalName.slice(dot + 1).toLowerCase() : 'bin';
  const stem = dot > 0 ? originalName.slice(0, dot) : originalName;
  const clean = (s: string) => s.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');

  const date = f.date && /^\d{4}-\d{2}-\d{2}$/.test(f.date) ? f.date : 'undated';
  const vendor = (f.vendor && clean(f.vendor)) || 'unknown';
  if (f.total == null) return `${date}_${vendor}_${clean(stem) || 'scan'}.${ext}`;
  const cur = f.currency && f.currency !== 'TTD' ? f.currency : '';
  return `${date}_${vendor}_${cur}${f.total.toFixed(2)}.${ext}`;
}

/** Filed\<name>\2026\11\<file>, or Filed\<name>\Undated\<file>. Never overwrites. */
function filedPath(cfg: Config, folder: InboxFolder, docDate: string | null, fileName: string): string {
  const m = docDate?.match(/^(\d{4})-(\d{2})-\d{2}$/);
  const dir = m
    ? path.join(cfg.filing_root, 'Filed', folder.name, m[1], m[2])
    : path.join(cfg.filing_root, 'Filed', folder.name, 'Undated');
  return uniquePath(path.join(dir, fileName));
}

function uniquePath(p: string): string {
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(p);
  const base = p.slice(0, p.length - ext.length);
  for (let i = 2; ; i++) {
    const candidate = `${base}_${i}${ext}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
}

function moveFile(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try { fs.renameSync(src, dest); }
  catch (e) {
    // Different drive (e.g. inbox on a USB stick) — rename can't cross volumes.
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
    fs.copyFileSync(src, dest);
    fs.unlinkSync(src);
  }
}

function moveToFailed(filePath: string, message: string): void {
  const dest = uniquePath(path.join(path.dirname(filePath), '_failed', path.basename(filePath)));
  moveFile(filePath, dest);
  fs.writeFileSync(dest + '.error', `${new Date().toISOString()}\n${message}\n`);
}

const MIME: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.heic': 'image/heic', '.heif': 'image/heif', '.pdf': 'application/pdf',
};

function listScans(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(n => MIME[path.extname(n).toLowerCase()] && !n.startsWith('~$'))
    .map(n => path.join(dir, n))
    .filter(p => fs.statSync(p).isFile())
    .sort();
}

/** Network trouble → leave the file in the inbox and try again next run. */
class RetryLater extends Error {}

// ── Auth ──────────────────────────────────────────────────────────────────────

let tokenCache: { token: string; expiresAt: number } | null = null;

async function getToken(): Promise<string> {
  const now = Date.now();
  if (tokenCache && tokenCache.expiresAt > now + 30_000) return tokenCache.token;
  if (!KC_USERNAME || !KC_PASSWORD) {
    throw new RetryLater('KC_USERNAME / KC_PASSWORD not set — add them to .env.paper-inbox (or set KC_PASSWORD for this window).');
  }
  const body = new URLSearchParams({
    grant_type: 'password', client_id: KC_CLIENT, client_secret: KC_SECRET,
    username: KC_USERNAME, password: KC_PASSWORD,
  });
  let res: Response;
  try {
    res = await fetch(`${KC_URL}/realms/${KC_REALM}/protocol/openid-connect/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(),
    });
  } catch (e) { throw new RetryLater(`Sign-in server unreachable: ${(e as Error).message}`); }
  // A sign-in problem is about the setup, not the scan — never move scans to _failed for it.
  if (!res.ok) throw new RetryLater(`Sign-in failed (HTTP ${res.status}) — check KC_USERNAME / KC_PASSWORD / KC_SECRET.`);
  const data = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache = { token: data.access_token, expiresAt: now + data.expires_in * 1000 };
  return tokenCache.token;
}

// ── "jag" mode ────────────────────────────────────────────────────────────────

interface InboxItem {
  id: string; read_status: string; vendor: string | null; total: number | null; currency: string | null;
  doc_date: string | null; suggested_filename: string;
}

async function sendToJag(filePath: string, folder: InboxFolder): Promise<{ duplicate: boolean; item: InboxItem }> {
  const buf = fs.readFileSync(filePath);
  const mime = MIME[path.extname(filePath).toLowerCase()];
  const form = new FormData();
  form.append('file', new Blob([buf], { type: mime }), path.basename(filePath));
  form.append('source', 'WATCHER');
  if (folder.entity_id) form.append('suggested_entity_id', folder.entity_id);

  const token = await getToken();
  let res: Response;
  try {
    res = await fetch(`${API_URL}/api/v1/finance/paper-inbox`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form,
      signal: AbortSignal.timeout(120_000),
    });
  } catch (e) { throw new RetryLater(`JAG unreachable: ${(e as Error).message}`); }
  if (res.status >= 500 || res.status === 429) throw new RetryLater(`JAG busy (HTTP ${res.status})`);
  if (!res.ok) throw new Error(`JAG refused the file: HTTP ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { data: { duplicate: boolean; item: InboxItem } };
  return body.data;
}

// ── "local" mode (Ollama, never leaves the PC) ───────────────────────────────

interface LocalRead {
  vendor: string | null; total: number | null; currency: string | null; date: string | null;
  summary: string | null; category: string | null; confidence: string | null;
}

const LOCAL_PROMPT = `This is a receipt, bill, invoice or letter, most likely from Trinidad & Tobago.
Return ONLY a JSON object with these keys:
  vendor     short business or sender name, or null
  total      final amount paid or due as a plain number, or null
  currency   ISO code; use "TTD" when it shows "$" or "TT$" and nothing says otherwise
  date       the document date as YYYY-MM-DD (Trinidad prints DD/MM/YYYY), or null
  summary    2-6 words saying what it is, e.g. "Electricity bill", "Pharmacy"
  category   one of GROCERIES, DINING, FUEL, UTILITIES, MAINTENANCE, MEDICAL, TRANSPORT, INSURANCE,
             EDUCATION, SUBSCRIPTIONS, CLOTHING, CHARITY, TAX_PAYMENT, CORRESPONDENCE, OTHER
  confidence "HIGH", "MEDIUM" or "LOW"`;

function parseLocal(raw: string): LocalRead {
  let o: Record<string, unknown> = {};
  try {
    const s = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '');
    const start = s.indexOf('{'); const end = s.lastIndexOf('}');
    o = JSON.parse(start >= 0 && end > start ? s.slice(start, end + 1) : s) as Record<string, unknown>;
  } catch { /* unreadable answer → all nulls, still filed */ }
  const str = (v: unknown, max = 120) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const num = typeof o['total'] === 'number' ? o['total'] : parseFloat(String(o['total'] ?? '').replace(/[^0-9.]/g, ''));
  const date = str(o['date']);
  const cur = str(o['currency'])?.toUpperCase() ?? null;
  return {
    vendor: str(o['vendor']),
    total: Number.isFinite(num) && num > 0 ? Math.round(num * 100) / 100 : null,
    currency: cur && /^[A-Z]{3}$/.test(cur) ? cur : null,
    date: date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
    summary: str(o['summary']),
    category: str(o['category'], 40),
    confidence: confidenceOf(o['confidence']),
  };
}

/** Small local models sometimes answer 95 or 0.9 instead of "HIGH". */
function confidenceOf(v: unknown): string | null {
  if (typeof v === 'string') {
    const u = v.trim().toUpperCase();
    if (u === 'HIGH' || u === 'MEDIUM' || u === 'LOW') return u;
    v = parseFloat(u);
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  const pct = v <= 1 ? v * 100 : v;
  return pct >= 80 ? 'HIGH' : pct >= 50 ? 'MEDIUM' : 'LOW';
}

async function ollamaChat(model: string, content: string, images?: string[]): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model, stream: false, format: 'json', options: { temperature: 0.1 },
        messages: [{ role: 'user', content, ...(images ? { images } : {}) }],
      }),
      signal: AbortSignal.timeout(300_000),
    });
  } catch (e) { throw new RetryLater(`Ollama unreachable at ${OLLAMA_URL} — is it running? (${(e as Error).message})`); }
  if (res.status === 404) throw new RetryLater(`Ollama has no model "${model}" — run: ollama pull ${model}`);
  if (!res.ok) throw new RetryLater(`Ollama HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { message?: { content?: string }; error?: string };
  if (process.env['DEBUG']) console.log(`     [debug] ${model} answered: ${JSON.stringify(body).slice(0, 600)}`);
  // An error is not "unreadable paper" — never file a scan on the strength of one.
  if (body.error || typeof body.message?.content !== 'string') {
    throw new RetryLater(`Ollama at ${OLLAMA_URL} did not answer properly: ${body.error ?? 'no message'} — is OLLAMA_URL right?`);
  }
  return body.message.content;
}

const enoughText = (t: string) => (t.match(/[a-zA-Z0-9]{3,}/g) ?? []).join('').length >= 30;

/** Windows' built-in OCR (win-ocr.ps1). null when unavailable or nothing was read. */
function windowsOcr(filePath: string): string | null {
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(HERE, 'win-ocr.ps1'), '-Path', filePath,
    ], { encoding: 'utf8', timeout: 60_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const text = out.trim();
    return enoughText(text) ? text : null;
  } catch { return null; }
}

/**
 * A small local model can invent a total. Keep the total (and date) only if the
 * document's own text shows it; otherwise drop it from the file name and mark LOW.
 */
function checkAgainstText(r: LocalRead, text: string): LocalRead {
  const flat = text.replace(/,/g, '');
  const totalOk = r.total == null || flat.includes(r.total.toFixed(2)) || flat.includes(String(r.total));
  const y = r.date?.slice(0, 4);
  const dateOk = r.date == null || (!!y && (text.includes(y) || text.includes(`/${y.slice(2)}`) || text.includes(`-${y.slice(2)}`)));
  if (totalOk && dateOk) return r;
  return { ...r, total: totalOk ? r.total : null, date: dateOk ? r.date : null, confidence: 'LOW' };
}

async function readText(text: string): Promise<LocalRead> {
  const r = parseLocal(await ollamaChat(TEXT_MODEL, `${LOCAL_PROMPT}\n\n---TEXT READ FROM THE DOCUMENT---\n${text.slice(0, 12_000)}`));
  return checkAgainstText(r, text);
}

async function readLocally(filePath: string): Promise<LocalRead> {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.pdf') {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require('pdf-parse');
    const fn = (typeof mod === 'function' ? mod : mod?.default) as (b: Buffer) => Promise<{ text: string }>;
    const text = (await fn(fs.readFileSync(filePath))).text.trim();
    // Scanned PDF with no text layer: filed unread (scan personal papers as JPG instead).
    return enoughText(text) ? readText(text) : parseLocal('');
  }
  // Photos: Windows OCR reads the print (accurate, <1 s), the text model picks the fields.
  const text = windowsOcr(filePath);
  if (text) return readText(text);
  // No OCR (or HEIC Windows can't decode): fall back to the vision model, but never trust
  // its total for the file name — there is no text to check it against.
  if (ext === '.heic' || ext === '.heif') return parseLocal('');
  const r = parseLocal(await ollamaChat(VISION_MODEL, LOCAL_PROMPT, [fs.readFileSync(filePath).toString('base64')]));
  return { ...r, total: null, confidence: 'LOW' };
}

const CSV_HEADER = 'filed_on,doc_date,vendor,total,currency,category,summary,confidence,file\n';
const csvCell = (v: unknown) => {
  const s = v == null ? '' : String(v);
  // Leading = + - @ would run as a formula when the register is opened in Excel.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

function appendRegister(cfg: Config, folder: InboxFolder, r: LocalRead, filed: string): void {
  const file = path.join(cfg.filing_root, 'Filed', folder.name, 'register.csv');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, '﻿' + CSV_HEADER); // BOM → Excel reads UTF-8
  const today = new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, local time
  const rel = path.relative(path.dirname(file), filed);
  fs.appendFileSync(file, [today, r.date, r.vendor, r.total?.toFixed(2), r.currency, r.category, r.summary, r.confidence, rel]
    .map(csvCell).join(',') + '\n');
}

// ── Per-file ──────────────────────────────────────────────────────────────────

type Outcome = 'filed' | 'duplicate' | 'failed' | 'later';

async function processFile(cfg: Config, folder: InboxFolder, filePath: string): Promise<Outcome> {
  const name = path.basename(filePath);
  try {
    if (folder.mode === 'jag') {
      if (DRY_RUN) { console.log(`     DRY RUN — would send ${name} to JAG`); return 'filed'; }
      const { duplicate, item } = await sendToJag(filePath, folder);
      if (duplicate) {
        const dest = uniquePath(path.join(cfg.filing_root, 'Filed', folder.name, '_duplicates', name));
        moveFile(filePath, dest);
        console.log(`  =  ${name}  already in JAG → ${path.relative(cfg.filing_root, dest)}`);
        return 'duplicate';
      }
      const dest = filedPath(cfg, folder, item.doc_date, item.suggested_filename);
      moveFile(filePath, dest);
      const what = [item.vendor, item.total != null ? item.total.toFixed(2) : null].filter(Boolean).join(' ');
      console.log(`  ✓  ${name}  → JAG (${item.read_status}${what ? `: ${what}` : ''}) · ${path.relative(cfg.filing_root, dest)}`);
      return 'filed';
    }

    const r = await readLocally(filePath);
    const dest = filedPath(cfg, folder, r.date, archiveFileName(r, name));
    if (DRY_RUN) { console.log(`     DRY RUN — ${name} would be filed as ${path.relative(cfg.filing_root, dest)}`); return 'filed'; }
    moveFile(filePath, dest);
    appendRegister(cfg, folder, r, dest);
    console.log(`  ✓  ${name}  → ${path.relative(cfg.filing_root, dest)}${r.total == null ? '  (not read — check it)' : ''}`);
    return 'filed';
  } catch (e) {
    if (e instanceof RetryLater) {
      console.log(`  …  ${name}  left in the inbox: ${e.message}`);
      return 'later';
    }
    console.error(`  ✗  ${name}  ${(e as Error).message}`);
    if (!DRY_RUN) moveToFailed(filePath, (e as Error).message);
    return 'failed';
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log(`\nJAG Paper Inbox  ${new Date().toLocaleString()}${DRY_RUN ? '  (DRY RUN — nothing is moved or sent)' : ''}`);
  const cfg = loadConfig();
  const totals: Record<Outcome, number> = { filed: 0, duplicate: 0, failed: 0, later: 0 };

  for (const folder of cfg.folders) {
    fs.mkdirSync(folder.path, { recursive: true }); // first run creates the inbox folders
    const files = listScans(folder.path);
    console.log(`\n[${folder.name}]  ${files.length ? `${files.length} scan(s)` : 'empty'}${folder.mode === 'local' ? '  — stays on this PC' : ''}`);
    let stopFolder = false;
    for (const f of files) {
      if (stopFolder) { totals.later++; continue; }
      const outcome = await processFile(cfg, folder, f);
      totals[outcome]++;
      // If the server/Ollama is down, the rest of this folder will fail the same way.
      if (outcome === 'later') stopFolder = true;
    }
  }

  console.log(`\nDone — filed ${totals.filed}, already had ${totals.duplicate}, failed ${totals.failed}, left for next run ${totals.later}.`);
  if (totals.failed) console.log(`Failed scans are in each inbox's _failed folder with a .error note.`);
}

main().catch(e => { console.error('Fatal:', (e as Error).message); process.exit(1); });
