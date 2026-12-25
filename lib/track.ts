"use client";

// First-party visitor tracking (see supabase/migrations/20261225_visitor_analytics.sql).
// Only an anonymous random ID is stored in the browser. Contact details are sent only
// when the visitor types them into the checkout form themselves.

const VISITOR_KEY = "astro-vid";
const SESSION_KEY = "astro-session";
const SESSION_IDLE_MS = 30 * 60 * 1000;

type SessionState = { id: string; last: number; pages: number; maxScroll: number };

function randomId() {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function safeGet(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private mode — tracking just becomes per-page */
  }
}

export function getVisitorId() {
  let id = safeGet(VISITOR_KEY);
  if (!id) {
    id = randomId();
    safeSet(VISITOR_KEY, id);
  }
  return id;
}

/** Current visit; a new one starts after 30 minutes without activity. */
export function getSession(): SessionState & { isNew: boolean } {
  const now = Date.now();
  let s: SessionState | null = null;
  try {
    s = JSON.parse(safeGet(SESSION_KEY) || "null");
  } catch {
    s = null;
  }
  const isNew = !s || now - s.last > SESSION_IDLE_MS;
  if (!s || isNew) s = { id: randomId(), last: now, pages: 0, maxScroll: 0 };
  return { ...s, isNew };
}

export function saveSession(s: SessionState) {
  safeSet(SESSION_KEY, JSON.stringify({ id: s.id, last: Date.now(), pages: s.pages, maxScroll: s.maxScroll }));
}

export function isBot() {
  if (typeof navigator === "undefined") return true;
  return /bot|crawl|spider|slurp|lighthouse|headless|facebookexternalhit|whatsapp\//i.test(navigator.userAgent);
}

/** Fire-and-forget POST to /api/track. Uses sendBeacon when the page is closing. */
export function sendTrack(payload: Record<string, unknown>, closing = false) {
  if (isBot()) return;
  const body = JSON.stringify(payload);
  try {
    if (closing && navigator.sendBeacon) {
      navigator.sendBeacon("/api/track", new Blob([body], { type: "application/json" }));
      return;
    }
    fetch("/api/track", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true,
    }).catch(() => {});
  } catch {
    /* never break the page for analytics */
  }
}

let contactTimer: ReturnType<typeof setTimeout> | undefined;

/** Called by the checkout form as the visitor types their details (debounced). */
export function trackCheckoutContact(contact: { name?: string; mobile?: string; email?: string }) {
  if (typeof window === "undefined") return;
  clearTimeout(contactTimer);
  contactTimer = setTimeout(() => {
    const mobile = (contact.mobile || "").replace(/\D/g, "");
    const email = (contact.email || "").trim();
    const validMobile = mobile.length >= 10;
    const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    if (!validMobile && !validEmail) return;
    const s = getSession();
    saveSession(s);
    sendTrack({
      type: "contact",
      sid: s.id,
      vid: getVisitorId(),
      name: (contact.name || "").trim() || undefined,
      mobile: validMobile ? mobile : undefined,
      email: validEmail ? email : undefined,
    });
  }, 1200);
}
