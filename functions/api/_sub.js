const DAY_MS = 24 * 60 * 60 * 1000;
const TIER_DURATION_DAYS = {
  day: 1,
  weekly: 7,
  monthly: 30,
};

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

export function normalizeEmail(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || cleaned.length > 254) return "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) return "";
  return cleaned;
}

export function getTodayKey() {
  return new Date().toISOString().slice(0, 10);
}

export function getLimits(env) {
  const freeDailyLimit = Math.max(1, Number(env.FREE_DAILY_LIMIT || 3) || 3);
  const proDailyLimit = Math.max(
    freeDailyLimit,
    Number(env.PRO_DAILY_FAIR_USE || 150) || 150
  );
  const proMonthlyNgn = Math.max(
    100,
    Number(env.PRO_MONTHLY_NGN || 5430) || 5430
  );
  return { freeDailyLimit, proDailyLimit, proMonthlyNgn };
}

function subKey(email) {
  return `sub:${email}`;
}

function usageKey(email, dayKey) {
  return `usage:${email}:${dayKey}`;
}

function txKey(reference) {
  return `tx:${reference}`;
}

function resolveTierAndDuration(meta = {}) {
  const rawTier =
    typeof meta.tier === "string" ? meta.tier.trim().toLowerCase() : "";
  const hasKnownTier = Object.prototype.hasOwnProperty.call(
    TIER_DURATION_DAYS,
    rawTier
  );

  if (hasKnownTier) {
    return { tier: rawTier, durationDays: TIER_DURATION_DAYS[rawTier] };
  }

  const parsedDays = Number(meta.durationDays);
  const durationDays =
    Number.isFinite(parsedDays) && parsedDays >= 1
      ? Math.floor(parsedDays)
      : 30;

  const tier =
    durationDays === 1 ? "day" : durationDays === 7 ? "weekly" : "monthly";

  return { tier, durationDays };
}

function formatActiveProState(email, record, limits, now = Date.now()) {
  const daysRemaining = Math.max(1, Math.ceil((record.expiresAt - now) / DAY_MS));
  const tier = record.tier || "monthly";
  return {
    email,
    plan: "pro",
    tier,
    isPro: true,
    autoRenew:
      tier === "day"
        ? false
        : typeof record.autoRenew === "boolean"
          ? record.autoRenew
          : false,
    expiresAt: record.expiresAt,
    expiresAtIso: new Date(record.expiresAt).toISOString(),
    daysRemaining,
    dailyLimit: limits.proDailyLimit,
    lastReference: record.lastReference || null,
    proMonthlyNgn: limits.proMonthlyNgn,
  };
}

export async function getSubscriptionState(env, email) {
  const kv = env.CLIPZAM_KV;
  const limits = getLimits(env);
  const { freeDailyLimit, proMonthlyNgn } = limits;
  const normalizedEmail = normalizeEmail(email);

  if (!kv || !normalizedEmail) {
    return {
      email: normalizedEmail || null,
      plan: "free",
      tier: null,
      isPro: false,
      autoRenew: true,
      expiresAt: null,
      daysRemaining: 0,
      dailyLimit: freeDailyLimit,
      proMonthlyNgn,
    };
  }

  const raw = await kv.get(subKey(normalizedEmail), { type: "json" });
  const now = Date.now();

  if (
    raw &&
    raw.plan === "pro" &&
    typeof raw.expiresAt === "number" &&
    raw.expiresAt > now
  ) {
    return formatActiveProState(normalizedEmail, raw, limits, now);
  }

  if (raw && raw.plan === "pro") {
    await kv.put(
      subKey(normalizedEmail),
      JSON.stringify({
        plan: "free",
        tier: null,
        autoRenew: false,
        expiredAt: raw.expiresAt,
        revertedAt: now,
        lastReference: raw.lastReference || null,
      })
    );
  }

  return {
    email: normalizedEmail,
    plan: "free",
    tier: null,
    isPro: false,
    autoRenew: true,
    expiresAt: raw?.expiresAt || null,
    expiresAtIso: raw?.expiresAt ? new Date(raw.expiresAt).toISOString() : null,
    daysRemaining: 0,
    dailyLimit: freeDailyLimit,
    lastReference: raw?.lastReference || null,
    proMonthlyNgn,
  };
}

