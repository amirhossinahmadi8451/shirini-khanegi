import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !serviceKey) return json({ error: "تنظیمات سرور کامل نیست." }, 500);

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const forwardedFor = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    const clientIp = req.headers.get("cf-connecting-ip")
      ?? req.headers.get("x-real-ip")
      ?? forwardedFor
      ?? "unknown";
    const encoder = new TextEncoder();
    const hmacKey = await crypto.subtle.importKey(
      "raw", encoder.encode(serviceKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
    );
    const digest = await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(clientIp));
    const ipHash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const { data: rateAllowed, error: rateError } = await admin.rpc("consume_order_rate_limit", {
      p_ip_hash: ipHash,
      p_limit: 12,
      p_window_seconds: 600,
    });
    if (rateError) throw rateError;
    if (!rateAllowed) return json({ error: "تعداد درخواست‌ها بیش از حد مجاز است. لطفاً ۱۰ دقیقه دیگر تلاش کنید." }, 429);

    const body = await req.json();
    if (typeof body?.website === "string" && body.website.trim() !== "") {
      return json({ ok: true, message: "درخواست ثبت شد." });
    }

    const customerName = String(body?.customer_name ?? "").trim().slice(0, 120);
    const customerPhone = String(body?.customer_phone ?? "").trim()
      .replace(/[۰-۹]/g, (digit) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(digit)))
      .replace(/[٠-٩]/g, (digit) => String("٠١٢٣٤٥٦٧٨٩".indexOf(digit)))
      .replace(/[^0-9+]/g, "").slice(0, 20);
    const customerEmail = body?.customer_email ? String(body.customer_email).trim().slice(0, 160) : null;
    const note = body?.customer_note ? String(body.customer_note).trim().slice(0, 1500) : null;
    const address = body?.delivery_address ? String(body.delivery_address).trim().slice(0, 500) : null;
    const fulfillment = ["pickup", "local_delivery", "shipping"].includes(body?.fulfillment)
      ? body.fulfillment
      : "pickup";
    const requestedDate = body?.requested_date ? String(body.requested_date) : null;
    const paymentMethod = ["card_transfer", "cash_on_delivery"].includes(body?.payment_method) ? body.payment_method : "cash_on_delivery";
    const paymentReference = body?.payment_reference ? String(body.payment_reference).trim().slice(0, 100) || null : null;
    const cleanAttribution = (value: unknown, max: number) => value == null ? null : String(value).trim().replace(/[<>\\"]/g, "").slice(0, max) || null;
    const marketingSource = cleanAttribution(body?.marketing_source, 80);
    const marketingMedium = cleanAttribution(body?.marketing_medium, 80);
    const campaignCode = cleanAttribution(body?.campaign_code, 40);
    const landingPath = cleanAttribution(body?.landing_path, 300);
    const referrerHost = cleanAttribution(body?.referrer_host, 120);
    const items = Array.isArray(body?.items) ? body.items : [];

    if (customerName.length < 2) return json({ error: "نام و نام خانوادگی را وارد کنید." }, 400);
    if (customerPhone.length < 8) return json({ error: "شماره تماس معتبر نیست." }, 400);
    if (items.length < 1 || items.length > 30) return json({ error: "سبد سفارش معتبر نیست." }, 400);
    if (fulfillment !== "pickup" && !address) return json({ error: "آدرس تحویل را وارد کنید." }, 400);
    const validRequestedDate = !requestedDate || (/^\d{4}-\d{2}-\d{2}$/.test(requestedDate) && !Number.isNaN(Date.parse(`${requestedDate}T00:00:00.000Z`)) && new Date(`${requestedDate}T00:00:00.000Z`).toISOString().slice(0, 10) === requestedDate);
    if (!validRequestedDate) return json({ error: "تاریخ درخواستی معتبر نیست." }, 400);

    const normalized = items.map((item: any) => ({
      product_id: String(item?.product_id ?? ""),
      quantity: Number(item?.quantity),
      item_note: item?.item_note ? String(item.item_note).trim().slice(0, 300) : null,
    }));
    if (normalized.some((x: any) => !x.product_id || !Number.isFinite(x.quantity) || x.quantity <= 0 || x.quantity > 1000)) {
      return json({ error: "مقدار یکی از محصولات معتبر نیست." }, 400);
    }

    const { data: settings, error: settingsError } = await admin
      .from("store_settings").select("accepts_orders, minimum_order_amount, payment_test_mode").eq("id", true).single();
    if (settingsError) throw settingsError;
    if (!settings.accepts_orders) return json({ error: "ثبت سفارش در حال حاضر غیرفعال است." }, 409);

    const ids = [...new Set(normalized.map((x: any) => x.product_id))];
    const { data: products, error: productsError } = await admin
      .from("products")
      .select("id,name,price,unit_label,minimum_quantity,pricing_mode,requires_quote,is_active")
      .in("id", ids).eq("is_active", true);
    if (productsError) throw productsError;
    if (!products || products.length !== ids.length) return json({ error: "یکی از محصولات دیگر قابل سفارش نیست." }, 400);

    let subtotal = 0;
    let requiresQuote = false;
    const orderLines = normalized.map((item: any) => {
      const product = products.find((p: any) => p.id === item.product_id);
      if (!product || item.quantity < Number(product.minimum_quantity) || (product.pricing_mode === "per_kg" && Math.abs(item.quantity * 2 - Math.round(item.quantity * 2)) > 0.000001) || (product.pricing_mode !== "per_kg" && !Number.isInteger(item.quantity))) {
        throw new Error("حداقل مقدار سفارش یکی از محصولات رعایت نشده است.");
      }
      const quote = Boolean(product.requires_quote) || product.price === null || product.pricing_mode === "quote";
      if (quote) requiresQuote = true;
      const unitPrice = quote ? null : Number(product.price);
      const lineTotal = quote ? null : Number((unitPrice! * item.quantity).toFixed(2));
      if (lineTotal !== null) subtotal += lineTotal;
      return {
        product_id: product.id,
        product_name: product.name,
        quantity: item.quantity,
        unit_label: product.unit_label,
        unit_price: unitPrice,
        line_total: lineTotal,
        item_note: item.item_note,
        requires_quote: quote,
      };
    });

    if (!requiresQuote && subtotal < Number(settings.minimum_order_amount)) {
      return json({ error: "مبلغ سفارش از حداقل مبلغ تعیین‌شده کمتر است." }, 400);
    }

    let customerId: string | null = null;
    const { data: existingCustomer } = await admin.from("customers")
      .select("id").eq("phone", customerPhone).maybeSingle();
    if (existingCustomer?.id) {
      customerId = existingCustomer.id;
      const { error } = await admin.from("customers").update({
        full_name: customerName, email: customerEmail,
      }).eq("id", customerId);
      if (error) throw error;
    } else {
      const { data, error } = await admin.from("customers").insert({
        full_name: customerName, phone: customerPhone, email: customerEmail,
      }).select("id").single();
      if (error) throw error;
      customerId = data.id;
    }

    const { data: order, error: orderError } = await admin.from("orders").insert({
      customer_id: customerId,
      customer_name: customerName,
      customer_phone: customerPhone,
      customer_email: customerEmail,
      fulfillment,
      delivery_address: address,
      requested_date: requestedDate,
      customer_note: note,
      payment_method: paymentMethod,
      payment_reference: paymentReference,
      payment_status: paymentMethod === "card_transfer" && settings.payment_test_mode === false && paymentReference ? "pending" : "unpaid",
      payment_test_mode: settings.payment_test_mode !== false,
      status: "pending_review",
      subtotal,
      total_amount: subtotal,
      requires_manual_quote: requiresQuote,
      marketing_source: marketingSource,
      marketing_medium: marketingMedium,
      campaign_code: campaignCode,
      landing_path: landingPath,
      referrer_host: referrerHost,
    }).select("id,order_number").single();
    if (orderError) throw orderError;

    const { error: itemsError } = await admin.from("order_items").insert(
      orderLines.map((line: any) => ({ ...line, order_id: order.id })),
    );
    if (itemsError) {
      await admin.from("orders").delete().eq("id", order.id);
      throw itemsError;
    }

    await admin.from("order_status_history").insert({
      order_id: order.id,
      new_status: "pending_review",
      note: "ثبت اولیه سفارش توسط مشتری",
    });

    return json({
      ok: true,
      order_number: order.order_number,
      requires_manual_quote: requiresQuote,
      message: requiresQuote
        ? "درخواست شما ثبت شد. برای اعلام قیمت نهایی با شما تماس می‌گیریم."
        : "سفارش شما ثبت شد و پس از بررسی با شما هماهنگ می‌کنیم.",
    }, 201);
  } catch (error) {
    console.error("submit-order failed", error);
    return json({ error: error instanceof Error ? error.message : "ثبت سفارش انجام نشد." }, 500);
  }
});