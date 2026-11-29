import { onRequestPost as identifyPost } from "../functions/api/identify.js";
import { onRequestPost as paystackInitPost } from "../functions/api/paystack/init.js";
import {
  getDailyUsage,
  getSubscriptionState,
  jsonResponse,
  normalizeEmail,
} from "../functions/api/_sub.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const context = { request, env, waitUntil: ctx.waitUntil.bind(ctx) };

    if (request.method === "POST" && path === "/api/identify") {
      return identifyPost(context);
    }

    if (request.method === "POST" && path === "/api/paystack/init") {
      return paystackInitPost(context);
    }

    if (request.method === "GET" && path === "/api/subscription/status") {
      const email =
        normalizeEmail(url.searchParams.get("email") || "") ||
        normalizeEmail(request.headers.get("x-user-email") || "");
      const subscription = await getSubscriptionState(env, email);
      const usage = await getDailyUsage(env, email, subscription.dailyLimit);
      return jsonResponse({ subscription, usage }, 200);
    }

    if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
      return env.ASSETS.fetch(request);
    }

    return jsonResponse({ error: "Not Found" }, 404);
  },
};
