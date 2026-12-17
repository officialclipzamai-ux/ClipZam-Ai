import { getLimits, jsonResponse, normalizeEmail } from "../_sub.js";

const PLANS = {
  day: { tier: "day", usd: 1.5, durationDays: 1, fallbackNgn: 2320 },
  weekly: { tier: "weekly", usd: 2.5, durationDays: 7, fallbackNgn: 3880 },
  monthly: { tier: "monthly", usd: 3.5, durationDays: 30, fallbackNgn: 5430 },
};

function resolvePlan(tierInput) {
  const key = typeof tierInput === "string" ? tierInput.trim().toLowerCase() : "";
  return PLANS[key] || PLANS.monthly;
}

export async function onRequestPost(context) {
  try {
    const { request, env } = context;
    const secretKey = env.PAYSTACK_SECRET_KEY;

    if (!secretKey) {
      return jsonResponse({ error: "Server missing PAYSTACK_SECRET_KEY secret." }, 500);
    }

    const body = await request.json().catch(() => ({}));
    const email = normalizeEmail(body?.email);

    if (!email) {
      return jsonResponse({ error: "Please enter a valid email address." }, 400);
    }

    const plan = resolvePlan(body?.tier);
    const { proMonthlyNgn } = getLimits(env);
    const parsedNgn = Number(body?.amountNgn);
    const minNgn = plan.tier === "monthly" ? Math.min(proMonthlyNgn, plan.fallbackNgn) : plan.fallbackNgn;
    const amountNgn =
      Number.isFinite(parsedNgn) && parsedNgn >= minNgn
        ? Math.round(parsedNgn)
        : plan.tier === "monthly"
          ? proMonthlyNgn
          : plan.fallbackNgn;

    const amountKobo = Math.round(amountNgn * 100);
    const autoRenew = plan.tier === "day" ? false : Boolean(body?.autoRenew);
    const origin = new URL(request.url).origin;
    const callbackUrl =
      typeof body?.callbackUrl === "string" && body.callbackUrl.startsWith("https://")
        ? body.callbackUrl
        : `${origin}/?paystack_verify=1`;

    const paystackRes = await fetch("https://api.paystack.co/transaction/initialize", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email,
        amount: amountKobo,
        currency: "NGN",
        callback_url: callbackUrl,
        metadata: {
          app: "ClipZam",
          plan: `pro_${plan.tier}`,
          tier: plan.tier,
          duration_days: plan.durationDays,
          auto_renew: autoRenew,
          amount_usd: plan.usd,
          amount_ngn: amountNgn,
          email,
        },
      }),
    });

    const data = await paystackRes.json().catch(() => null);

    if (!paystackRes.ok || !data?.status || !data?.data?.authorization_url) {
      return jsonResponse(
        { error: data?.message || "Failed to initialize Paystack checkout." },
        502
      );
    }

    return jsonResponse({
      status: true,
      reference: data.data.reference,
      access_code: data.data.access_code,
      authorization_url: data.data.authorization_url,
      tier: plan.tier,
      amount_ngn: amountNgn,
      amount_usd: plan.usd,
      duration_days: plan.durationDays,
      auto_renew: autoRenew,
    });
  } catch (err) {
    return jsonResponse({ error: err?.message || "Payment initialization failed." }, 500);
  }
}
