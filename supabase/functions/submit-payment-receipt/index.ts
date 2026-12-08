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

const normalizePhone = (value: unknown) =>
  String(value ?? "").replace(/[۰-۹]/g, d => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)))
    .replace(/[٠-٩]/g, d => String("٠١٢٣٤٥٦٧٨٩".indexOf(d))).replace(/\D/g, "");

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const url = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !serviceKey) return json({ error: "تنظیمات سرور کامل نیست." }, 500);

    const form = await req.formData();
    const orderNumber = String(form.get("order_number") ?? "").trim();
    const phone = normalizePhone(form.get("customer_phone"));
    const file = form.get("receipt");

    if (!/^\d{1,18}$/.test(orderNumber) || phone.length < 8) {
      return json({ error: "کد سفارش یا شماره تماس معتبر نیست." }, 400);
    }
    if (!(file instanceof File)) return json({ error: "تصویر رسید را انتخاب کنید." }, 400);
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
      return json({ error: "فرمت رسید باید JPG، PNG یا WebP باشد." }, 400);
    }
    if (file.size < 1 || file.size > 5 * 1024 * 1024) {
      return json({ error: "حجم تصویر باید حداکثر ۵ مگابایت باشد." }, 400);
    }

    const admin = createClient(url, serviceKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data: order, error: orderError } = await admin
      .from("orders")
      .select("id,customer_phone,payment_method,payment_test_mode,payment_status")
      .eq("order_number", Number(orderNumber))
      .maybeSingle();

    if (orderError) throw orderError;
    if (!order || normalizePhone(order.customer_phone) !== phone) {
      return json({ error: "سفارشی با این کد و شماره تماس پیدا نشد." }, 404);
    }
    if (order.payment_method !== "card_transfer") {
      return json({ error: "این سفارش برای پرداخت کارت‌به‌کارت ثبت نشده است." }, 409);
    }
    if (order.payment_test_mode) {
      return json({ error: "پرداخت هنوز آزمایشی است؛ فعلاً رسید واقعی ارسال نکنید." }, 409);
    }
    if (order.payment_status === "paid") {
      return json({ error: "این سفارش قبلاً به‌عنوان پرداخت‌شده تأیید شده است." }, 409);
    }

    const ext = file.type === "image/png" ? "png" : file.type === "image/webp" ? "webp" : "jpg";
    const path = order.id + "/" + crypto.randomUUID() + "." + ext;
    const { error: uploadError } = await admin.storage.from("payment-receipts")
      .upload(path, file, { contentType: file.type, upsert: false });
    if (uploadError) throw uploadError;

    const { error: updateError } = await admin.from("orders").update({
      payment_receipt_path: path,
      payment_status: "pending",
    }).eq("id", order.id);
    if (updateError) {
      await admin.storage.from("payment-receipts").remove([path]);
      throw updateError;
    }

    return json({ ok: true, message: "رسید دریافت شد و برای بررسی مدیر ارسال شد." }, 201);
  } catch (error) {
    console.error("submit-payment-receipt failed", error);
    return json({ error: error instanceof Error ? error.message : "بارگذاری رسید انجام نشد." }, 500);
  }
});