export async function activateProPlan(env, email, reference, meta = {}) {
  const kv = env.CLIPZAM_KV;
  if (!kv) {
    throw new Error("Missing CLIPZAM_KV binding.");
  }

  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) {
    throw new Error("Valid customer email is required.");
  }

  if (reference) {
    const existingTx = await kv.get(txKey(reference), { type: "json" });
    if (existingTx && existingTx.applied) {
      const current = await getSubscriptionState(env, normalizedEmail);
      return { ...current, alreadyApplied: true };
    }
  }

  const limits = getLimits(env);
  const { tier, durationDays } = resolveTierAndDuration(meta);
  const autoRenew = tier === "day" ? false : Boolean(meta.autoRenew);

  const currentState = await getSubscriptionState(env, normalizedEmail);
  const now = Date.now();
  const baseTime =
    currentState.isPro && currentState.expiresAt > now
      ? currentState.expiresAt
      : now;
  const expiresAt = baseTime + durationDays * DAY_MS;

  const parsedAmountNgn = Number(meta.amountNgn);
  const amountNgn =
    Number.isFinite(parsedAmountNgn) && parsedAmountNgn > 0
      ? parsedAmountNgn
      : tier === "monthly"
        ? limits.proMonthlyNgn
        : null;

  const parsedAmountUsd = Number(meta.amountUsd);
  const amountUsd =
    Number.isFinite(parsedAmountUsd) && parsedAmountUsd > 0
      ? parsedAmountUsd
      : null;

  const record = {
    plan: "pro",
    tier,
    autoRenew,
    durationDays,
    email: normalizedEmail,
    activatedAt: now,
    expiresAt,
    lastReference: reference || currentState.lastReference || null,
    amountNgn,
    amountUsd,
    currency: meta.currency || "NGN",
    channel: meta.channel || null,
  };

  await kv.put(subKey(normalizedEmail), JSON.stringify(record));

  if (reference) {
    await kv.put(
      txKey(reference),
      JSON.stringify({
        applied: true,
        email: normalizedEmail,
        tier,
        durationDays,
        expiresAt,
        processedAt: now,
      }),
      { expirationTtl: 60 * 60 * 24 * 90 }
    );
  }

  return formatActiveProState(normalizedEmail, record, limits, now);
}

export async function activateThirtyDayPro(env, email, reference, meta = {}) {
  return activateProPlan(env, email, reference, {
    ...meta,
    tier: "monthly",
    durationDays: 30,
  });
}

export async function setAutoRenew(env, email, autoRenew) {
  const kv = env.CLIPZAM_KV;
  if (!kv) {
    throw new Error("Missing CLIPZAM_KV binding.");
  }

  const normalizedEmail = normalizeEmail(email);
  if (!normalizedEmail) {
    throw new Error("Valid customer email is required.");
  }

  const limits = getLimits(env);
  const raw = await kv.get(subKey(normalizedEmail), { type: "json" });
  const now = Date.now();

  if (
    !raw ||
    raw.plan !== "pro" ||
    typeof raw.expiresAt !== "number" ||
    raw.expiresAt <= now
  ) {
    return getSubscriptionState(env, normalizedEmail);
  }

  const nextRecord = {
    ...raw,
    autoRenew: raw.tier === "day" ? false : Boolean(autoRenew),
  };

  await kv.put(subKey(normalizedEmail), JSON.stringify(nextRecord));
  return formatActiveProState(normalizedEmail, nextRecord, limits, now);
}

export async function getDailyUsage(env, email, dailyLimit) {
  const kv = env.CLIPZAM_KV;
  const day = getTodayKey();
  const normalizedEmail = normalizeEmail(email);
  if (!kv || !normalizedEmail) {
    return { day, used: 0, remaining: dailyLimit, limit: dailyLimit };
  }

  const raw = await kv.get(usageKey(normalizedEmail, day), { type: "json" });
  const used = Number(raw?.count || 0) || 0;
  return {
    day,
    used,
    remaining: Math.max(0, dailyLimit - used),
    limit: dailyLimit,
  };
}

export async function consumeDailyScan(env, email, dailyLimit) {
  const kv = env.CLIPZAM_KV;
  const day = getTodayKey();
  const normalizedEmail = normalizeEmail(email);

  if (!kv || !normalizedEmail) {
    return {
      allowed: true,
      day,
      used: 0,
      remaining: dailyLimit,
      limit: dailyLimit,
    };
  }

  const key = usageKey(normalizedEmail, day);
  const raw = await kv.get(key, { type: "json" });
  const currentCount = Number(raw?.count || 0) || 0;

  if (currentCount >= dailyLimit) {
    return {
      allowed: false,
      day,
      used: currentCount,
      remaining: 0,
      limit: dailyLimit,
    };
  }

  const nextCount = currentCount + 1;
  await kv.put(
    key,
    JSON.stringify({ count: nextCount, day, updatedAt: Date.now() }),
    { expirationTtl: 60 * 60 * 48 }
  );

  return {
    allowed: true,
    day,
    used: nextCount,
    remaining: Math.max(0, dailyLimit - nextCount),
    limit: dailyLimit,
  };
}
