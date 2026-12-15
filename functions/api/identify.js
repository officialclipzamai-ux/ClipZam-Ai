import {
  consumeDailyScan,
  getLimits,
  getSubscriptionState,
  normalizeEmail,
} from "./_sub.js";

const IMG = "https://image.tmdb.org/t/p/w500";
const MIME_FIX = {
  "video/mov": "video/quicktime",
  "audio/mpeg": "audio/mp3",
  "audio/x-m4a": "audio/aac",
  "audio/mp4": "audio/aac",
  "audio/x-wav": "audio/wav",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function parseJSON(text) {
  try {
    return JSON.parse(text);
  } catch (_) {}
  const match = (text || "").match(/\{[\s\S]*\}/);
  if (match) {
    try {
      return JSON.parse(match[0]);
    } catch (_) {}
  }
  return null;
}

async function callGemini(apiKey, modelOrList, body) {
  const models = Array.isArray(modelOrList)
    ? modelOrList.filter(Boolean)
    : [modelOrList].filter(Boolean);

  const payload = JSON.stringify(body);
  const maxRetriesPerModel = 1;
  let lastError = null;

  for (const model of models) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    for (let attempt = 1; attempt <= 1 + maxRetriesPerModel; attempt++) {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: payload,
      });

      if (res.status === 429) {
        lastError = new Error(
          "High traffic right now on ClipZam AI scanner. Please wait 15 seconds and tap Analyze again."
        );
        break;
      }

      if (res.status === 503) {
        lastError = new Error(
          `Gemini 503 (${model}): High traffic right now on ClipZam AI scanner. Please wait 15 seconds and tap Analyze again.`
        );
        if (attempt <= maxRetriesPerModel) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        break;
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        lastError = new Error(
          `Gemini ${res.status} (${model}): ${errBody.slice(0, 220)}`
        );
        if (res.status === 404 || res.status === 400) break;
        throw lastError;
      }

      const json = await res.json();
      const parts = json?.candidates?.[0]?.content?.parts || [];
      return parts.map((p) => p.text || "").join("");
    }
  }

  throw lastError || new Error("High traffic right now on ClipZam AI scanner. Please wait 15 seconds and tap Analyze again.");
}

async function verifyWithWebSearch(apiKey, model, guessObj, clue) {
  const lines = (guessObj.dialogue || []).map((l) => `"${l}"`).join(" / ");
  const prompt = `A short video clip contains these spoken lines: ${lines}. ${clue ? `User clues: ${clue}. ` : ""}Initial visual/audio match: ${guessObj.title ? `${guessObj.title} (${guessObj.type || "movie"})` : "unknown"}. Use web search to confirm the exact movie or TV episode. Reply with ONLY JSON: {"title":"official English title or null","year":number or null,"type":"movie" or "tv","season":number or null,"episode":number or null,"confidence":number 0-1}. Do not guess; if unsure, return null.`;

  const rawText = await callGemini(apiKey, model, {
    contents: [{ parts: [{ text: prompt }] }],
    tools: [{ google_search: {} }],
  });

  const verified = parseJSON(rawText);
  if (!verified || !verified.title) return guessObj;

  const sameTitle =
    guessObj.title &&
    verified.title.toLowerCase() === guessObj.title.toLowerCase();

  if (sameTitle) {
    return {
      ...guessObj,
      season: verified.season ?? guessObj.season,
      episode: verified.episode ?? guessObj.episode,
      confidence: Math.max(guessObj.confidence || 0, verified.confidence || 0),
      evidence: `${guessObj.evidence || ""} Confirmed by web search.`.trim(),
    };
  }

  // Only replace if video failed to find a title, or web search is near-certain (>= 0.85)
  if (!guessObj.title || (verified.confidence || 0) >= 0.85) {
    return {
      ...guessObj,
      title: verified.title,
      year: verified.year ?? guessObj.year,
      type: verified.type || guessObj.type,
      season: verified.season,
      episode: verified.episode,
      confidence: verified.confidence,
      evidence: "Found by matching spoken dialogue.",
    };
  }

  return guessObj;
}

