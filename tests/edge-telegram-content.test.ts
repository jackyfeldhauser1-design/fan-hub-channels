import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const token = "test-token";
const secret = createHash("sha256")
  .update("telegram-webhook:" + token)
  .digest("base64url");
const telegramUser = { id: 4242, first_name: "Fan" };
const setId = "00000000-0000-4000-8000-000000000001";
const productId = "00000000-0000-4000-8000-000000000002";

const source = readFileSync(
  new URL("../supabase/functions/telegram-webhook/index.ts", import.meta.url),
  "utf8",
).replace(/^import .*;\r?\n/gm, "");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
});

type Grant = {
  id: string;
  tg_user_id: string;
  content_set_id: string;
  status: string;
  expires_at: string | null;
  content_sets: { title: string };
};

function grant(contentId: string, patch: Partial<Grant> = {}): Grant {
  return {
    id: contentId,
    tg_user_id: "buyer",
    content_set_id: contentId,
    status: "active",
    expires_at: null,
    content_sets: { title: contentId },
    ...patch,
  };
}

function fixture(grants: Grant[], options: { failAccess?: boolean; trxWallet?: string; recoveryProduct?: boolean; recoveryKind?: "bundle" | "vip" | "text" | "emptyText"; subscription?: Record<string, unknown>; memberStatus?: string; existingOrders?: Array<Record<string, unknown>>; failFirstPurchaseInsert?: boolean } = {}) {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const accessQueries: URL[] = [];
  const requests: string[] = [];
  const orders: Array<Record<string, unknown>> = [...(options.existingOrders ?? [])];
  const seenUpdates = new Set<number>();
  let failPurchaseInsert = options.failFirstPurchaseInsert ?? false;
  const upstream: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "api.telegram.org") {
      calls.push({ method: url.pathname.split("/").at(-1)!, body: JSON.parse(String(init?.body)) });
      return Response.json({ ok: true, result: { message_id: calls.length, ...(url.pathname.endsWith("/getChatMember") ? { status: options.memberStatus ?? "left" } : {}) } });
    }
    const table = url.pathname.split("/").at(-1);
    requests.push((init?.method ?? "GET") + " " + table);
    if (url.pathname.includes("/storage/v1/object/sign/")) {
      return Response.json({ signedURL: "/object/sign/media-vault/example.jpg?token=test" });
    }
    if (table === "telegram_updates" && options.failFirstPurchaseInsert) {
      if (init?.method === "POST") {
        const { update_id } = JSON.parse(String(init.body));
        seenUpdates.add(update_id);
        return new Response(null, { status: 201 });
      }
      const updateId = Number(url.searchParams.get("update_id")?.slice(3));
      return Response.json(seenUpdates.has(updateId) ? [{ update_id: updateId }] : []);
    }
    if (table === "purchases") {
      if (init?.method === "POST") {
        if (failPurchaseInsert) {
          failPurchaseInsert = false;
          return Response.json({ message: "temporary purchase insert failure" }, { status: 503 });
        }
        const order = { id: "order-id", ...JSON.parse(String(init.body)) };
        orders.push(order);
        return Response.json(order);
      }
      const matching = orders.filter((order) => ["id", "tg_user_id", "currency", "product_id", "status", "updated_at"].every((key) => !url.searchParams.has(key) || url.searchParams.get(key) === "eq." + order[key]) && (!url.searchParams.has("telegram_charge_id") || order.telegram_charge_id != null) && (!url.searchParams.has("delivery_status") || url.searchParams.get("delivery_status")!.slice(4,-1).split(",").includes(String(order.delivery_status))));
      if (init?.method === "PATCH") {
        for (const order of matching) Object.assign(order, JSON.parse(String(init.body)));
      }
      return Response.json(matching);
    }
    if (init?.method === "POST") return Response.json([]);
    if (init?.method === "PATCH") return new Response(null, { status: 204 });
    if (table === "bot_credentials") return Response.json([{ bot_token: token }]);
    if (table === "bot_settings") return Response.json([{ trx_wallet: options.trxWallet, vip_chat_id: "-100123" }]);
    if (table === "tg_users") return Response.json([{ id: "buyer", telegram_id: telegramUser.id }]);
    if (table === "content_access") {
      if (options.failAccess)
        return Response.json({ message: "temporary failure" }, { status: 400 });
      accessQueries.push(url);
      const params = url.searchParams;
      const cutoff = params.get("or")?.split("expires_at.gt.")[1]?.slice(0, -1) ?? "";
      const offset = Number(params.get("offset") ?? 0);
      const limit = Number(params.get("limit") ?? grants.length);
      const rows = grants.filter(
        (entry) =>
          params.get("tg_user_id") === "eq." + entry.tg_user_id &&
          (!params.has("status") || params.get("status") === "eq." + entry.status) &&
          (!params.has("content_set_id") ||
            params.get("content_set_id") === "eq." + entry.content_set_id) &&
          (entry.expires_at === null || entry.expires_at > cutoff),
      );
      return Response.json(rows.slice(offset, offset + limit));
    }
    if (table === "subscriptions") return Response.json(options.subscription ? [options.subscription] : []);
    if (table === "bundle_items") return Response.json([{ product_id: productId }]);
    if (table === "content_sets") return Response.json([{ id: setId, product_id: productId }]);
    if (table === "products")
      return Response.json([
        { id: productId, title: "Testset", price_stars: 100, price_trx: 25.123456, ...(options.recoveryKind === "text" ? { delivery_type: "text", delivery_payload: "Testtext" } : options.recoveryKind === "emptyText" ? { delivery_type: "text", delivery_payload: "" } : options.recoveryKind === "vip" ? { delivery_payload: "vip" } : options.recoveryKind === "bundle" ? { delivery_payload: "bundle:content", kind: "bundle" } : options.recoveryProduct ? { delivery_payload: "content:" + setId } : {}) },
      ]);
    if (table === "content_set_items") {
      return Response.json([
        { media_files: { storage_path: "example.jpg", mime_type: "image/jpeg" } },
      ]);
    }
    return Response.json([]);
  };

  let handler: (request: Request) => Promise<Response>;
  new Function("Deno", "EdgeRuntime", "createClient", "fetch", outputText)(
    {
      env: { get: () => "" },
      serve: (callback: typeof handler) => {
        handler = callback;
      },
    },
    { waitUntil: () => {} },
    () =>
      createClient("https://database.example", "test-key", {
        global: { fetch: upstream },
        auth: { persistSession: false },
      }),
    upstream,
  );

  let updateId = 0;
  async function send(update: object) {
    return handler(
      new Request("https://example.test/telegram-webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
        body: JSON.stringify({ update_id: ++updateId, ...update }),
      }),
    );
  }
  function message(text: string) {
    return send({
      message: { text, chat: { id: telegramUser.id, type: "private" }, from: telegramUser },
    });
  }
  function tap(data: string, chat = { id: telegramUser.id, type: "private" }) {
    return send({ callback_query: { id: "tap", data, from: telegramUser, message: { chat } } });
  }
  function buttons() {
    const markup = calls.filter((entry) => entry.method === "sendMessage").at(-1)
      ?.body.reply_markup;
    return (markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard
      .flat()
      .map((button) => button.callback_data);
  }
  return { send, message, tap, buttons, calls, accessQueries, requests, orders };
}

