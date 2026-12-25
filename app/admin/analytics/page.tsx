"use client";

import { useEffect, useMemo, useState } from "react";
import AdminGuard from "@/components/AdminGuard";
import { createClient } from "@/utils/supabase/client";

/* Admin → Analytics
   Visitors, how far they scroll, what they put in the cart, and the carts left
   behind — with the name / mobile / email the visitor typed at checkout, so the
   store can follow up on WhatsApp. Data comes from site_sessions + page_views
   (supabase/migrations/20261225_visitor_analytics.sql). */

type CartLine = { id: string; name: string; price: number; qty: number };

type Session = {
  id: string;
  visitor_id: string;
  first_seen: string;
  last_seen: string;
  landing_page: string | null;
  last_path: string | null;
  referrer: string | null;
  utm_source: string | null;
  device: string | null;
  pages_viewed: number;
  max_scroll: number;
  cart_items: CartLine[] | null;
  cart_count: number;
  cart_value: number;
  reached_checkout: boolean;
  contact_name: string | null;
  contact_mobile: string | null;
  contact_email: string | null;
  ordered: boolean;
};

type PageView = { path: string; max_scroll: number; created_at: string };

const RANGES = [
  { key: "today", label: "Today", days: 0 },
  { key: "7d", label: "7 days", days: 7 },
  { key: "30d", label: "30 days", days: 30 },
  { key: "90d", label: "90 days", days: 90 },
] as const;

type RangeKey = (typeof RANGES)[number]["key"];

const ABANDON_AFTER_MS = 30 * 60 * 1000; // a cart counts as "left" after 30 quiet minutes

function rangeStart(key: RangeKey) {
  const d = new Date();
  const r = RANGES.find((x) => x.key === key)!;
  if (r.days === 0) {
    d.setHours(0, 0, 0, 0);
  } else {
    d.setDate(d.getDate() - r.days);
  }
  return d;
}

function sourceOf(s: Session) {
  if (s.utm_source) return s.utm_source.toLowerCase();
  if (!s.referrer) return "Direct / WhatsApp / app";
  try {
    const host = new URL(s.referrer).hostname.replace(/^www\./, "").replace(/^m\./, "").replace(/^l\./, "");
    if (/astrodisha/.test(host)) return "Direct / WhatsApp / app";
    if (/google\./.test(host)) return "Google";
    if (/facebook|fb\.|messenger/.test(host)) return "Facebook";
    if (/instagram/.test(host)) return "Instagram";
    if (/youtube|youtu\.be/.test(host)) return "YouTube";
    return host;
  } catch {
    return "Other";
  }
}

function prettyPath(path: string | null) {
  if (!path || path === "/") return "Homepage";
  if (path.startsWith("/product/")) return "Product: " + decodeURIComponent(path.slice(9)).replace(/-[a-z0-9]{8,}$/i, "").replace(/-/g, " ");
  if (path === "/shop") return "Shop (all products)";
  if (path === "/cart") return "Cart";
  if (path === "/checkout") return "Checkout";
  if (path.startsWith("/order-confirmation")) return "Order confirmation";
  return decodeURIComponent(path.slice(1)).replace(/-/g, " ");
}

function timeAgo(iso: string) {
  const diff = Date.now() - new Date(iso).getTime();
  const m = Math.round(diff / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hr ago`;
  const d = Math.round(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

function waLink(s: Session) {
  if (!s.contact_mobile) return null;
  const digits = s.contact_mobile.replace(/\D/g, "");
  const full = digits.length === 10 ? "91" + digits : digits;
  const items = (s.cart_items || []).map((i) => i.name).slice(0, 3).join(", ");
  const msg = `Namaste${s.contact_name ? " " + s.contact_name.split(" ")[0] : ""} 🙏 This is ASTRODISHA. You left ${
    items || "a few items"
  } in your cart. Can we help you complete your order?`;
  return `https://wa.me/${full}?text=${encodeURIComponent(msg)}`;
}

const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0);

export default function AnalyticsPage() {
  return (
    <AdminGuard>
      <Analytics />
    </AdminGuard>
  );
}

