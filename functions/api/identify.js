import {
  consumeDailyScan,
  getLimits,
  getSubscriptionState,
  normalizeEmail,
} from "./_sub.js";

const IMG = "https://image.tmdb.org/t/p/w500";
const MAX_CLIP_BYTES = 20 * 1024 * 1024; // 20 MiB decoded limit
const TOTAL_REQUEST_BUDGET_MS = 50000; // Total cap across retries + verification to avoid slow drops
const MIME_FIX = {
  "video/mov": "video/quicktime",
  "audio/mpeg": "audio/mp3",
  "audio/x-m4a": "audio/aac",
  "audio/mp4": "audio/aac",
  "audio/x-wav": "audio/wav",
};

class UserFacingError extends Error {
  constructor(message, status = 500, code = undefined) {
    super(message);
    this.name = "UserFacingError";
    this.status = status;
    this.code = code;
    this.isUserFacing = true;
  }
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function parseJSON(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch (_) {}
  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch (_) {}
  }
  return null;
}

function getDecodedBase64Size(base64Str) {
  const clean = base64Str.replace(/\s+/g, "");
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

function clampConfidence(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  if (num > 1 && num <= 100) {
    return Math.max(0, Math.min(1, num / 100));
  }
  return Math.max(0, Math.min(1, num));
}

function normalizeTitle(title) {
  return typeof title === "string"
    ? title
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
    : "";
}

async function callGemini(
  apiKey,
  modelOrList,
  body,
  timeoutMs = 25000,
  deadline = 0
) {
  const models = Array.isArray(modelOrList)
    ? modelOrList.filter(Boolean)
    : [modelOrList].filter(Boolean);

  const payload = JSON.stringify(body);
  const maxRetriesPerModel = 1;
  let lastError = null;

  for (const model of models) {
    if (deadline > 0 && deadline - Date.now() < 4000) {
      if (!lastError) {
        lastError = new UserFacingError(
          "The scan took too long on this clip. Please try a shorter or clearer 15-second clip and tap Analyze again.",
          504,
          "SCAN_TIMEOUT"
        );
      }
      break;
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    for (let attempt = 1; attempt <= 1 + maxRetriesPerModel; attempt++) {
      const remaining = deadline > 0 ? deadline - Date.now() : timeoutMs;
      if (deadline > 0 && remaining < 4000) {
        if (!lastError) {
          lastError = new UserFacingError(
            "The scan took too long on this clip. Please try a shorter or clearer 15-second clip and tap Analyze again.",
            504,
            "SCAN_TIMEOUT"
          );
        }
        break;
      }

      const effectiveTimeout =
        deadline > 0 ? Math.min(timeoutMs, remaining) : timeoutMs;

      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: payload,
          signal: AbortSignal.timeout(effectiveTimeout),
        });

        if (res.status === 429) {
          console.error(`Gemini 429 (${model}) attempt ${attempt}`);
          lastError = new UserFacingError(
            "High traffic right now on ClipZam AI scanner. Please wait 15 seconds and tap Analyze again.",
            429,
            "RATE_LIMITED"
          );
          break;
        }

        if (res.status === 503) {
          console.error(`Gemini 503 (${model}) attempt ${attempt}`);
          lastError = new UserFacingError(
            "High traffic right now on ClipZam AI scanner. Please wait 15 seconds and tap Analyze again.",
            503,
            "SERVICE_BUSY"
          );
          if (
            attempt <= maxRetriesPerModel &&
            (!deadline || deadline - Date.now() > 6000)
          ) {
            await new Promise((r) => setTimeout(r, 400));
            continue;
          }
          break;
        }

        if (!res.ok) {
          const errBody = await res.text().catch(() => "");
          console.error(
            `Gemini ${res.status} (${model}) attempt ${attempt}: ${errBody.slice(0, 300)}`
          );

          if ([500, 502, 504, 524].includes(res.status)) {
            lastError = new UserFacingError(
              "Our scanner is temporarily busy right now. Please try again in a few seconds.",
              504,
              "UPSTREAM_TIMEOUT"
            );
            break;
          }

          if (res.status === 400 || res.status === 404) {
            lastError = new UserFacingError(
              "Could not analyze this clip right now. Please try a different clip or format (MP4 recommended).",
              502,
              "CLIP_UNREADABLE"
            );
            break;
          }

          throw new UserFacingError(
            "Could not analyze this clip right now. Please try again in a few seconds.",
            502,
            "SCAN_FAILED"
          );
        }

        const json = await res.json();
        const parts = json?.candidates?.[0]?.content?.parts || [];
        const text = parts
          .filter((p) => !p?.thought)
          .map((p) => (typeof p?.text === "string" ? p.text : ""))
          .join("")
          .trim();

        if (!text) {
          const finishReason =
            json?.candidates?.[0]?.finishReason || "unknown";
          const blockReason = json?.promptFeedback?.blockReason || "none";
          console.error(
            `Gemini empty response (${model}) finishReason=${finishReason} blockReason=${blockReason}`
          );
          lastError = new UserFacingError(
            "Could not analyze this clip right now. Please try a different or clearer clip.",
            502,
            "EMPTY_RESPONSE"
          );
          break;
        }

        return text;
      } catch (err) {
        if (err?.isUserFacing) {
          throw err;
        }
        if (err?.name === "TimeoutError" || err?.name === "AbortError") {
          console.error(
            `Gemini timeout (${model}): exceeded ${effectiveTimeout}ms`
          );
          lastError = new UserFacingError(
            "The scan took too long on this clip. Please try a shorter or clearer 15-second clip and tap Analyze again.",
            504,
            "SCAN_TIMEOUT"
          );
          break;
        }
        console.error(
          `Gemini network/error (${model}): ${err?.message || String(err)}`
        );
        lastError = new UserFacingError(
          "Connection interrupted while scanning this clip. Please check your network and try again.",
          502,
          "NETWORK_ERROR"
        );
        break;
      }
    }
  }

  throw (
    lastError ||
    new UserFacingError(
      "High traffic right now on ClipZam AI scanner. Please wait 15 seconds and tap Analyze again.",
      503,
      "SERVICE_BUSY"
    )
  );
}