describe("Supabase Telegram webhook · purchased sets", () => {
  it("lists permanent and time-limited sets on subsequent pages", async () => {
    const active = Array.from({ length: 19 }, (_, i) => grant("set-" + (i + 1)));
    active[18]!.expires_at = "2099-01-01T00:00:00Z";
    const bot = fixture([
      grant("expired", { expires_at: "2000-01-01T00:00:00Z" }),
      grant("other-user", { tg_user_id: "someone-else" }),
      grant("revoked", { status: "revoked" }),
      ...active,
    ]);
    expect((await bot.message("/inhalte")).status).toBe(200);
    expect(bot.buttons().filter((button) => button.startsWith("content_"))).toHaveLength(12);
    expect(bot.buttons()).toContain("my_content_1");
    expect((await bot.tap("my_content_1")).status).toBe(200);
    expect(bot.buttons().filter((button) => button.startsWith("content_"))).toEqual(
      active.slice(12).map((row) => "content_" + row.content_set_id),
    );
    expect(bot.buttons()).toContain("my_content_0");
    expect(bot.buttons()).not.toContain("my_content_2");
    expect(bot.accessQueries.at(-1)?.searchParams.get("order")).toBe("granted_at.desc,id.desc");
  });

  it("reopens an owned teaser set in the private chat without a payment", async () => {
    const bot = fixture([grant(setId)]);
    expect((await bot.message("/start c_" + setId + "_free_A")).status).toBe(200);
    expect(bot.buttons()).toContain("content_" + setId);
    expect((await bot.tap("stars_" + setId)).status).toBe(200);
    expect(bot.buttons()).toContain("content_" + setId);
    expect((await bot.tap("ton_" + setId)).status).toBe(200);
    expect(bot.buttons()).toContain("content_" + setId);
    expect((await bot.tap("content_" + setId)).status).toBe(200);
    expect(bot.calls.filter((call) => call.method === "sendPhoto")).toMatchObject([
      { body: { chat_id: telegramUser.id, protect_content: true } },
    ]);
    expect(bot.calls.some((call) => call.method === "sendInvoice")).toBe(false);
    expect(bot.requests).not.toContain("POST purchases");
  });

  it("keeps checkout available for a set with expired access", async () => {
    const bot = fixture([grant(setId, { expires_at: "2000-01-01T00:00:00Z" })]);
    expect((await bot.message("/start c_" + setId)).status).toBe(200);
    expect(bot.buttons()).toContain("stars_" + setId);
    expect(bot.buttons()).not.toContain("content_" + setId);
  });

  it("rejects expired, foreign and non-private access before sending media", async () => {
    const denied = fixture([grant(setId, { tg_user_id: "other-user" })]);
    expect((await denied.tap("content_" + setId)).status).toBe(200);
    expect(denied.buttons()).toContain("my_content");
    const expired = fixture([grant(setId, { expires_at: "2000-01-01T00:00:00Z" })]);
    expect((await expired.tap("content_" + setId)).status).toBe(200);
    const group = fixture([grant(setId)]);
    expect((await group.tap("content_" + setId, { id: -1001, type: "supergroup" })).status).toBe(
      200,
    );
    for (const bot of [denied, expired, group]) {
      expect(bot.calls.some((call) => call.method === "sendPhoto")).toBe(false);
    }
    expect(group.accessQueries).toHaveLength(0);
  });

  it("opens a TRX order from a teaser and reuses its amount and memo", async () => {
    const bot = fixture([], { trxWallet: "test-trx-wallet" });
    expect((await bot.message("/start c_" + setId)).status).toBe(200);
    expect(bot.buttons()).toContain("trx_" + setId);
    expect((await bot.tap("trx_" + setId)).status).toBe(200);
    expect((await bot.tap("trx_" + setId)).status).toBe(200);
    expect(bot.orders).toMatchObject([
      {
        tg_user_id: "buyer",
        product_id: productId,
        currency: "trx",
        amount_trx: 25.123456,
        status: "pending",
        delivery_status: "pending",
        trx_memo: expect.stringMatching(/^TRX-[A-F0-9]{32}$/),
      },
    ]);
    const instructions = bot.calls.filter((call) =>
      String(call.body.text).startsWith("TRX-Zahlung für"),
    );
    expect(instructions).toHaveLength(2);
    expect(instructions[0]?.body.text).toContain("25.123456 TRX");
    expect(instructions[0]?.body.text).toContain("test-trx-wallet");
    expect(instructions[0]?.body.text).toContain(bot.orders[0]?.trx_memo);
    expect(instructions[0]?.body.text).toBe(instructions[1]?.body.text);
    expect(bot.calls.some((call) => call.method === "sendPhoto")).toBe(false);
  });

  it("does not create a TRX order for owned content or a missing wallet", async () => {
    const buyer = fixture([grant(setId)], { trxWallet: "test-trx-wallet" });
    expect((await buyer.tap("trx_" + setId)).status).toBe(200);
    expect(buyer.buttons()).toContain("content_" + setId);
    const unavailable = fixture([]);
    expect((await unavailable.tap("trx_" + setId)).status).toBe(200);
    expect(unavailable.calls.at(-1)?.body.text).toContain("nicht verfügbar");
    expect(buyer.orders).toHaveLength(0);
    expect(unavailable.orders).toHaveLength(0);
  });

  it("does not offer payment if access verification fails", async () => {
    const bot = fixture([], { failAccess: true });
    expect((await bot.message("/start c_" + setId)).status).toBe(500);
    expect(bot.calls).toHaveLength(0);
    expect(bot.requests).not.toContain("POST purchases");
  });
});