function Analytics() {
  const supabase = createClient();
  const [range, setRange] = useState<RangeKey>("7d");
  const [sessions, setSessions] = useState<Session[]>([]);
  const [views, setViews] = useState<PageView[]>([]);
  const [loading, setLoading] = useState(true);
  const [missingTables, setMissingTables] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [onlyWithContact, setOnlyWithContact] = useState(true);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setErrorMsg("");
      const from = rangeStart(range).toISOString();

      const [sRes, vRes] = await Promise.all([
        supabase
          .from("site_sessions")
          .select(
            "id, visitor_id, first_seen, last_seen, landing_page, last_path, referrer, utm_source, device, pages_viewed, max_scroll, cart_items, cart_count, cart_value, reached_checkout, contact_name, contact_mobile, contact_email, ordered"
          )
          .gte("last_seen", from)
          .order("last_seen", { ascending: false })
          .limit(5000),
        supabase
          .from("page_views")
          .select("path, max_scroll, created_at")
          .gte("created_at", from)
          .order("created_at", { ascending: false })
          .limit(20000),
      ]);

      if (cancelled) return;

      const err = sRes.error || vRes.error;
      if (err) {
        // keep the real error so the setup card can show it
        setErrorMsg(err.message || "Unknown error");
        if (/site_sessions|page_views|does not exist|schema cache|permission denied/i.test(err.message || "")) {
          setMissingTables(true);
        }
        setLoading(false);
        return;
      }

      setMissingTables(false);
      setSessions((sRes.data as unknown as Session[]) || []);
      setViews((vRes.data as unknown as PageView[]) || []);
      setLoading(false);
    }
    load();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [range]);

  const stats = useMemo(() => {
    const visitors = new Set(sessions.map((s) => s.visitor_id)).size;
    const visits = sessions.length;
    const pageViews = views.length;
    const avgScroll = pageViews ? Math.round(views.reduce((n, v) => n + v.max_scroll, 0) / pageViews) : 0;
    const onePage = sessions.filter((s) => s.pages_viewed <= 1).length;
    const withCart = sessions.filter((s) => s.cart_count > 0 || s.ordered).length;
    const checkout = sessions.filter((s) => s.reached_checkout || s.ordered).length;
    const ordered = sessions.filter((s) => s.ordered).length;
    const now = Date.now();
    const abandoned = sessions.filter(
      (s) => !s.ordered && s.cart_count > 0 && now - new Date(s.last_seen).getTime() > ABANDON_AFTER_MS
    );
    const abandonedValue = abandoned.reduce((n, s) => n + Number(s.cart_value || 0), 0);
    const abandonedWithContact = abandoned.filter((s) => s.contact_mobile || s.contact_email);

    // Scroll depth reached on pages
    const depth = [25, 50, 75, 90].map((d) => ({
      label: d === 90 ? "End of page" : `${d}% of page`,
      value: pct(views.filter((v) => v.max_scroll >= d).length, pageViews),
    }));

    // Top pages
    const pageMap = new Map<string, { views: number; scroll: number }>();
    for (const v of views) {
      const key = v.path.startsWith("/order-confirmation") ? "/order-confirmation" : v.path;
      const e = pageMap.get(key) || { views: 0, scroll: 0 };
      e.views += 1;
      e.scroll += v.max_scroll;
      pageMap.set(key, e);
    }
    const topPages = [...pageMap.entries()]
      .map(([path, e]) => ({ path, views: e.views, scroll: Math.round(e.scroll / e.views) }))
      .sort((a, b) => b.views - a.views)
      .slice(0, 10);

    // Sources and devices
    const count = (arr: string[]) =>
      [...arr.reduce((m, k) => m.set(k, (m.get(k) || 0) + 1), new Map<string, number>()).entries()]
        .map(([k, n]) => ({ k, n }))
        .sort((a, b) => b.n - a.n);
    const sources = count(sessions.map(sourceOf)).slice(0, 6);
    const devices = count(sessions.map((s) => s.device || "unknown"));

    // Visitors per day
    const days: { day: string; n: number }[] = [];
    const start = rangeStart(range);
    const dayCount = Math.max(1, Math.round((Date.now() - start.getTime()) / 86400000));
    const byDay = new Map<string, Set<string>>();
    for (const s of sessions) {
      const key = new Date(s.first_seen).toLocaleDateString("en-CA");
      if (!byDay.has(key)) byDay.set(key, new Set());
      byDay.get(key)!.add(s.visitor_id);
    }
    for (let i = dayCount - 1; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = d.toLocaleDateString("en-CA");
      days.push({ day: key, n: byDay.get(key)?.size || 0 });
    }

    return {
      visitors,
      visits,
      pageViews,
      avgScroll,
      onePage,
      withCart,
      checkout,
      ordered,
      abandoned,
      abandonedValue,
      abandonedWithContact,
      depth,
      topPages,
      sources,
      devices,
      days,
    };
  }, [sessions, views, range]);

  const leftCarts = onlyWithContact ? stats.abandonedWithContact : stats.abandoned;

  return (
    <div className="mx-auto max-w-[1180px] px-4 py-6 sm:px-8 sm:py-10">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-[0.24em] text-[#a9843f]">Website</p>
          <h1 className="astro-serif mt-1 text-[34px] leading-tight text-[#241046] sm:text-[42px]">Analytics</h1>
          <p className="mt-1 text-[14px] text-[#6a5d70]">Who visited, how far they scrolled, and carts left behind.</p>
        </div>
        <div className="flex rounded-full border border-[#E7DDCF] bg-white p-1" role="tablist" aria-label="Date range">
          {RANGES.map((r) => (
            <button
              key={r.key}
              type="button"
              role="tab"
              aria-selected={range === r.key}
              onClick={() => setRange(r.key)}
              className={`rounded-full px-4 py-2 text-[13px] font-semibold transition ${
                range === r.key ? "bg-[#2d1155] text-white" : "text-[#6a5d70] hover:text-[#241046]"
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>

      {missingTables ? (
        <SetupCard error={errorMsg} />
      ) : errorMsg ? (
        <p className="mt-8 rounded-2xl border border-[#E7DDCF] bg-white p-5 text-[14px] text-[#b4664a]">
          Could not load analytics: {errorMsg}
        </p>
      ) : loading ? (
        <div className="mt-8 grid grid-cols-2 gap-3 lg:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="astro-skeleton h-[104px] rounded-[22px]" />
          ))}
        </div>
      ) : (
        <>
          {/* KEY NUMBERS */}
          <div className="mt-8 grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
            <Stat label="Visitors" value={stats.visitors} hint={`${stats.visits} visits`} />
            <Stat label="Pages viewed" value={stats.pageViews} hint={`${stats.visits ? (stats.pageViews / stats.visits).toFixed(1) : 0} per visit`} />
            <Stat label="Avg. scroll" value={`${stats.avgScroll}%`} hint="of each page" />
            <Stat label="Left after 1 page" value={`${pct(stats.onePage, stats.visits)}%`} hint={`${stats.onePage} visits`} />
            <Stat label="Added to cart" value={stats.withCart} hint={`${pct(stats.withCart, stats.visits)}% of visits`} />
            <Stat label="Reached checkout" value={stats.checkout} hint={`${pct(stats.checkout, stats.visits)}% of visits`} />
            <Stat label="Orders" value={stats.ordered} hint={`${pct(stats.ordered, stats.visits)}% of visits`} />
            <Stat
              label="Left with cart"
              value={stats.abandoned.length}
              hint={`₹${Math.round(stats.abandonedValue).toLocaleString("en-IN")} in carts`}
              highlight={stats.abandoned.length > 0}
            />
          </div>

          {/* CARTS LEFT BEHIND */}
          <section className="mt-8 rounded-[24px] border border-[#E7DDCF] bg-white p-4 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="astro-serif text-[26px] text-[#241046]">Carts left behind</h2>
                <p className="text-[13px] text-[#6a5d70]">
                  {stats.abandonedWithContact.length} with mobile / email typed at checkout ·{" "}
                  {stats.abandoned.length - stats.abandonedWithContact.length} anonymous
                </p>
              </div>
              <label className="flex cursor-pointer items-center gap-2 text-[13px] text-[#241046]">
                <input
                  type="checkbox"
                  checked={onlyWithContact}
                  onChange={(e) => setOnlyWithContact(e.target.checked)}
                  className="h-4 w-4 accent-[#2d1155]"
                />
                Only with contact details
              </label>
            </div>

            {leftCarts.length === 0 ? (
              <p className="mt-6 rounded-2xl bg-[#F9F6F1] p-5 text-center text-[14px] text-[#6a5d70]">
                {onlyWithContact
                  ? "No carts with contact details left behind in this period."
                  : "No carts left behind in this period."}
              </p>
            ) : (
              <div className="mt-5 space-y-3">
                {leftCarts.slice(0, 200).map((s) => {
                  const wa = waLink(s);
                  return (
                    <div
                      key={s.id}
                      className="flex flex-col gap-3 rounded-2xl border border-[#E7DDCF] p-4 sm:flex-row sm:items-center"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                          <span className="text-[15px] font-semibold text-[#241046]">
                            {s.contact_name || (s.contact_mobile || s.contact_email ? "Customer" : "Anonymous visitor")}
                          </span>
                          {s.contact_mobile && <span className="text-[13px] text-[#241046]">📞 {s.contact_mobile}</span>}
                          {s.contact_email && <span className="text-[13px] text-[#241046]">✉️ {s.contact_email}</span>}
                          <span className="text-[12px] text-[#6a5d70]">· {timeAgo(s.last_seen)}</span>
                        </div>
                        <p className="mt-1 text-[13px] text-[#4a4453]">
                          {(s.cart_items || []).map((i) => `${i.name} × ${i.qty}`).join(", ") || "Cart items"}
                        </p>
                        <p className="mt-0.5 text-[12px] text-[#6a5d70]">
                          ₹{Number(s.cart_value || 0).toLocaleString("en-IN")} · {s.reached_checkout ? "reached checkout" : "did not open checkout"} ·
                          last on {prettyPath(s.last_path)} · {sourceOf(s)} · {s.device || "device ?"}
                        </p>
                      </div>
                      {(wa || s.contact_mobile || s.contact_email) && (
                        <div className="flex shrink-0 gap-2">
                          {wa && (
                            <a
                              href={wa}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex h-10 items-center rounded-full bg-[#25D366] px-4 text-[13px] font-semibold text-[#06290f]"
                            >
                              WhatsApp
                            </a>
                          )}
                          {s.contact_mobile && (
                            <a
                              href={`tel:${s.contact_mobile}`}
                              className="inline-flex h-10 items-center rounded-full border border-[#E7DDCF] px-4 text-[13px] font-semibold text-[#241046]"
                            >
                              Call
                            </a>
                          )}
                          {s.contact_email && (
                            <a
                              href={`mailto:${s.contact_email}?subject=${encodeURIComponent("Your ASTRODISHA cart")}`}
                              className="inline-flex h-10 items-center rounded-full border border-[#E7DDCF] px-4 text-[13px] font-semibold text-[#241046]"
                            >
                              Email
                            </a>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <div className="mt-6 grid gap-6 lg:grid-cols-2">
            {/* VISITORS PER DAY */}
            {stats.days.length > 1 && (
              <Card title="Visitors per day">
                <div className="flex h-40 items-end gap-1">
                  {stats.days.map((d) => {
                    const max = Math.max(1, ...stats.days.map((x) => x.n));
                    return (
                      <div key={d.day} className="group relative flex h-full flex-1 flex-col justify-end">
                        <div
                          className="rounded-t-md bg-[#2d1155] transition group-hover:bg-[#a9843f]"
                          style={{ height: `${Math.max(2, (d.n / max) * 100)}%` }}
                          title={`${d.day}: ${d.n} visitors`}
                        />
                      </div>
                    );
                  })}
                </div>
                <div className="mt-2 flex justify-between text-[11px] text-[#6a5d70]">
                  <span>{stats.days[0].day}</span>
                  <span>{stats.days[stats.days.length - 1].day}</span>
                </div>
              </Card>
            )}

            {/* SCROLL DEPTH */}
            <Card title="How far people scroll">
              <div className="space-y-3">
                {stats.depth.map((d) => (
                  <Bar key={d.label} label={d.label} value={d.value} suffix="% of page views" />
                ))}
              </div>
            </Card>

            {/* FUNNEL */}
            <Card title="Visit → order">
              <div className="space-y-3">
                <Bar label="Visited" value={100} suffix={`${stats.visits} visits`} raw />
                <Bar label="Added to cart" value={pct(stats.withCart, stats.visits)} suffix={`${stats.withCart}`} />
                <Bar label="Reached checkout" value={pct(stats.checkout, stats.visits)} suffix={`${stats.checkout}`} />
                <Bar label="Ordered" value={pct(stats.ordered, stats.visits)} suffix={`${stats.ordered}`} />
              </div>
            </Card>

            {/* SOURCES + DEVICES */}
            <Card title="Where visitors come from">
              <div className="space-y-3">
                {stats.sources.length === 0 && <p className="text-[13px] text-[#6a5d70]">No visits yet.</p>}
                {stats.sources.map((s) => (
                  <Bar key={s.k} label={s.k} value={pct(s.n, stats.visits)} suffix={`${s.n}`} />
                ))}
              </div>
              {stats.devices.length > 0 && (
                <p className="mt-4 text-[12.5px] text-[#6a5d70]">
                  Devices: {stats.devices.map((d) => `${d.k} ${pct(d.n, stats.visits)}%`).join(" · ")}
                </p>
              )}
            </Card>
          </div>

          {/* TOP PAGES */}
          <Card title="Most viewed pages" className="mt-6">
            {stats.topPages.length === 0 ? (
              <p className="text-[13px] text-[#6a5d70]">No page views yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-[13.5px]">
                  <thead>
                    <tr className="text-[11px] uppercase tracking-[0.12em] text-[#6a5d70]">
                      <th className="py-2 pr-4 font-semibold">Page</th>
                      <th className="py-2 pr-4 font-semibold">Views</th>
                      <th className="py-2 font-semibold">Avg. scroll</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stats.topPages.map((p) => (
                      <tr key={p.path} className="border-t border-[#F0E8DC]">
                        <td className="py-2.5 pr-4 capitalize text-[#241046]">{prettyPath(p.path)}</td>
                        <td className="py-2.5 pr-4 text-[#241046]">{p.views}</td>
                        <td className="py-2.5 text-[#241046]">{p.scroll}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <p className="mt-6 text-center text-[12px] text-[#6a5d70]">
            Visitors are counted with an anonymous ID. Name, mobile and email appear only when the visitor typed them at
            checkout. A cart counts as &ldquo;left&rdquo; after 30 minutes without activity.
          </p>
        </>
      )}
    </div>
  );
}

function Stat({
  label,
  value,
  hint,
  highlight = false,
}: {
  label: string;
  value: number | string;
  hint?: string;
  highlight?: boolean;
}) {
  return (
    <div className={`rounded-[22px] border p-4 sm:p-5 ${highlight ? "border-[#c6a15b] bg-[#fbf3df]" : "border-[#E7DDCF] bg-white"}`}>
      <p className="text-[12px] font-medium text-[#6a5d70]">{label}</p>
      <p className="astro-serif mt-2 text-[34px] leading-none text-[#241046]">
        {typeof value === "number" ? value.toLocaleString("en-IN") : value}
      </p>
      {hint && <p className="mt-2 text-[12px] text-[#6a5d70]">{hint}</p>}
    </div>
  );
}

function Card({ title, children, className = "" }: { title: string; children: React.ReactNode; className?: string }) {
  return (
    <section className={`rounded-[24px] border border-[#E7DDCF] bg-white p-4 sm:p-6 ${className}`}>
      <h2 className="astro-serif mb-4 text-[22px] text-[#241046]">{title}</h2>
      {children}
    </section>
  );
}

function Bar({ label, value, suffix, raw = false }: { label: string; value: number; suffix?: string; raw?: boolean }) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 text-[13px]">
        <span className="text-[#241046]">{label}</span>
        <span className="shrink-0 text-[#6a5d70]">
          {raw ? suffix : `${value}%${suffix ? " · " + suffix : ""}`}
        </span>
      </div>
      <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-[#F3EDE4]">
        <div className="h-full rounded-full bg-[#2d1155]" style={{ width: `${Math.min(100, value)}%` }} />
      </div>
    </div>
  );
}

function SetupCard({ error }: { error?: string }) {
  return (
    <div className="mt-8 rounded-[24px] border border-[#c6a15b] bg-[#fbf3df] p-6">
      <h2 className="astro-serif text-[26px] text-[#241046]">One-time setup needed</h2>
      <p className="mt-2 text-[14px] leading-6 text-[#4a4453]">
        Run the analytics SQL once in Supabase → <strong>SQL Editor</strong> → New query → paste → Run. The SQL is in the
        project at <code className="rounded bg-white px-1.5 py-0.5">supabase/migrations/20261225_visitor_analytics.sql</code>.
        Tracking starts immediately after that. If you already ran it and still see this, also run:
      </p>
      <pre className="mt-3 overflow-x-auto rounded-xl bg-white p-3 text-[12px] leading-5 text-[#241046]">
{`grant select on public.site_sessions, public.page_views to authenticated;
grant select, insert, update, delete on public.site_sessions, public.page_views to service_role;
notify pgrst, 'reload schema';`}
      </pre>
      {error && (
        <p className="mt-3 text-[12px] text-[#b4664a]">
          Error from Supabase: <code>{error}</code>
        </p>
      )}
    </div>
  );
}
