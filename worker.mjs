const PARTNER_PREFIX = '/api/inherwords/partner/';
const THOUGHT_PATH = '/api/inherwords/thought';
const GUIDE_PATH = '/api/inherwords/guide';
const AI_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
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
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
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

function sanitizeCopy(value, maxLen = 220) {
  return String(value || '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[\u2013\u2014]/g, ' - ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function extractJsonObject(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  const txt = String(raw).trim();
  const start = txt.indexOf('{');
  const end = txt.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(txt.slice(start, end + 1));
  } catch {
    return null;
  }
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
      clean[key] = sanitizeCopy(val, 280);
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

async function handleThoughtApi(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405);
  }
  let body = {};
  try {
    body = JSON.parse((await request.text()) || '{}');
  } catch {
    body = {};
  }
  const phase = sanitizeCopy(body.phase || 'flexible', 32);
  const energy = sanitizeCopy(body.energy || 'steady', 24);
  const focusChapter = sanitizeCopy(body.focusChapter || 'daily calm', 60);

  const fallback = {
    thought: 'You do not have to solve the whole month today; one calm step is enough.',
    microAction: 'Drop your shoulders, drink a glass of water, and pick one tiny next move.',
    source: 'curated',
  };

  if (!env.AI) return jsonResponse(fallback, 200);

  try {
    const aiRes = await env.AI.run(AI_MODEL, {
      messages: [
        {
          role: 'system',
          content:
            'You are Herld, a warm, grounded women\'s daily life guide. Reply ONLY with valid JSON: {"thought":"...","microAction":"..."}. Rules: no emojis, no em-dashes, no clinical jargon, thought <= 18 words, microAction <= 14 words, practical and comforting.',
        },
        {
          role: 'user',
          content: `Create one fresh mindful thought of the day for a woman in ${phase} phase, ${energy} energy, focusing on ${focusChapter}.`,
        },
      ],
      max_tokens: 140,
      temperature: 0.75,
    });
    const obj = extractJsonObject(aiRes?.response ?? aiRes);
    const thought = sanitizeCopy(obj?.thought || '', 160);
    const microAction = sanitizeCopy(obj?.microAction || '', 130);
    if (thought.length >= 12 && microAction.length >= 8) {
      return jsonResponse({ thought, microAction, source: 'ai' }, 200);
    }
  } catch {
    // Graceful curated fallback
  }
  return jsonResponse(fallback, 200);
}

async function handleGuideApi(request, env) {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405);
  }
  let body = {};
  try {
    body = JSON.parse((await request.text()) || '{}');
  } catch {
    return jsonResponse({ error: 'invalid_json' }, 400);
  }
  const goal = sanitizeCopy(body.goal || '', 220);
  if (goal.length < 3) {
    return jsonResponse({ error: 'goal_required' }, 400);
  }
  const phase = sanitizeCopy(body.phase || 'flexible', 32);
  const energy = sanitizeCopy(body.energy || 'steady', 24);

  const fallback = {
    title: goal.slice(0, 48),
    gentleStart: 'Spend five quiet minutes writing down the smallest first step you can do this week.',
    steps: [
      'Pick one low-pressure place or person connected to this goal.',
      'Send one short message or schedule one 15-minute block on your calendar.',
      'Check in kindly with yourself afterward without judging the outcome.',
    ],
    ifYouHesitate: 'If energy drops, shrink the step to a 2-minute note or a simple voice memo.',
    mindfulAnchor: 'Small, steady steps build a life that feels like mine.',
    source: 'curated',
  };

  if (!env.AI) return jsonResponse(fallback, 200);

  try {
    const aiRes = await env.AI.run(AI_MODEL, {
      messages: [
        {
          role: 'system',
          content:
            'You are Herld, a warm, practical women\'s life guide helping her find a gentle starting point and move through a goal. Reply ONLY with valid JSON: {"title":"<=6 words","gentleStart":"one tiny 5-minute starting step today","steps":["concrete step 1","concrete step 2","concrete step 3"],"ifYouHesitate":"compassionate Plan B if she freezes or gets tired","mindfulAnchor":"grounding line <=14 words"}. Rules: zero emojis, zero em-dashes, no therapy clichés, super concrete and realistic.',
        },
        {
          role: 'user',
          content: `Goal: "${goal}". Current rhythm: ${phase} phase, ${energy} energy.`,
        },
      ],
      max_tokens: 340,
      temperature: 0.6,
    });
    const obj = extractJsonObject(aiRes?.response ?? aiRes);
    const title = sanitizeCopy(obj?.title || goal, 60);
    const gentleStart = sanitizeCopy(obj?.gentleStart || '', 180);
    const steps = Array.isArray(obj?.steps)
      ? obj.steps.map((s) => sanitizeCopy(s, 150)).filter(Boolean).slice(0, 3)
      : [];
    const ifYouHesitate = sanitizeCopy(obj?.ifYouHesitate || '', 170);
    const mindfulAnchor = sanitizeCopy(obj?.mindfulAnchor || '', 120);

    if (gentleStart && steps.length === 3 && ifYouHesitate && mindfulAnchor) {
      return jsonResponse(
        { title, gentleStart, steps, ifYouHesitate, mindfulAnchor, source: 'ai' },
        200
      );
    }
  } catch {
    // Graceful curated fallback
  }
  return jsonResponse(fallback, 200);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === THOUGHT_PATH) {
      return handleThoughtApi(request, env);
    }
    if (url.pathname === GUIDE_PATH) {
      return handleGuideApi(request, env);
    }
    if (url.pathname.startsWith(PARTNER_PREFIX)) {
      const shareId = decodeURIComponent(url.pathname.slice(PARTNER_PREFIX.length)).replace(/\/+$/, '');
      return handlePartnerApi(request, env, shareId);
    }
    return env.ASSETS.fetch(request);
  },
};