describe("Crypto payment status", () => {
  const id = "00000000-0000-4000-8000-000000000099";
  it.each(["ton", "trx"])("reports paid but undelivered %s orders without a second settlement", async (currency) => {
    const bot = fixture([], { existingOrders: [{ id, tg_user_id: "buyer", currency, status: "paid", delivery_status: "failed" }] });
    expect((await bot.tap("check" + currency + "_" + id)).status).toBe(200);
    expect(bot.calls.at(-1)?.body.text).toContain("Bitte nicht erneut bezahlen");
    expect(bot.requests).not.toContain("PATCH purchases");
    expect(bot.calls.some((call) => call.method === "sendPhoto")).toBe(false);
  });
  it("does not disclose another customer's payment", async () => {
    const bot = fixture([], { existingOrders: [{ id, tg_user_id: "other", currency: "ton", status: "paid", delivery_status: "delivered" }] });
    expect((await bot.tap("checkton_" + id)).status).toBe(200);
    expect(bot.calls.at(-1)?.body.text).toContain("nicht gefunden");
  });
  it("does not query a payment from a group chat", async () => {
    const bot = fixture([]);
    expect((await bot.tap("checkton_" + id, { id: -1001, type: "supergroup" })).status).toBe(200);
    expect(bot.requests).not.toContain("GET purchases");
  });
});