async function verifyWithWebSearch(
  apiKey,
  modelOrList,
  guessObj,
  clue,
  deadline = 0
) {
  const lines = (Array.isArray(guessObj.dialogue) ? guessObj.dialogue : [])
    .filter((l) => typeof l === "string" && l.trim())
    .map((l) => `"${l.trim()}"`)
    .join(" / ");

  const characters = (
    Array.isArray(guessObj.characters) ? guessObj.characters : []
  )
    .filter((c) => typeof c === "string" && c.trim())
    .join(", ");

  const sceneContext =
    typeof guessObj.scene_context === "string"
      ? guessObj.scene_context.trim()
      : "";

  const evidence =
    typeof guessObj.evidence === "string" ? guessObj.evidence.trim() : "";

  const initialGuess = guessObj.title
    ? `${guessObj.title}${guessObj.year ? ` (${guessObj.year})` : ""} [${guessObj.type || "movie"}${guessObj.season ? ` S${guessObj.season}` : ""}${guessObj.episode ? `E${guessObj.episode}` : ""}]`
    : "unknown";

  const prompt = `A short video clip was analyzed with these clues:
- Initial guess: ${initialGuess}
- Spoken lines: ${lines || "none"}
- Actors/characters detected: ${characters || "none"}
- Scene description: ${sceneContext || "none"}
- Initial evidence: ${evidence || "none"}
- User clues: ${clue || "none"}

Use Google Search to verify whether the detected actor(s)/character(s), spoken lines, and exact scene actually belong to the initial guess (including movies, TV episodes, comedy sketches, or Nollywood / Nigerian YouTube & streaming releases). Do NOT assume the initial guess is correct—if it is a comedy sketch show, viral skit, Nollywood film, or different movie/series, return the real official title.

Reply with ONLY valid JSON (no markdown fences, no extra text):
{"initial_match_confirmed":true or false,"title":"official English title or null","year":number or null,"type":"movie" or "tv","season":number or null,"episode":number or null,"confidence":number 0-1}

Do not guess; if you cannot verify a match, return null for title and set initial_match_confirmed to false.`;

  const rawText = await callGemini(
    apiKey,
    modelOrList,
    {
      contents: [{ parts: [{ text: prompt }] }],
      tools: [{ google_search: {} }],
      generationConfig: {
        thinkingConfig: {
          thinkingLevel: "MEDIUM",
        },
      },
    },
    12000,
    deadline
  );

  const verified = parseJSON(rawText);
  if (!verified) return guessObj;

  const hasVerifiedTitle =
    typeof verified.title === "string" && verified.title.trim().length > 0;
  const verifiedConf =
    verified.confidence !== undefined && verified.confidence !== null
      ? clampConfidence(verified.confidence)
      : null;

  const sameTitle =
    Boolean(guessObj.title) &&
    hasVerifiedTitle &&
    normalizeTitle(verified.title) === normalizeTitle(guessObj.title);

  const currentConf = clampConfidence(guessObj.confidence);

  if (sameTitle) {
    return {
      ...guessObj,
      year: verified.year ?? guessObj.year,
      type: verified.type || guessObj.type,
      season: verified.season ?? guessObj.season,
      episode: verified.episode ?? guessObj.episode,
      confidence:
        verifiedConf !== null
          ? Math.min(0.99, Math.max(currentConf * 0.85, verifiedConf))
          : currentConf,
      evidence: `${guessObj.evidence || ""} Confirmed by web search.`.trim(),
    };
  }

  // Only replace an existing visual guess when web search is near-certain (>= 0.85)
  // and explicitly rejects the initial guess; if video found no title, adopt at >= 0.75.
  if (
    hasVerifiedTitle &&
    ((!guessObj.title && (verifiedConf === null || verifiedConf >= 0.75)) ||
      (verified.initial_match_confirmed === false &&
        verifiedConf !== null &&
        verifiedConf >= 0.85))
  ) {
    return {
      ...guessObj,
      title: verified.title.trim(),
      year: verified.year ?? guessObj.year ?? null,
      type: verified.type || guessObj.type,
      season: verified.season ?? null,
      episode: verified.episode ?? null,
      confidence: verifiedConf !== null ? verifiedConf : 0.75,
      evidence: `Verified by web search from actors, scene, and dialogue.${sceneContext ? ` (${sceneContext})` : ""}`,
    };
  }

  if (verified.initial_match_confirmed === false && guessObj.title) {
    return {
      ...guessObj,
      confidence: Math.min(currentConf, 0.55),
      evidence:
        `${guessObj.evidence || ""} Web search could not confirm the initial title.`.trim(),
    };
  }

  return guessObj;
}

