import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase-admin";

// Receives visitor events from components/VisitorTracker.tsx and the checkout form
// and stores them in site_sessions / page_views (see supabase/migrations/20261225_visitor_analytics.sql).
// Always answers 204 quickly: analytics must never slow down or break the shop.

const MAX_BODY = 8000;
const BOT_UA = /bot|crawl|spider|slurp|lighthouse|headless|facebookexternalhit|whatsapp\//i;

const str = (v: unknown, max = 300) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const int = (v: unknown, min: number, max: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined;
};
const id = (v: unknown) => (typeof v === "string" && /^[\w:.-]{6,80}$/.test(v) ? v : undefined);

function done() {
  return new NextResponse(null, { status: 204 });
}

export async function POST(req: NextRequest) {
  try {
    if (BOT_UA.test(req.headers.get("user-agent") || "")) return done();

    const raw = await req.text();
    if (!raw || raw.length > MAX_BODY) return done();
    const body = JSON.parse(raw) as Record<string, unknown>;

    const sid = id(body.sid);
    const vid = id(body.vid);
    if (!sid || !vid) return done();

    const now = new Date().toISOString();
    const supabase = createAdminClient();
    const session: Record<string, unknown> = { id: sid, visitor_id: vid, last_seen: now };

    switch (body.type) {
      case "page": {
        const path = str(body.path, 300) || "/";
        const pvid = id(body.pvid);
        session.last_path = path;
        session.pages_viewed = int(body.pages, 1, 10000) ?? 1;
        if (body.newSession) {
          session.landing_page = path;
          session.referrer = str(body.referrer, 500) || null;
          session.device = str(body.device, 20);
          session.utm_source = str(body.utm_source, 100);
          session.utm_medium = str(body.utm_medium, 100);
          session.utm_campaign = str(body.utm_campaign, 150);
        }
        if (body.checkout) session.reached_checkout = true;
        if (body.ordered) session.ordered = true;

        await supabase.from("site_sessions").upsert(session, { onConflict: "id" });
        if (pvid) {
          await supabase
            .from("page_views")
            .upsert({ id: pvid, session_id: sid, visitor_id: vid, path, updated_at: now }, { onConflict: "id" });
        }
        break;
      }

      case "scroll": {
        const pvid = id(body.pvid);
        const scroll = int(body.scroll, 0, 100);
        if (!pvid || scroll === undefined) break;
        session.max_scroll = int(body.sessionScroll, 0, 100) ?? scroll;
        await supabase.from("site_sessions").upsert(session, { onConflict: "id" });
        await supabase.from("page_views").update({ max_scroll: scroll, updated_at: now }).eq("id", pvid);
        break;
      }

      case "cart": {
        const items = Array.isArray(body.items) ? body.items.slice(0, 30) : [];
        const clean = items
          .map((i) => {
            const it = i as Record<string, unknown>;
            return {
              id: str(it.id, 80),
              name: str(it.name, 160) || "Item",
              price: Math.max(0, Number(it.price) || 0),
              qty: int(it.qty, 1, 999) ?? 1,
            };
          })
          .filter((i) => i.id);
        session.cart_items = clean;
        session.cart_count = clean.reduce((n, i) => n + i.qty, 0);
        session.cart_value = clean.reduce((n, i) => n + i.price * i.qty, 0);
        await supabase.from("site_sessions").upsert(session, { onConflict: "id" });
        break;
      }

      case "contact": {
        const mobile = str(body.mobile, 15)?.replace(/\D/g, "");
        const email = str(body.email, 200);
        if (mobile && mobile.length >= 10) session.contact_mobile = mobile;
        if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) session.contact_email = email.toLowerCase();
        const name = str(body.name, 120);
        if (name) session.contact_name = name;
        if (!session.contact_mobile && !session.contact_email) break;
        session.reached_checkout = true;
        await supabase.from("site_sessions").upsert(session, { onConflict: "id" });
        break;
      }
    }
  } catch {
    // ignore — tables not created yet, bad JSON, network, etc.
  }
  return done();
}
