/**
 * AI Study Forge — Cloudflare Worker (Gemini proxy + OpenRouter fallback)
 *
 * Written for AI Study Forge only. Do NOT copy the AI Biz Tools worker here:
 * that was the original bug (wrong origins, wrong service name, dead models).
 *
 * Providers:
 *   1. Gemini (GEMINI_API_KEY secret) — model chain tried in order
 *   2. OpenRouter free models (OPENROUTER_API_KEY secret) — fallback chain
 *
 * Tools POST JSON: { prompt, systemPrompt?, model? }
 * Response:        { text, model, finishReason, provider }
 *
 * Deploy: paste into the Cloudflare dashboard editor for worker
 * "ai-study-forge", or `wrangler deploy`. Secrets via dashboard or:
 *   wrangler secret put GEMINI_API_KEY
 *   wrangler secret put OPENROUTER_API_KEY
 */

const ALLOWED_ORIGINS = [
  "https://aibiztools.netlify.app", "https://ai-study-forge.pages.dev",
  "https://arslan9zaki.github.io",
  "http://localhost:3000",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
  "http://localhost:8000"
];

// Gemini chain — current models only (gemini-2.0 / 1.5 series were shut
// down by Google on 2026-06-01 and must never be used again).
const GEMINI_MODELS = ["gemini-3.6-flash", "gemini-2.5-flash"];
const DEFAULT_MODEL = GEMINI_MODELS[0];

// OpenRouter free-model fallback chain (tried in order on 429/404/503)
const OPENROUTER_MODELS = [
  "openrouter/free",
  "meta-llama/llama-3.3-70b-instruct:free",
  "google/gemini-2.0-flash-exp:free"
];

// Simple in-memory rate limiter: max 20 requests per IP per minute
const rateLimitMap = new Map();
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60 * 1000;

function isRateLimited(ip) {
  const now = Date.now();
  const entry = rateLimitMap.get(ip) || { count: 0, start: now };
  if (now - entry.start > RATE_WINDOW_MS) {
    rateLimitMap.set(ip, { count: 1, start: now });
    return false;
  }
  if (entry.count >= RATE_LIMIT) return true;
  entry.count++;
  rateLimitMap.set(ip, entry);
  return false;
}

function getAllowedOrigin(request) {
  const origin = request.headers.get("Origin") || "";
  if (ALLOWED_ORIGINS.includes(origin)) return origin;
  if (origin.startsWith("https://arslan9zaki.github.io")) return origin;
  return null;
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400"
  };
}

function jsonResponse(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(origin) }
  });
}

function jsonError(message, status, origin) {
  return jsonResponse({ error: message }, status, origin);
}

