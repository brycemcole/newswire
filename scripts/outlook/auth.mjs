import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const SERVICE = 'com.brycecole.newswire.chatgpt-mac';
const CREDENTIAL_ACCOUNT = 'credential';
const HOST_ACCOUNT = 'host';
const TOKEN_URL = 'https://auth.openai.com/api/accounts/oauth/token';
const AUTHORIZE_URL = 'https://auth.openai.com/api/accounts/authorize';
const RESOURCE = 'https://api.openai.com/v1';

function readKeychain(account) {
  try {
    return execFileSync('security', ['find-generic-password', '-s', SERVICE, '-a', account, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function writeKeychain(account, value) {
  execFileSync('security', ['add-generic-password', '-U', '-s', SERVICE, '-a', account, '-w', value], {
    stdio: 'ignore',
  });
}

function getHostID() {
  const existing = readKeychain(HOST_ACCOUNT);
  if (existing && existing.startsWith('urn:uuid:')) return existing;
  const id = `urn:uuid:${randomUUID().toLowerCase()}`;
  writeKeychain(HOST_ACCOUNT, id);
  return id;
}

export function loadCredential() {
  const raw = readKeychain(CREDENTIAL_ACCOUNT);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveCredential(credential) {
  writeKeychain(CREDENTIAL_ACCOUNT, JSON.stringify(credential));
}

async function tokenRequest(fields) {
  const body = new URLSearchParams(fields).toString();
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = typeof data?.error === 'string' ? data.error : data?.error?.code ?? `HTTP ${response.status}`;
    throw new Error(`OpenAI token request failed: ${code}`);
  }
  return data;
}

export async function getAccessToken({ forceRefresh = false } = {}) {
  const cred = loadCredential();
  if (!cred || (!cred.access_token && !cred.refresh_token)) return null;
  const expiresAt = Number(cred.expires_at ?? 0);
  if (!forceRefresh && cred.access_token && expiresAt - Date.now() > 120_000) {
    return cred.access_token;
  }
  if (!cred.refresh_token || !cred.client_id) return cred.access_token ?? null;
  const tokens = await tokenRequest({
    grant_type: 'refresh_token',
    client_id: cred.client_id,
    refresh_token: cred.refresh_token,
    resource: RESOURCE,
  });
  if (!tokens.access_token) throw new Error('OpenAI refresh did not return an access token');
  const updated = {
    ...cred,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token ?? cred.refresh_token,
    id_token: tokens.id_token ?? cred.id_token,
    expires_at: Date.now() + Number(tokens.expires_in ?? 3600) * 1000,
    scopes: tokens.scope ? String(tokens.scope).split(/\s+/).filter(Boolean) : cred.scopes,
    saved_at: new Date().toISOString(),
  };
  saveCredential(updated);
  return updated.access_token;
}

export async function listModels(token) {
  const response = await fetch(`${RESOURCE}/models`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Models HTTP ${response.status}`);
  const root = await response.json();
  return (root?.models ?? [])
    .filter(m => typeof m?.slug === 'string' && (m.visibility ?? 'list') === 'list')
    .map(m => ({ id: m.slug, name: m.display_name ?? m.slug }));
}

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function startCallbackServer() {
  const tryListen = port => new Promise((resolve, reject) => {
    let finish;
    const callback = new Promise(res => { finish = res; });
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${server.address().port}`);
      if (url.pathname === '/auth/callback') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Signed in to ChatGPT for Newswire Mac Outlook. You can close this tab.');
        finish(url);
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
      }
    });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const bound = server.address().port;
      resolve({ server, redirect: `http://127.0.0.1:${bound}/auth/callback`, callback });
    });
  });
  try {
    return await tryListen(1455);
  } catch {
    return await tryListen(0);
  }
}

export async function signInInteractive() {
  const saved = loadCredential();
  const hostID = getHostID();
  const state = base64url(randomBytes(32));
  const nonce = base64url(randomBytes(32));
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  const { server, redirect, callback } = await startCallbackServer();
  try {
    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set('client_id', saved?.client_id ?? 'dynamic_agent_client');
    url.searchParams.set('ext_agent_host_id', hostID);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('redirect_uri', redirect);
    url.searchParams.set('scope', 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct');
    url.searchParams.set('resource', RESOURCE);
    url.searchParams.set('state', state);
    url.searchParams.set('nonce', nonce);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('code_challenge', challenge);
    if (!saved?.client_id) url.searchParams.set('agent_name_hint', 'Newswire Mac');

    console.log('Opening browser to sign in with ChatGPT…');
    spawn('open', [url.toString()], { stdio: 'ignore', detached: true }).unref();

    const returned = await callback;
    if (returned.searchParams.get('state') !== state) throw new Error('OAuth state mismatch');
    if (returned.searchParams.get('error')) throw new Error(`Sign-in denied: ${returned.searchParams.get('error')}`);
    const code = returned.searchParams.get('code');
    const clientID = saved?.client_id ?? returned.searchParams.get('client_id');
    if (!code || !clientID) throw new Error('Missing authorization code or client_id');

    const tokens = await tokenRequest({
      grant_type: 'authorization_code',
      client_id: clientID,
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
      resource: RESOURCE,
    });
    if (!tokens.access_token) throw new Error('OpenAI did not return an access_token');
    const scopes = String(tokens.scope ?? '').split(/\s+/).filter(Boolean);
    saveCredential({
      client_id: clientID,
      id_token: tokens.id_token ?? null,
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token ?? null,
      expires_at: Date.now() + Number(tokens.expires_in ?? 3600) * 1000,
      scopes,
      saved_at: new Date().toISOString(),
    });
    console.log('Saved ChatGPT Mac credential to macOS Keychain.');
    if (!scopes.includes('chatgpt.tokens.use.direct')) {
      console.warn('Warning: chatgpt.tokens.use.direct scope was not granted.');
    }
  } finally {
    server.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await signInInteractive();
}
