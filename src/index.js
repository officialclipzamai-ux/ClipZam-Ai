import { onRequestPost as identifyPost } from "../functions/api/identify.js";
import { onRequestPost as paystackInitPost } from "../functions/api/paystack/init.js";
import {
  onRequestGet as paystackVerifyGet,
  onRequestPost as paystackVerifyPost,
} from "../functions/api/paystack/verify.js";
import { onRequestPost as paystackWebhookPost } from "../functions/api/paystack/webhook.js";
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
    const method = request.method.toUpperCase();

    if (path === "/api/identify" && method === "POST") {
      return identifyPost({ request, env, ctx });
    }

    if (path === "/api/paystack/init" && method === "POST") {
      return paystackInitPost({ request, env, ctx });
    }

    if (path === "/api/paystack/verify") {
      if (method === "GET") {
        return paystackVerifyGet({ request, env, ctx });
      }
      if (method === "POST") {
        return paystackVerifyPost({ request, env, ctx });
      }
    }

    if (path === "/api/paystack/webhook" && method === "POST") {
      return paystackWebhookPost({ request, env, ctx });
    }

    if (path === "/api/subscription/status" && method === "GET") {
      const email = normalizeEmail(url.searchParams.get("email") || "");
      const subscription = await getSubscriptionState(env, email);
      const usage = await getDailyUsage(env, email, subscription.dailyLimit);
      return jsonResponse({ subscription, usage });
    }

    if (path.startsWith("/api/")) {
      return jsonResponse({ error: "Not Found" }, 404);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response("Not Found", { status: 404 });
  },
};