async function callGemini(apiKey, model, prompt, systemPrompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const body = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: { temperature: 0.7, maxOutputTokens: 4096, topP: 0.95 }
  };
  if (systemPrompt) {
    body.systemInstruction = { parts: [{ text: systemPrompt.slice(0, 2000) }] };
  }
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 45000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("") || "";
    if (!text) return { ok: false, status: 502 };
    return {
      ok: true,
      text,
      model,
      finishReason: data?.candidates?.[0]?.finishReason || "STOP"
    };
  } catch (e) {
    return { ok: false, status: e.name === "AbortError" ? 504 : 502 };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function callOpenRouter(apiKey, model, prompt, systemPrompt) {
  const messages = [];
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt.slice(0, 2000) });
  messages.push({ role: "user", content: prompt });
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 45000);
  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
        "HTTP-Referer": "https://aibiztools.netlify.app",
        "X-Title": "AI Study Forge"
      },
      body: JSON.stringify({ model, messages, temperature: 0.7, max_tokens: 4096 }),
      signal: controller.signal
    });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content || "";
    if (!text) return { ok: false, status: 502 };
    return {
      ok: true,
      text,
      model: data?.model || model,
      finishReason: data?.choices?.[0]?.finish_reason || "stop"
    };
  } catch (e) {
    return { ok: false, status: e.name === "AbortError" ? 504 : 502 };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function handleMedia(request, env, origin) {
  // GET /media?q=<topic> — real photos & videos for study topics.
  // Primary: Pixabay (free PIXABAY_API_KEY secret from pixabay.com/api,
  // photos + videos). Fallback: Openverse (no key needed, photos only).
  // Keys never reach the browser; results are trimmed to what the page renders.
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
  if (q.length < 3) return jsonError("Missing or too-short query", 400, origin);
  try {
    if (env.PIXABAY_API_KEY) {
      const key = env.PIXABAY_API_KEY;
      const [photosRes, videosRes] = await Promise.all([
        fetch(`https://pixabay.com/api/?key=${key}&q=${encodeURIComponent(q)}&image_type=photo&per_page=6&safesearch=true`),
        fetch(`https://pixabay.com/api/videos/?key=${key}&q=${encodeURIComponent(q)}&per_page=3&safesearch=true`)
      ]);
      const photosData = photosRes.ok ? await photosRes.json() : {};
      const videosData = videosRes.ok ? await videosRes.json() : {};
      const photos = (photosData.hits || []).map(h => ({
        src: h.largeImageURL || h.webformatURL || "",
        alt: h.tags || q,
        link: h.pageURL || ""
      })).filter(x => x.src);
      const videos = (videosData.hits || []).map(h => {
        const v = h.videos || {};
        const file = v.large || v.medium || v.small || {};
        return { src: file.url || "", poster: "", link: h.pageURL || "" };
      }).filter(x => x.src);
      if (photos.length || videos.length) return jsonResponse({ photos, videos }, 200, origin);
    }
    // Keyless fallback: Openverse (Creative Commons images)
    const ovRes = await fetch(`https://api.openverse.org/v1/images/?q=${encodeURIComponent(q)}&page_size=6&license_type=all&filter_dead=false`);
    const ovData = ovRes.ok ? await ovRes.json() : {};
    const photos = (ovData.results || []).map(r => ({
      src: r.url || "",
      alt: r.title || q,
      link: r.foreign_landing_url || ""
    })).filter(x => x.src);
    return jsonResponse({ photos, videos: [] }, 200, origin);
  } catch (e) {
    return jsonError("Media lookup failed", 502, origin);
  }
}

export default {
  async fetch(request, env) {
    const origin = getAllowedOrigin(request);

    // CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    // Block unknown origins
    if (!origin) {
      return jsonError("Origin not allowed", 403, null);
    }

    // Media search (Pexels photos/videos) for the Visual Learning tools
    if (request.method === "GET" && new URL(request.url).pathname === "/media") {
      return handleMedia(request, env, origin);
    }

    // Health check (never exposes key values, only whether they are set)
    if (request.method === "GET") {
      return jsonResponse({
        status: "ok",
        service: "ai-study-forge",
        version: "3.0",
        geminiConfigured: !!env.GEMINI_API_KEY,
        openrouterConfigured: !!env.OPENROUTER_API_KEY,
        mediaConfigured: !!env.PIXABAY_API_KEY,
        models: GEMINI_MODELS
      }, 200, origin);
    }

    if (request.method !== "POST") {
      return jsonError("Method not allowed", 405, origin);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (isRateLimited(ip)) {
      return jsonError("Too many requests. Please wait a moment and try again.", 429, origin);
    }

    if (!env.GEMINI_API_KEY && !env.OPENROUTER_API_KEY) {
      return jsonError("Server configuration error: API key not set. Contact the site admin.", 500, origin);
    }

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return jsonError("Invalid JSON body", 400, origin);
    }

    const { prompt, systemPrompt } = body;
    if (!prompt || typeof prompt !== "string" || prompt.trim().length < 3) {
      return jsonError("Missing or too-short prompt", 400, origin);
    }
    const safePrompt = prompt.trim().slice(0, 12000);
    const safeSystem = (systemPrompt && typeof systemPrompt === "string") ? systemPrompt : null;

    // 1) Gemini chain. A page may request a model, but only current ones are
    //    honoured — dead model names fall back to the default chain.
    if (env.GEMINI_API_KEY) {
      const requested = (typeof body.model === "string" && GEMINI_MODELS.includes(body.model))
        ? body.model
        : null;
      const chain = requested ? [requested, ...GEMINI_MODELS.filter(m => m !== requested)] : GEMINI_MODELS;
      for (const model of chain) {
        const r = await callGemini(env.GEMINI_API_KEY, model, safePrompt, safeSystem);
        if (r.ok) {
          return jsonResponse(
            { text: r.text, model: r.model, finishReason: r.finishReason, provider: "gemini" },
            200, origin
          );
        }
        // 400 usually means a bad request, not a busy provider — stop early.
        if (r.status === 400) break;
      }
    }

    // 2) OpenRouter free-model fallback chain
    if (env.OPENROUTER_API_KEY) {
      for (const model of OPENROUTER_MODELS) {
        const r = await callOpenRouter(env.OPENROUTER_API_KEY, model, safePrompt, safeSystem);
        if (r.ok) {
          return jsonResponse(
            { text: r.text, model: r.model, finishReason: r.finishReason, provider: "openrouter" },
            200, origin
          );
        }
      }
    }

    return jsonError("All AI providers are busy. Please try again in 30 seconds.", 429, origin);
  }
};