describe("Stars recovery", () => {
  const id = "00000000-0000-4000-8000-000000000099";
  const order = { id, tg_user_id: "buyer", currency: "stars", status: "paid", delivery_status: "failed", product_id: productId, telegram_charge_id: "test-charge", updated_at: "2000-01-01T00:00:00Z", title_snapshot: "Testset" };
  it("recovers existing access only once across concurrent requests", async () => {
    const bot = fixture([grant(setId)], { existingOrders: [{ ...order }], recoveryProduct: true });
    expect((await bot.message("/zahlung")).status).toBe(200);
    expect(bot.buttons()).toContain("recoverstars_" + id);
    const results = await Promise.all([bot.tap("recoverstars_" + id), bot.tap("recoverstars_" + id)]);
    expect(results.map(r => r.status)).toEqual([200, 200]);
    expect(bot.orders[0]?.delivery_status).toBe("delivered");
    expect(bot.calls.filter(c => String(c.body.text).includes("Dein bezahltes Set ist freigeschaltet"))).toHaveLength(1);
    expect(bot.calls.some(c => c.method === "sendInvoice" || c.method === "sendPhoto")).toBe(false);
  });
  it.each([{ tg_user_id: "other" }, { status: "pending" }, { delivery_status: "delivered" }, { delivery_status: "revoked" }, { updated_at: new Date().toISOString() }])("rejects ineligible recovery %j", async (patch) => {
    const bot = fixture([grant(setId)], { existingOrders: [{ ...order, ...patch }], recoveryProduct: true });
    expect((await bot.tap("recoverstars_" + id)).status).toBe(200);
    expect(bot.requests).not.toContain("PATCH purchases");
  });
  it("rejects recovery in group chats", async () => {
    const bot = fixture([], { existingOrders: [{ ...order }] });
    expect((await bot.tap("recoverstars_" + id, { id: -1001, type: "supergroup" })).status).toBe(200);
    expect(bot.requests).not.toContain("GET purchases");
  });
});

