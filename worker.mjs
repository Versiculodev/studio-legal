const PARTNER_PREFIX = '/api/inherwords/partner/';
const SHARE_ID_RE = /^[a-zA-Z0-9_-]{12,48}$/;
const ALLOWED_STRING_KEYS = [
  'ownerName',
  'partnerName',
  'updatedDate',
  'energy',
  'supportCue',
  'cycleComfortCue',
  'todayDinner',
  'dailyManifest',
  'practicalAsk',
  'pinnedWish',
  'partnerNote',
];

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Herld-Write-Key',
    'Cache-Control': 'no-store',
    ...extra,
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders({ 'Content-Type': 'application/json; charset=utf-8' }),
  });
}

async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function sanitizePartnerPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const clean = { v: 1 };
  for (const key of ALLOWED_STRING_KEYS) {
    const val = raw[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      clean[key] = val.trim().slice(0, 280);
    }
  }
  if (!clean.updatedDate) {
    clean.updatedDate = new Date().toISOString().slice(0, 10);
  }
  return clean;
}

async function handlePartnerApi(request, env, shareId) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (!SHARE_ID_RE.test(shareId)) {
    return jsonResponse({ error: 'invalid_share_id' }, 400);
  }
  if (!env.HERLD_PARTNER_KV) {
    return jsonResponse({ error: 'storage_unavailable' }, 503);
  }

  const kvKey = `partner:${shareId}`;

  if (request.method === 'GET') {
    const stored = await env.HERLD_PARTNER_KV.get(kvKey, 'json');
    if (!stored || !stored.payload) {
      return jsonResponse({ error: 'paused_or_not_found' }, 404);
    }
    return jsonResponse(stored.payload, 200);
  }

  const writeKey = (request.headers.get('X-Herld-Write-Key') || '').trim();
  if (writeKey.length < 16) {
    return jsonResponse({ error: 'missing_write_key' }, 401);
  }
  const keyHash = await sha256Hex(writeKey);
  const existing = await env.HERLD_PARTNER_KV.get(kvKey, 'json');
  if (existing && existing.keyHash && existing.keyHash !== keyHash) {
    return jsonResponse({ error: 'forbidden' }, 403);
  }

  if (request.method === 'DELETE') {
    await env.HERLD_PARTNER_KV.delete(kvKey);
    return jsonResponse({ ok: true, deleted: true }, 200);
  }

  if (request.method === 'PUT') {
    const text = await request.text();
    if (text.length > 4096) {
      return jsonResponse({ error: 'payload_too_large' }, 413);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return jsonResponse({ error: 'invalid_json' }, 400);
    }
    const payload = sanitizePartnerPayload(parsed);
    if (!payload) {
      return jsonResponse({ error: 'invalid_payload' }, 400);
    }
    await env.HERLD_PARTNER_KV.put(
      kvKey,
      JSON.stringify({ keyHash, payload, savedAt: new Date().toISOString() }),
      { expirationTtl: 7776000 }
    );
    return jsonResponse({ ok: true, updatedDate: payload.updatedDate }, 200);
  }

  return jsonResponse({ error: 'method_not_allowed' }, 405);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith(PARTNER_PREFIX)) {
      const shareId = decodeURIComponent(url.pathname.slice(PARTNER_PREFIX.length)).replace(/\/+$/, '');
      return handlePartnerApi(request, env, shareId);
    }
    return env.ASSETS.fetch(request);
  },
};
