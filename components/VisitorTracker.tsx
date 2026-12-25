"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { useStore } from "./StoreProvider";
import { getSession, getVisitorId, saveSession, sendTrack, isBot } from "@/lib/track";

/* Records each visit for the admin Analytics page: pages opened, how far down each
   page the visitor scrolled, the cart, and whether they reached checkout / ordered.
   Admin pages are never tracked. Nothing here can break the shop: every call is
   fire-and-forget. */

function scrollPercent() {
  const doc = document.documentElement;
  const max = doc.scrollHeight - window.innerHeight;
  if (max <= 0) return 100;
  return Math.min(100, Math.max(0, Math.round((window.scrollY / max) * 100)));
}

// Guards against counting the same page twice (React can run effects twice)
let lastPage: { path: string; at: number; pvid: string } | null = null;

export default function VisitorTracker() {
  const pathname = usePathname() || "/";
  const { cart } = useStore();

  const pageViewId = useRef<string | null>(null);
  const pageMax = useRef(0);
  const sentMax = useRef(0);

  const skip = pathname.startsWith("/admin");

  // New page opened
  useEffect(() => {
    if (skip || isBot()) return;

    const s = getSession();
    const vid = getVisitorId();
    const repeat = lastPage && lastPage.path === pathname && Date.now() - lastPage.at < 1500;
    if (!repeat) s.pages += 1;
    saveSession(s);

    const pvid = repeat && lastPage ? lastPage.pvid : `${s.id}:${Date.now().toString(36)}`;
    lastPage = { path: pathname, at: Date.now(), pvid };
    pageViewId.current = pvid;
    pageMax.current = scrollPercent();
    sentMax.current = 0;

    const params = new URLSearchParams(window.location.search);
    const ua = navigator.userAgent;
    const device = /iPad|Tablet/i.test(ua) ? "tablet" : /Mobi|Android|iPhone/i.test(ua) ? "mobile" : "desktop";

    if (!repeat) sendTrack({
      type: "page",
      sid: s.id,
      vid,
      pvid,
      path: pathname,
      pages: s.pages,
      newSession: s.isNew,
      referrer: s.isNew ? document.referrer || null : undefined,
      utm_source: params.get("utm_source") || undefined,
      utm_medium: params.get("utm_medium") || undefined,
      utm_campaign: params.get("utm_campaign") || undefined,
      device,
      checkout: pathname.startsWith("/checkout") || undefined,
      ordered: pathname.startsWith("/order-confirmation") || undefined,
    });

    const flushScroll = (closing = false) => {
      if (pageMax.current <= sentMax.current || pageViewId.current !== pvid) return;
      sentMax.current = pageMax.current;
      const sess = getSession();
      sess.maxScroll = Math.max(sess.maxScroll, pageMax.current);
      saveSession(sess);
      sendTrack({ type: "scroll", sid: sess.id, vid, pvid, scroll: pageMax.current, sessionScroll: sess.maxScroll }, closing);
    };

    let ticking = false;
    const onScroll = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        pageMax.current = Math.max(pageMax.current, scrollPercent());
      });
    };
    const onHide = () => {
      if (document.visibilityState === "hidden") flushScroll(true);
    };

    window.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("visibilitychange", onHide);
    const onPageHide = () => flushScroll(true);
    window.addEventListener("pagehide", onPageHide);
    const interval = window.setInterval(() => flushScroll(), 10000);

    return () => {
      flushScroll(true);
      window.clearInterval(interval);
      window.removeEventListener("scroll", onScroll);
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [pathname, skip]);

  // Cart changes (debounced), so the admin can see carts left behind
  const firstCart = useRef(true);
  useEffect(() => {
    if (skip || isBot()) return;
    const t = window.setTimeout(() => {
      // skip the initial load from localStorage of an already-empty cart
      if (firstCart.current && cart.length === 0) {
        firstCart.current = false;
        return;
      }
      firstCart.current = false;
      const s = getSession();
      saveSession(s);
      sendTrack({
        type: "cart",
        sid: s.id,
        vid: getVisitorId(),
        items: cart.slice(0, 30).map((i) => ({ id: i.id, name: i.name, price: i.price, qty: i.quantity })),
      });
    }, 1500);
    return () => window.clearTimeout(t);
  }, [cart, skip]);

  return null;
}