async function callTmdb(token, path, params = {}) {
  const qs = new URLSearchParams(params).toString();
  const res = await fetch(
    `https://api.themoviedb.org/3${path}${qs ? `?${qs}` : ""}`,
    {
      headers: { Authorization: `Bearer ${token}` },
    }
  );
  return res.ok ? res.json() : null;
}

function toCard(item) {
  return {
    title: item.title || item.name,
    year: (item.release_date || item.first_air_date || "").slice(0, 4),
    poster: item.poster_path ? IMG + item.poster_path : null,
  };
}

async function enrichWithTmdb(token, guessObj) {
  const result = {
    identified: !!guessObj.title,
    confidence: guessObj.confidence || 0,
    evidence: guessObj.evidence,
    scene_context: guessObj.scene_context,
    characters: Array.isArray(guessObj.characters)
      ? guessObj.characters.slice(0, 3)
      : [],
    dialogue: Array.isArray(guessObj.dialogue)
      ? guessObj.dialogue.slice(0, 3)
      : [],
    season: guessObj.season,
    episode: guessObj.episode,
  };

  if (!guessObj.title) return result;

  const kind = guessObj.type === "tv" ? "tv" : "movie";
  Object.assign(result, {
    title: guessObj.title,
    type: kind,
    year: guessObj.year,
  });

  const fallbackSimilar = (guessObj.similar || []).map((t) => ({ title: t }));
  if (!token) {
    result.similar = fallbackSimilar;
    return result;
  }

  try {
    const searchParams = { query: guessObj.title };
    if (guessObj.year) {
      searchParams[kind === "movie" ? "year" : "first_air_date_year"] =
        guessObj.year;
    }

    let found = await callTmdb(token, `/search/${kind}`, searchParams);
    if (!found?.results?.length) {
      found = await callTmdb(token, `/search/${kind}`, {
        query: guessObj.title,
      });
    }

    const hit = found?.results?.[0];
    if (!hit) {
      result.similar = fallbackSimilar;
      return result;
    }

    Object.assign(result, {
      title: hit.title || hit.name,
      year: toCard(hit).year,
      poster: toCard(hit).poster,
      backdrop: hit.backdrop_path
        ? `https://image.tmdb.org/t/p/w780${hit.backdrop_path}`
        : null,
      overview: hit.overview,
      rating: Math.round((hit.vote_average || 0) * 10) / 10,
      tmdb_url: `https://www.themoviedb.org/${kind}/${hit.id}`,
    });

    const [ep, sim, providers, videos] = await Promise.all([
      kind === "tv" && guessObj.season && guessObj.episode
        ? callTmdb(
            token,
            `/tv/${hit.id}/season/${guessObj.season}/episode/${guessObj.episode}`
          )
        : Promise.resolve(null),
      callTmdb(token, `/${kind}/${hit.id}/recommendations`),
      callTmdb(token, `/${kind}/${hit.id}/watch/providers`),
      callTmdb(token, `/${kind}/${hit.id}/videos`),
    ]);

    if (ep) {
      result.episode_title = ep.name;
      result.episode_overview = ep.overview;
      if (ep.still_path) {
        result.episode_still = `https://image.tmdb.org/t/p/w780${ep.still_path}`;
      }
    }

    const items = (sim?.results || []).slice(0, 8).map(toCard);
    result.similar = items.length ? items : fallbackSimilar;

    const wpResults = providers?.results || {};
    const region =
      wpResults.NG ||
      wpResults.US ||
      wpResults.GB ||
      Object.values(wpResults)[0];
    if (region) {
      const list = region.flatrate || region.rent || region.buy || [];
      result.providers = list.slice(0, 4).map((p) => ({
        name: p.provider_name,
        logo: p.logo_path
          ? `https://image.tmdb.org/t/p/w92${p.logo_path}`
          : null,
      }));
    }

    const vids = videos?.results || [];
    const trailer =
      vids.find(
        (v) => v.site === "YouTube" && v.type === "Trailer" && v.official
      ) ||
      vids.find((v) => v.site === "YouTube" && v.type === "Trailer") ||
      vids.find((v) => v.site === "YouTube");

    if (trailer) {
      result.trailer_key = trailer.key;
    }
  } catch (_) {
    result.similar = result.similar || fallbackSimilar;
  }

  return result;
}