async function callTmdb(token, path, params = {}) {
  const qs = new URLSearchParams(params).toString();
  try {
    const res = await fetch(
      `https://api.themoviedb.org/3${path}${qs ? `?${qs}` : ""}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(8000),
      }
    );
    return res.ok ? res.json() : null;
  } catch (_) {
    return null;
  }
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
    confidence: clampConfidence(guessObj.confidence),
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

  let kind = guessObj.type === "tv" ? "tv" : "movie";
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
    const isGoodTmdbMatch = (candidateTitle, candidateHit) => {
      const guessNorm = normalizeTitle(candidateTitle);
      const hitNorm = normalizeTitle(
        candidateHit?.title || candidateHit?.name || ""
      );
      if (!guessNorm || !hitNorm) return false;
      if (guessNorm === hitNorm) return true;

      const guessWords = guessNorm.split(" ").filter((w) => w.length > 2);
      const hitWords = Array.from(
        new Set(hitNorm.split(" ").filter((w) => w.length > 2))
      );
      if (!guessWords.length || !hitWords.length) return false;

      const hitSet = new Set(hitWords);
      const guessSet = new Set(guessWords);
      const matchedInGuess = guessWords.filter((w) => hitSet.has(w)).length;
      const matchedInHit = hitWords.filter((w) => guessSet.has(w)).length;

      const forwardRatio = matchedInGuess / guessWords.length;
      const reverseRatio = matchedInHit / hitWords.length;

      // Require strong overlap in BOTH directions so short titles don't match long unrelated titles
      return forwardRatio >= 0.75 && reverseRatio >= 0.5;
    };

    const searchWithKind = async (targetKind) => {
      const searchParams = { query: guessObj.title };
      if (guessObj.year) {
        searchParams[targetKind === "movie" ? "year" : "first_air_date_year"] =
          guessObj.year;
      }
      let res = await callTmdb(token, `/search/${targetKind}`, searchParams);
      if (!res?.results?.length) {
        res = await callTmdb(token, `/search/${targetKind}`, {
          query: guessObj.title,
        });
      }
      const candidates = Array.isArray(res?.results) ? res.results : [];
      return candidates.find((item) => isGoodTmdbMatch(guessObj.title, item)) || null;
    };

    let hit = await searchWithKind(kind);
    if (!hit) {
      const otherKind = kind === "movie" ? "tv" : "movie";
      hit = await searchWithKind(otherKind);
      if (hit) {
        kind = otherKind;
        result.type = kind;
      }
    }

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

    const seasonNum = Number(guessObj.season);
    const episodeNum = Number(guessObj.episode);
    const validEpisode =
      kind === "tv" &&
      Number.isInteger(seasonNum) &&
      seasonNum > 0 &&
      Number.isInteger(episodeNum) &&
      episodeNum > 0;

    const [ep, sim, providers, videos] = await Promise.all([
      validEpisode
        ? callTmdb(token, `/tv/${hit.id}/season/${seasonNum}/episode/${episodeNum}`)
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
    const deadline = Date.now() + TOTAL_REQUEST_BUDGET_MS;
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

    let body;
    try {
      body = await request.json();
    } catch (_) {
      return jsonResponse(
        {
          error:
            "Could not read your request. Please try uploading the clip again.",
        },
        400
      );
    }

    // Strip any accidental "data:video/mp4;base64," prefix before validation
    let mediaBase64 = body?.mediaBase64;
    if (typeof mediaBase64 === "string") {
      if (mediaBase64.includes(",")) {
        mediaBase64 = mediaBase64.split(",")[1];
      }
      mediaBase64 = mediaBase64.trim();
    }

    const clue = typeof body?.clue === "string" ? body.clue.trim() : "";

    if (typeof mediaBase64 !== "string" || !mediaBase64) {
      return jsonResponse(
        {
          error:
            "No clip data received. Please select a video clip and try again.",
        },
        400
      );
    }

    // Validate clip size BEFORE deducting a daily scan or sending to Gemini
    const approxBytes = getDecodedBase64Size(mediaBase64);
    if (approxBytes > MAX_CLIP_BYTES) {
      return jsonResponse(
        {
          error:
            "Clip is too large. Please upload or trim a smaller 15-second clip (under 20 MB).",
          code: "CLIP_TOO_LARGE",
        },
        413
      );
    }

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

    const rawMime = String(body?.mimeType || "video/mp4").split(";")[0].trim();
    const mimeType = MIME_FIX[rawMime] || rawMime;

    const basePrompt = `You are a world-class movie, anime, and TV series identification expert. Carefully watch every frame and listen closely to all audio in this short clip (up to 15s).
Analyze:
1. Recognizable actors' faces, voices, hairstyles, and ages.
2. Exact spoken dialogue, accents, and background soundtrack/score.
3. Costumes, props, CGI style, color grading, subtitles/watermarks, and set locations.

Include movies, TV series, comedy sketches, and Nollywood / Nigerian films (including YouTube and streaming releases). Before outputting a title, double-check that every recognized actor actually appears in that exact movie, TV series, or sketch show and that the scene matches its real plot. Never report high confidence for an unverified guess.

Return ONLY valid JSON:
{"title":"official English title or null","year":2010 or null,"type":"movie" or "tv","season":number or null,"episode":number or null,"confidence":number 0-1,"evidence":"one short sentence citing the actor, scene, or dialogue","scene_context":"short 3-6 word scene description","characters":["up to 3 characters or actors"],"dialogue":["up to 3 exact spoken lines"],"similar":["up to 5 similar titles"]}

If you cannot confidently recognize the movie or show, set title to null and confidence to 0. Never guess a random title.`;

    const fullPrompt = clue
      ? `${basePrompt}\nAdditional user clues: ${clue}`
      : basePrompt;

    const rawGeminiText = await callGemini(
      apiKey,
      modelCandidates,
      {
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
          thinkingConfig: {
            thinkingLevel: "MEDIUM",
          },
        },
      },
      25000,
      deadline
    );

    let guessObj = parseJSON(rawGeminiText);
    if (!guessObj) {
      return jsonResponse(
        { error: "Could not read the AI answer. Please try again." },
        502
      );
    }

    guessObj.confidence = clampConfidence(guessObj.confidence);

    const hasSearchClues = Boolean(
      (Array.isArray(guessObj.dialogue) &&
        guessObj.dialogue.some((l) => typeof l === "string" && l.trim())) ||
        (Array.isArray(guessObj.characters) &&
          guessObj.characters.some((c) => typeof c === "string" && c.trim())) ||
        (typeof guessObj.scene_context === "string" &&
          guessObj.scene_context.trim()) ||
        clue
    );

    const needsVerification =
      !guessObj.title ||
      (guessObj.confidence || 0) < 0.8 ||
      Boolean(clue);

    if (hasSearchClues && needsVerification && deadline - Date.now() >= 6000) {
      try {
        guessObj = await verifyWithWebSearch(
          apiKey,
          modelCandidates,
          guessObj,
          clue,
          deadline
        );
      } catch (err) {
        console.error("Web verification skipped:", err?.message || err);
      }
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
    if (err?.isUserFacing) {
      return jsonResponse(
        {
          error: err.message,
          ...(err.code ? { code: err.code } : {}),
        },
        err.status || 500
      );
    }
    console.error(
      "Unexpected identify error:",
      err?.stack || err?.message || err
    );
    return jsonResponse(
      {
        error:
          "Something went wrong while scanning this clip. Please try again.",
      },
      500
    );
  }
}
