/**
 * AI Study Forge — Cloudflare Worker (Gemini proxy + OpenRouter fallback)
 *
 * Written for AI Study Forge only. Do NOT copy the AI Biz Tools worker here:
 * that was the original bug (wrong origins, wrong service name, dead models).
 *
 * Providers (2026-12-14 key rotation + Groq/Cerebras fallbacks;
 * unset secrets are skipped gracefully):
 *   1. Gemini GEMINI_API_KEY, then optional GEMINI_API_KEY_2 — model
 *      chain tried in order under each key
 *   2. Groq (GROQ_API_KEY) — openai/gpt-oss-120b
 *      (llama-3.3-70b-versatile was retired on Groq free tier 2026-08-16)
 *   3. Cerebras (CEREBRAS_API_KEY) — llama-3.3-70b
 *   4. OpenRouter free models (OPENROUTER_API_KEY) — fallback chain
 *   Falls through on 429/5xx/timeout/empty text.
 *
 * Tools POST JSON: { prompt, systemPrompt?, model? }
 * Response:        { text, model, finishReason, provider }
 *
 * Deploy: paste into the Cloudflare dashboard editor for worker
 * "ai-study-forge", or `wrangler deploy`. Secrets via dashboard or:
 *   wrangler secret put GEMINI_API_KEY
 *   wrangler secret put GEMINI_API_KEY_2   (optional)
 *   wrangler secret put GROQ_API_KEY       (optional)
 *   wrangler secret put CEREBRAS_API_KEY   (optional)
 *   wrangler secret put OPENROUTER_API_KEY
 *   (PIXABAY_API_KEY for /media is unchanged.)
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

// Groq / Cerebras (OpenAI-compatible). Second model tried only on 404
// (model retired/renamed), which fails fast and costs no real time.
const GROQ_MODELS     = ["openai/gpt-oss-120b", "openai/gpt-oss-20b"];
const CEREBRAS_MODELS = ["llama-3.3-70b", "llama3.3-70b"];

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

// Generic OpenAI-compatible caller (Groq, Cerebras). 20s timeout: both
// providers are fast; a slow answer here means fall through, not wait.
async function callOpenAICompat(url, apiKey, model, prompt, systemPrompt) {
  const messages = [];
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt.slice(0, 2000) });
  messages.push({ role: "user", content: prompt });
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages, temperature: 0.7, max_tokens: 4096 }),
      signal: controller.signal
    });
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content || "";
    if (!text) return { ok: false, status: 502 };
    return { ok: true, text, model: data?.model || model, finishReason: data?.choices?.[0]?.finish_reason || "stop" };
  } catch (e) {
    return { ok: false, status: e.name === "AbortError" ? 504 : 502 };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function handleMedia(request, env, origin) {
  // GET /media?topic=<topic>&subject=<subject> — real photos & videos for study topics.
  // (The legacy q= parameter still works.) Primary: Pixabay (free PIXABAY_API_KEY
  // secret). Fallback: Openverse (no key needed, photos only). Pixabay search matches
  // loosely, so hits whose tags share no keyword with the topic are dropped, and the
  // topic is searched on its own first — adding the subject floods the results with
  // generic subject images. Results carry no outbound links: the page shows the
  // photos inline and clicking them goes nowhere.
  const url = new URL(request.url);
  const legacyQ = (url.searchParams.get("q") || "").trim();
  const topic = (url.searchParams.get("topic") || legacyQ).trim().slice(0, 100);
  const subject = (url.searchParams.get("subject") || "").trim().slice(0, 40);
  if (topic.length < 3) return jsonError("Missing or too-short query", 400, origin);

  const stop = new Set(["the", "and", "for", "with", "from", "introduction", "overview", "basic", "basics", "part", "chapter", "lesson", "study", "notes"]);
  const keywords = topic.toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/\s+/).filter(x => x.length >= 4 && !stop.has(x));
  const onTopic = (haystack) => {
    if (!keywords.length) return true;
    const t = (haystack || "").toLowerCase();
    return keywords.some(k => t.includes(k));
  };
  const CATEGORY = { "biology": "science", "chemistry": "science", "physics": "science", "science": "science", "general science": "science", "health": "health", "geography": "places", "computer science": "computer", "business": "business", "business studies": "business" };
  const category = CATEGORY[subject.toLowerCase()] || "";

  try {
    if (env.PIXABAY_API_KEY) {
      const key = env.PIXABAY_API_KEY;
      const catParam = category ? `&category=${category}` : "";
      const search = async (query) => {
        const [photosRes, videosRes] = await Promise.all([
          fetch(`https://pixabay.com/api/?key=${key}&q=${encodeURIComponent(query)}&image_type=photo&per_page=12&safesearch=true${catParam}`),
          fetch(`https://pixabay.com/api/videos/?key=${key}&q=${encodeURIComponent(query)}&per_page=6&safesearch=true`)
        ]);
        const photosData = photosRes.ok ? await photosRes.json() : {};
        const videosData = videosRes.ok ? await videosRes.json() : {};
        const photos = (photosData.hits || []).map(h => ({
          src: h.largeImageURL || h.webformatURL || "",
          alt: h.tags || topic
        })).filter(x => x.src && onTopic(x.alt));
        const videos = (videosData.hits || []).map(h => {
          const v = h.videos || {};
          const file = v.large || v.medium || v.small || {};
          return { src: file.url || "", poster: "", hay: h.tags || "" };
        }).filter(x => x.src && onTopic(x.hay)).map(x => ({ src: x.src, poster: x.poster }));
        return { photos, videos };
      };
      let { photos, videos } = await search(topic);
      if (photos.length < 3 && subject) {
        const more = await search(topic + " " + subject);
        photos = photos.concat(more.photos.filter(p => !photos.some(x => x.src === p.src)));
        videos = videos.concat(more.videos.filter(v => !videos.some(x => x.src === v.src)));
      }
      photos = photos.slice(0, 6);
      videos = videos.slice(0, 3);
      if (photos.length || videos.length) return jsonResponse({ photos, videos }, 200, origin);
    }
    // Keyless fallback: Openverse (Creative Commons images), same on-topic filter
    const ovRes = await fetch(`https://api.openverse.org/v1/images/?q=${encodeURIComponent(topic)}&page_size=12&license_type=all&filter_dead=false`);
    const ovData = ovRes.ok ? await ovRes.json() : {};
    const photos = (ovData.results || []).map(r => {
      const tagNames = (r.tags || []).map(t => t.name || "").join(" ");
      return { src: r.url || "", alt: r.title || topic, hay: (r.title || "") + " " + tagNames };
    }).filter(x => x.src && onTopic(x.hay)).map(x => ({ src: x.src, alt: x.alt })).slice(0, 6);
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
        geminiKey2Configured: !!env.GEMINI_API_KEY_2,
        groqConfigured: !!env.GROQ_API_KEY,
        cerebrasConfigured: !!env.CEREBRAS_API_KEY,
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

    if (!env.GEMINI_API_KEY && !env.GEMINI_API_KEY_2 && !env.GROQ_API_KEY && !env.CEREBRAS_API_KEY && !env.OPENROUTER_API_KEY) {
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

    // 1) Gemini chain, rotating keys (GEMINI_API_KEY_2 optional/unset-safe).
    //    A page may request a model, but only current ones are honoured —
    //    dead model names fall back to the default chain (pin behaviour
    //    unchanged; the pinned model is tried first under each key).
    {
      const requested = (typeof body.model === "string" && GEMINI_MODELS.includes(body.model))
        ? body.model
        : null;
      const chain = requested ? [requested, ...GEMINI_MODELS.filter(m => m !== requested)] : GEMINI_MODELS;
      let badRequest = false;
      for (const key of [env.GEMINI_API_KEY, env.GEMINI_API_KEY_2]) {
        if (!key || badRequest) continue;
        for (const model of chain) {
          const r = await callGemini(key, model, safePrompt, safeSystem);
          if (r.ok) {
            return jsonResponse(
              { text: r.text, model: r.model, finishReason: r.finishReason, provider: "gemini" },
              200, origin
            );
          }
          // 400 usually means a bad request, not a busy provider — stop
          // trying Gemini (both keys/models), but still fall through to
          // the other providers, exactly as before.
          if (r.status === 400) { badRequest = true; break; }
        }
      }
    }

    // 2) Groq fallback
    if (env.GROQ_API_KEY) {
      for (const model of GROQ_MODELS) {
        const r = await callOpenAICompat("https://api.groq.com/openai/v1/chat/completions",
          env.GROQ_API_KEY, model, safePrompt, safeSystem);
        if (r.ok) {
          return jsonResponse(
            { text: r.text, model: r.model, finishReason: r.finishReason, provider: "groq" },
            200, origin
          );
        }
        if (r.status !== 404) break; // only a retired/renamed model earns the second try
      }
    }

    // 3) Cerebras fallback
    if (env.CEREBRAS_API_KEY) {
      for (const model of CEREBRAS_MODELS) {
        const r = await callOpenAICompat("https://api.cerebras.ai/v1/chat/completions",
          env.CEREBRAS_API_KEY, model, safePrompt, safeSystem);
        if (r.ok) {
          return jsonResponse(
            { text: r.text, model: r.model, finishReason: r.finishReason, provider: "cerebras" },
            200, origin
          );
        }
        if (r.status !== 404) break;
      }
    }

    // 4) OpenRouter free-model fallback chain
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