export async function onRequestPost(context) {
  try {
    const { request, env } = context;
    const apiKey = env.GEMINI_API_KEY;
    const tmdbToken = env.TMDB_TOKEN;

    // Prioritize full multimodal Flash models first for accurate video + actor recognition
    const primaryModel = env.GEMINI_MODEL || "gemini-3.8-flash";
    const modelCandidates = [
      ...new Set([
        primaryModel,
        "gemini-3.8-flash",
        "gemini-3.6-flash",
        "gemini-3.5-flash-lite",
      ]),
    ];

    if (!apiKey) {
      return jsonResponse(
        { error: "Server missing GEMINI_API_KEY secret." },
        500
      );
    }

    const body = await request.json();
    const email =
      normalizeEmail(body?.email) ||
      normalizeEmail(request.headers.get("x-user-email") || "");

    const sub = await getSubscriptionState(env, email);
    const usage = await consumeDailyScan(env, email, sub.dailyLimit);

    if (!usage.allowed) {
      const { proDailyLimit } = getLimits(env);
      return jsonResponse(
        {
          error: sub.isPro
            ? `Daily Pro fair-use limit reached (${usage.limit} scans/day). Your quota resets tomorrow.`
            : `Daily free limit reached (${usage.limit} scans/day). Upgrade to Pro (₦${sub.proMonthlyNgn}/month) for 30 days of ${proDailyLimit} scans/day.`,
          code: "DAILY_LIMIT_REACHED",
          subscription: sub,
          usage,
        },
        429
      );
    }

    // Strip any accidental "data:video/mp4;base64," prefix if frontend included it
    let mediaBase64 = body?.mediaBase64;
    if (typeof mediaBase64 === "string" && mediaBase64.includes(",")) {
      mediaBase64 = mediaBase64.split(",")[1];
    }

    const clue = typeof body?.clue === "string" ? body.clue.trim() : "";

    if (!mediaBase64) {
      return jsonResponse({ error: "No clip data received." }, 400);
    }

    const rawMime = String(body?.mimeType || "video/mp4").split(";")[0].trim();
    const mimeType = MIME_FIX[rawMime] || rawMime;

    const basePrompt = `You are a world-class movie, anime, and TV series identification expert. Carefully watch every frame and listen closely to all audio in this short clip (up to 15s).
Analyze:
1. Recognizable actors' faces, voices, hairstyles, and ages.
2. Exact spoken dialogue, accents, and background soundtrack/score.
3. Costumes, props, CGI style, color grading, subtitles/watermarks, and set locations.

Return ONLY valid JSON:
{"title":"official English title or null","year":2010 or null,"type":"movie" or "tv","season":number or null,"episode":number or null,"confidence":number 0-1,"evidence":"one short sentence citing the actor, scene, or dialogue","scene_context":"short 3-6 word scene description","characters":["up to 3 characters or actors"],"dialogue":["up to 3 exact spoken lines"],"similar":["up to 5 similar titles"]}

If you cannot confidently recognize the movie or show, set title to null and confidence to 0. Never guess a random title.`;

    const fullPrompt = clue
      ? `${basePrompt}\nAdditional user clues: ${clue}`
      : basePrompt;

    const rawGeminiText = await callGemini(apiKey, modelCandidates, {
      contents: [
        {
          parts: [
            { inline_data: { mime_type: mimeType, data: mediaBase64 } },
            { text: fullPrompt },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.1,
      },
    });

    let guessObj = parseJSON(rawGeminiText);
    if (!guessObj) {
      return jsonResponse(
        { error: "Could not read the AI answer. Please try again." },
        502
      );
    }

    if (
      Array.isArray(guessObj.dialogue) &&
      guessObj.dialogue.length &&
      (!guessObj.title || (guessObj.confidence || 0) < 0.7)
    ) {
      try {
        guessObj = await verifyWithWebSearch(
          apiKey,
          modelCandidates[0],
          guessObj,
          clue
        );
      } catch (_) {}
    }

    const enriched = await enrichWithTmdb(tmdbToken, guessObj);
    return jsonResponse(
      {
        ...enriched,
        subscription: sub,
        usage,
      },
      200
    );
  } catch (err) {
    return jsonResponse(
      { error: err?.message || "Identification failed." },
      500
    );
  }
}