describe("Bundle and VIP Stars recovery", () => {
  const id = "00000000-0000-4000-8000-000000000099";
  const order = { id, tg_user_id: "buyer", currency: "stars", status: "paid", delivery_status: "failed", product_id: productId, telegram_charge_id: "test-charge", updated_at: "2000-01-01T00:00:00Z" };
  const subscription = { id: "sub", last_purchase_id: id, status: "active", expires_at: null };
  it("restores an owned bundle without sending media or charging again", async () => {
    const bot = fixture([grant(setId)], { existingOrders: [{ ...order }], recoveryKind: "bundle" });
    expect((await bot.tap("recoverstars_" + id)).status).toBe(200);
    expect(bot.orders[0]?.delivery_status).toBe("delivered");
    expect(bot.requests).not.toContain("PATCH content_access");
    expect(bot.calls.some(c => c.method === "sendInvoice" || c.method === "sendPhoto")).toBe(false);
  });
  it("does not regrant revoked bundle access", async () => {
    const bot = fixture([grant(setId, { status: "revoked" })], { existingOrders: [{ ...order }], recoveryKind: "bundle" });
    expect((await bot.tap("recoverstars_" + id)).status).toBe(500);
    expect(bot.requests).not.toContain("PATCH content_access");
    expect(bot.orders[0]?.delivery_status).not.toBe("delivered");
  });
  it("verifies an existing VIP member without issuing another invite", async () => {
    const bot = fixture([], { existingOrders: [{ ...order }], recoveryKind: "vip", subscription, memberStatus: "member" });
    expect((await bot.tap("recoverstars_" + id)).status).toBe(200);
    expect(bot.orders[0]?.delivery_status).toBe("delivered");
    expect(bot.requests).not.toContain("PATCH subscriptions");
    expect(bot.calls.some(c => c.method === "createChatInviteLink")).toBe(false);
  });
  it("does not issue another invitation when previous VIP delivery is uncertain", async () => {
    const bot = fixture([], { existingOrders: [{ ...order }], recoveryKind: "vip", subscription, memberStatus: "left" });
    expect((await bot.tap("recoverstars_" + id)).status).toBe(500);
    expect(bot.orders[0]?.delivery_status).not.toBe("delivered");
    expect(bot.calls.some(c => c.method === "createChatInviteLink")).toBe(false);
  });
  it("rejects recovery for a different VIP purchase", async () => {
    const bot = fixture([], { existingOrders: [{ ...order }], recoveryKind: "vip", subscription: { ...subscription, last_purchase_id: "other" } });
    expect((await bot.tap("recoverstars_" + id)).status).toBe(500);
    expect(bot.calls.some(c => c.method === "getChatMember" || c.method === "createChatInviteLink")).toBe(false);
  });
});

describe("Paid text recovery", () => {
  const id = "00000000-0000-4000-8000-000000000099";
  const order = { id, tg_user_id: "buyer", currency: "stars", status: "paid", delivery_status: "failed", product_id: productId, telegram_charge_id: "test-charge", updated_at: "2000-01-01T00:00:00Z" };
  it("sends a purchased text once for simultaneous recovery requests", async () => {
    const bot = fixture([], { existingOrders: [{ ...order }], recoveryKind: "text" });
    const results = await Promise.all([bot.tap("recoverstars_" + id), bot.tap("recoverstars_" + id)]);
    expect(results.map(r => r.status)).toEqual([200, 200]);
    expect(bot.orders[0]?.delivery_status).toBe("delivered");
    expect(bot.calls.filter(c => c.method === "sendMessage" && c.body.text === "Testtext")).toHaveLength(1);
    expect(bot.calls.some(c => c.method === "sendInvoice")).toBe(false);
  });
  it("does not confirm empty purchased text", async () => {
    const bot = fixture([], { existingOrders: [{ ...order }], recoveryKind: "emptyText" });
    expect((await bot.tap("recoverstars_" + id)).status).toBe(200);
    expect(bot.orders[0]?.delivery_status).toBe("failed");
    expect(bot.requests).not.toContain("PATCH purchases");
  });
});

describe("Supabase Telegram webhook · Stars retries", () => {
  it("retries a logged payment after a failed insert and delivers the charge once", async () => {
    const bot = fixture([], { recoveryKind: "text", failFirstPurchaseInsert: true });
    const payment = {
      update_id: 123,
      message: {
        chat: { id: telegramUser.id, type: "private" },
        from: telegramUser,
        successful_payment: {
          invoice_payload: "p:" + productId,
          telegram_payment_charge_id: "retry-charge",
          currency: "XTR",
          total_amount: 100,
        },
      },
    };

    expect((await bot.send(payment)).status).toBe(500);
    expect(bot.orders).toHaveLength(0);
    expect(await (await bot.send(payment)).json()).toMatchObject({ ok: true, paid: true });
    expect(await (await bot.send(payment)).json()).toMatchObject({
      ok: true,
      paid: true,
      duplicate: true,
      delivery_status: "delivered",
    });
    expect(bot.orders).toHaveLength(1);
    expect(bot.calls.filter(({ method, body }) => method === "sendMessage" && body.text === "Testtext"))
      .toHaveLength(1);
  });
});
