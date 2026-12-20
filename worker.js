/**
 * Posthaste — order pipe Worker
 * =============================
 * A single-file Cloudflare Worker. Paste this whole file into the
 * Cloudflare dashboard Worker editor. No build step, no dependencies.
 *
 * Bindings / env it expects:
 *   ORDERS                KV namespace binding (order storage; also
 *                         holds the rate-limit counters and any
 *                         uploaded documents, under doc:<order id>)
 *   API_KEYS              plain var (optional): comma-separated bearer
 *                         keys, e.g. "key1,key2". Ordering is OPEN — no
 *                         key is required. Callers that present a valid
 *                         key are marked as keyed and get higher rate
 *                         limits (100/hour, 500/day vs 10/hour, 50/day).
 *   ADMIN_KEY             secret: key for the /admin fulfillment queue
 *   STRIPE_SECRET_KEY     secret (optional): if unset, orders are stored
 *                         and returned with payment: "not_configured"
 *   STRIPE_WEBHOOK_SECRET secret: verifies /webhooks/stripe calls
 *
 * Routes:
 *   POST /v1/letters              submit an order (open; key optional)
 *   POST /mcp                     MCP server (Streamable HTTP, stateless)
 *   POST /webhooks/stripe         Stripe webhook -> marks orders paid
 *   GET  /admin?key=ADMIN_KEY     fulfillment queue (HTML)
 *   POST /admin/orders/{id}/mailed  mark an order mailed (admin auth)
 *   GET  /admin/orders/{id}/document download an uploaded document (admin auth)
 *   GET  /health                  { ok: true }
 */

/* ------------------------------------------------------------------ */
/* Pricing rules (all amounts in US cents)                             */
/*                                                                     */
/*   Letter:  base 495                                                 */
/*            + 40 per page beyond the first 3 pages                   */
/*            + 200 for handwritten style                              */
/*            + 250 for same-day speed                                 */
/*            + 200 if international                                   */
/*   Postcard: 1495 flat (style / speed / pages are ignored)            */
/*            + 200 if international                                   */
/*                                                                     */
/*   One printed page holds roughly 3,000 characters of body text.     */
/*   International letters are capped at 4 pages so they stay under    */
/*   the 1 oz Global Forever postage rate. Postcard bodies are         */
/*   capped at 600 characters so the handwriting fits on the card.     */
/* ------------------------------------------------------------------ */

const PRICE = {
  letterBase: 495,
  extraPage: 40,
  includedPages: 3,
  handwritten: 200,
  sameDay: 250,
  international: 200,
  postcardBase: 1495,
  cardBase: 795,
  giftHandling: 500,
};

const CHARS_PER_PAGE = 3000;
const MAX_INTERNATIONAL_PAGES = 4;
const MAX_POSTCARD_CHARS = 600;
const MAX_CARD_CHARS = 400;
const MAX_BODY_CHARS = 20000; // hard cap for any order, any format
const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024; // 10 MB uploaded-document cap
const MAX_DOCUMENT_PAGES = 20; // domestic document letters (international stays at 4)
const DOCUMENT_TTL_SECONDS = 90 * 24 * 60 * 60; // uploaded files are kept 90 days

const FORMATS = ["letter", "postcard", "card", "gift"];
const CARD_DESIGNS = ["classic", "botanical", "postmark"];
const GIFT_DESIGNS = ["moon", "botanical", "classic"];
const GIFT_BOOKS = {
  moon: { title: "Goodnight Moon", price: 899 },
  caterpillar: { title: "The Very Hungry Caterpillar", price: 699 },
  guess: { title: "Guess How Much I Love You", price: 799 },
  wonderful: { title: "The Wonderful Things You Will Be", price: 1099 },
  giraffes: { title: "Giraffes Can't Dance", price: 799 },
};
const STYLES = ["typed", "handwritten", "formal"];
const SPEEDS = ["next_business_day", "same_day", "ships_in_5_7_business_days"];

export function pagesFor(text) {
  return Math.max(1, Math.ceil((text || "").length / CHARS_PER_PAGE));
}

/* ------------------------------------------------------------------ */
/* Uploaded documents                                                  */
/*                                                                     */
/*   A letter can carry a document instead of typed text. PDFs are     */
/*   printed exactly as uploaded and priced by their real page count;  */
/*   TXT / MD files are decoded and typeset as the letter text; an     */
/*   image (JPG or PNG) prints as one full page and counts as one      */
/*   page.                                                             */
/*   Documents arrive as multipart file uploads on /v1/letters or as   */
/*   base64 (document_base64) on the JSON API and the MCP tool. The    */
/*   bytes live in KV under doc:<order id>; the order record keeps     */
/*   only the metadata, and the fulfillment queue links a download.    */
/* ------------------------------------------------------------------ */

export function base64ToBytes(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  if (!clean || /[^A-Za-z0-9+/=]/.test(clean)) {
    throw new Error("document_base64 is not valid base64.");
  }
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes) {
  let bin = "";
  const CHUNK = 32768;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function isPdfBytes(bytes) {
  return (
    !!bytes &&
    bytes.length >= 4 &&
    bytes[0] === 0x25 && // %
    bytes[1] === 0x50 && // P
    bytes[2] === 0x44 && // D
    bytes[3] === 0x46 // F
  );
}

/**
 * Sniff an uploaded image by its magic bytes. Returns the real
 * content type ("image/jpeg" or "image/png"), or null when the
 * bytes are neither. Detection is by content, never by file name,
 * so a renamed file cannot slip a different format past validation.
 */
export function imageContentType(bytes) {
  if (!bytes || bytes.length < 3) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && // \x89
    bytes[1] === 0x50 && // P
    bytes[2] === 0x4e && // N
    bytes[3] === 0x47 && // G
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  )
    return "image/png";
  return null;
}

/**
 * Count the pages of a PDF without a full parser: the page tree's
 * /Count (the largest one wins, that is the root) when it can be
 * found in the raw bytes, otherwise the number of /Type /Page dicts.
 * Returns null when neither shows up (heavily compressed PDFs), so
 * the caller can reject the file instead of guessing a price.
 */
export function pdfPageCount(bytes) {
  if (!bytes || !bytes.length) return null;
  let text = "";
  const CHUNK = 65536;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    text += String.fromCharCode(...bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
  }
  let count = null;
  for (const m of text.matchAll(/\/Count\s+(\d+)/g)) {
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && (count === null || n > count)) count = n;
  }
  if (count) return count;
  const pageDicts = (text.match(/\/Type\s*\/Page(?![a-zA-Z])/g) || []).length;
  return pageDicts > 0 ? pageDicts : null;
}

function sanitizeFilename(name, fallback) {
  const clean = String(name || "")
    .split(/[\\/]/)
    .pop()
    .replace(/[^A-Za-z0-9._ -]/g, "_")
    .slice(0, 120)
    .trim();
  return clean || fallback;
}

function isUnitedStates(country) {
  if (!country) return false;
  const c = String(country).trim().toLowerCase();
  return ["us", "usa", "u.s.", "u.s.a.", "united states", "united states of america"].includes(c);
}

/**
 * Validate a raw order payload and normalize it.
 * Returns { valid, errors: string[], value } — value is only
 * meaningful when valid is true.
 */
export function validateOrder(input) {
  const errors = [];
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { valid: false, errors: ["Request body must be a JSON object."], value: null };
  }

  const str = (v) => (typeof v === "string" ? v.trim() : "");
  const value = {
    to_name: str(input.to_name),
    to_address: str(input.to_address),
    from_name: str(input.from_name),
    from_address: str(input.from_address),
    body: typeof input.body === "string" ? input.body : "",
    format: str(input.format) || "letter",
    to_country: str(input.to_country),
    style: str(input.style) || "typed",
    speed: str(input.speed) || "next_business_day",
    postcard_origin: str(input.postcard_origin),
    design: str(input.design),
    book: str(input.book),
  };

  // Uploaded document (bytes are normalized by createOrder; a raw
  // document_base64 never reaches this function). A PDF is printed
  // exactly as uploaded; an image prints as one full page; a text
  // file becomes the letter body.
  const docBytes = input.document_bytes instanceof Uint8Array ? input.document_bytes : null;
  let document = null;
  if (docBytes) {
    if (value.format !== "letter") {
      errors.push("Documents can only be sent as letters — postcards and cards take a typed message instead.");
    }
    if (docBytes.length === 0) {
      errors.push("The uploaded document is empty.");
    } else if (docBytes.length > MAX_DOCUMENT_BYTES) {
      errors.push(
        `The uploaded document is ${(docBytes.length / (1024 * 1024)).toFixed(1)} MB; the maximum is 10 MB.`
      );
    } else if (isPdfBytes(docBytes)) {
      const pages = pdfPageCount(docBytes);
      if (!pages) {
        errors.push(
          "We could not read the page count of that PDF, so we cannot price it. Please re-export it (Print to PDF) and try again."
        );
      } else if (pages > MAX_DOCUMENT_PAGES) {
        errors.push(`That PDF is ${pages} pages; document letters are limited to ${MAX_DOCUMENT_PAGES} pages.`);
      } else {
        document = {
          filename: sanitizeFilename(input.document_filename, "document.pdf"),
          kind: "pdf",
          content_type: "application/pdf",
          size_bytes: docBytes.length,
          pages,
        };
        if (value.style === "handwritten") {
          errors.push(
            "Handwritten style is not available for PDF documents — they are printed exactly as uploaded. Use the typed style."
          );
        }
        if (value.body && value.body.trim()) {
          value.note = value.body.trim().slice(0, 2000); // kept as a note to the mailer, not printed
        }
        value.body = "";
      }
    } else if (imageContentType(docBytes)) {
      const contentType = imageContentType(docBytes);
      document = {
        filename: sanitizeFilename(input.document_filename, contentType === "image/png" ? "document.png" : "document.jpg"),
        kind: "image",
        content_type: contentType,
        size_bytes: docBytes.length,
        pages: 1,
      };
      if (value.style === "handwritten") {
        errors.push(
          "Handwritten style is not available for image documents — they are printed exactly as uploaded. Use the typed style."
        );
      }
      if (value.body && value.body.trim()) {
        value.note = value.body.trim().slice(0, 2000); // kept as a note to the mailer, not printed
      }
      value.body = "";
    } else {
      let text = null;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(docBytes);
      } catch {
        text = null;
      }
      if (text === null) {
        errors.push(
          "That file type is not supported. Please upload a PDF, TXT, or MD file, or an image (JPG or PNG). From Word or Google Docs: File, Download, PDF."
        );
      } else if (!text.trim()) {
        errors.push("The uploaded document has no text in it.");
      } else {
        document = {
          filename: sanitizeFilename(input.document_filename, "document.txt"),
          kind: "text",
          content_type: "text/plain",
          size_bytes: docBytes.length,
          pages: pagesFor(text),
        };
        value.body = text;
      }
    }
  }

  if (!value.to_name) errors.push("Missing required field: to_name (recipient name).");
  if (!value.to_address) errors.push("Missing required field: to_address (recipient address).");
  if (!value.from_name) errors.push("Missing required field: from_name (sender name).");
  if (!value.from_address) errors.push("Missing required field: from_address (return address).");
  if ((!value.body || !value.body.trim()) && !document)
    errors.push("Missing required field: body (letter text must not be empty) — or attach a document (PDF, TXT, MD, or an image).");

  if (!FORMATS.includes(value.format)) {
    errors.push(`Invalid format: "${value.format}". Must be "letter", "postcard", "card", or "gift".`);
  }
  if (value.format === "card") {
    if (!value.design) value.design = "classic";
    if (!CARD_DESIGNS.includes(value.design)) {
      errors.push(`Invalid design: "${value.design}". Must be one of: ${CARD_DESIGNS.join(", ")}.`);
    }
  }
  if (value.format === "gift") {
    if (!value.design) value.design = "moon";
    if (!GIFT_DESIGNS.includes(value.design)) {
      errors.push(`Invalid gift card design: "${value.design}". Must be one of: ${GIFT_DESIGNS.join(", ")}.`);
    }
    if (!value.book) {
      errors.push(`Missing required field: book (the baby book to include). Must be one of: ${Object.keys(GIFT_BOOKS).join(", ")}.`);
    } else if (!GIFT_BOOKS[value.book]) {
      errors.push(`Invalid book: "${value.book}". Must be one of: ${Object.keys(GIFT_BOOKS).join(", ")}.`);
    } else {
      value.gift_book = value.book;
      value.gift_book_title = GIFT_BOOKS[value.book].title;
    }
  }
  if (value.format === "letter") {
    if (!STYLES.includes(value.style)) {
      errors.push(`Invalid style: "${value.style}". Must be one of: ${STYLES.join(", ")}.`);
    }
    if (!SPEEDS.includes(value.speed)) {
      errors.push(`Invalid speed: "${value.speed}". Must be one of: ${SPEEDS.join(", ")}.`);
    }
  }

  // International: trust an explicit flag, otherwise infer from the country.
  let international;
  if (typeof input.international === "boolean") {
    international = input.international;
  } else if (value.to_country) {
    international = !isUnitedStates(value.to_country);
  } else {
    international = false;
  }
  value.international = international;

  if (international) {
    if (!value.to_country) {
      errors.push("International orders require to_country (the destination country).");
    } else if (isUnitedStates(value.to_country)) {
      errors.push("International orders cannot have a US destination country.");
    }
  }
  if (value.format === "gift" && international) {
    errors.push("Baby gifts ship within the United States only.");
  }

  if (value.body) {
    if (value.body.length > MAX_BODY_CHARS) {
      errors.push(
        `Body is ${value.body.length} characters; the maximum for any order is ${MAX_BODY_CHARS} characters.`
      );
    }
    if (value.format === "postcard" && value.body.length > MAX_POSTCARD_CHARS) {
      errors.push(
        `Postcard body is ${value.body.length} characters; the limit is ${MAX_POSTCARD_CHARS} so the handwriting fits on the card.`
      );
    }
    if (value.format === "card" && value.body.length > MAX_CARD_CHARS) {
      errors.push(
        `Card message is ${value.body.length} characters; the limit is ${MAX_CARD_CHARS} so it fits inside the card.`
      );
    }
    if (value.format === "gift" && value.body.length > MAX_CARD_CHARS) {
      errors.push(
        `Gift card message is ${value.body.length} characters; the limit is ${MAX_CARD_CHARS} so it fits inside the card.`
      );
    }
  }

  // Page count: an uploaded PDF or image carries its own count;
  // everything else is estimated from the text length.
  value.pages =
    value.format === "letter"
      ? document && (document.kind === "pdf" || document.kind === "image")
        ? document.pages
        : pagesFor(value.body)
      : 1;
  if (document) value.document = document;

  if (value.format === "letter" && international && value.pages > MAX_INTERNATIONAL_PAGES) {
    errors.push(
      `International letters are limited to ${MAX_INTERNATIONAL_PAGES} pages; this letter is ${value.pages} pages.`
    );
  }

  return {
    valid: errors.length === 0,
    errors,
    value: errors.length === 0 ? value : null,
    documentBytes: errors.length === 0 ? docBytes : null,
  };
}

/**
 * Compute the price for a validated (normalized) order.
 * Returns a breakdown in cents plus total_cents.
 */
export function computePrice(value) {
  const breakdown = {
    base: 0,
    extra_pages: 0,
    style: 0,
    speed: 0,
    international: 0,
    book: 0,
    handling: 0,
    currency: "usd",
    total_cents: 0,
  };

  if (value.format === "postcard") {
    breakdown.base = PRICE.postcardBase;
    if (value.international) breakdown.international = PRICE.international;
  } else if (value.format === "card") {
    breakdown.base = PRICE.cardBase;
    if (value.international) breakdown.international = PRICE.international;
  } else if (value.format === "gift") {
    breakdown.base = PRICE.cardBase;
    breakdown.book = GIFT_BOOKS[value.book] ? GIFT_BOOKS[value.book].price : 0;
    breakdown.handling = PRICE.giftHandling;
  } else {
    breakdown.base = PRICE.letterBase;
    const pages = value.pages ?? pagesFor(value.body);
    if (pages > PRICE.includedPages) {
      breakdown.extra_pages = (pages - PRICE.includedPages) * PRICE.extraPage;
    }
    if (value.style === "handwritten") breakdown.style = PRICE.handwritten;
    if (value.speed === "same_day") breakdown.speed = PRICE.sameDay;
    if (value.international) breakdown.international = PRICE.international;
  }

  breakdown.total_cents =
    breakdown.base +
    breakdown.extra_pages +
    breakdown.style +
    breakdown.speed +
    breakdown.international +
    breakdown.book +
    breakdown.handling;
  return breakdown;
}

/* ------------------------------------------------------------------ */
/* Rate limiting (the endpoint is open, so this is the abuse guard)    */
/*                                                                     */
/*   Public callers (no valid API key): 10 orders/hour, 50/day.        */
/*   Keyed callers:                     100 orders/hour, 500/day.      */
/*   Counters live in the ORDERS KV as                               */
/*     rl:<ip>:h:<YYYYMMDDHH>  and  rl:<ip>:d:<YYYYMMDD>  (UTC).       */
/* ------------------------------------------------------------------ */

const RATE_LIMITS = {
  public: { perHour: 10, perDay: 50 },
  keyed: { perHour: 100, perDay: 500 },
};

/**
 * Pure rate-limit decision so tests can cover it without KV.
 * Counts are the caller's already-created orders in the current
 * UTC hour / day buckets. Returns { allowed, limitedBy, limit, ... }.
 */
export function rateLimitDecision({ hourCount = 0, dayCount = 0, keyed = false } = {}) {
  const limits = keyed ? RATE_LIMITS.keyed : RATE_LIMITS.public;
  const base = { hourLimit: limits.perHour, dayLimit: limits.perDay, hourCount, dayCount, keyed };
  if (hourCount >= limits.perHour) {
    return { allowed: false, limitedBy: "hour", limit: limits.perHour, ...base };
  }
  if (dayCount >= limits.perDay) {
    return { allowed: false, limitedBy: "day", limit: limits.perDay, ...base };
  }
  return { allowed: true, limitedBy: null, limit: null, ...base };
}

function rateLimitBucketKeys(ip, now = new Date()) {
  const p2 = (n) => String(n).padStart(2, "0");
  const day = `${now.getUTCFullYear()}${p2(now.getUTCMonth() + 1)}${p2(now.getUTCDate())}`;
  return { hourKey: `rl:${ip}:h:${day}${p2(now.getUTCHours())}`, dayKey: `rl:${ip}:d:${day}` };
}

async function readRateLimitCounts(env, ip) {
  const { hourKey, dayKey } = rateLimitBucketKeys(ip);
  const [h, d] = await Promise.all([env.ORDERS.get(hourKey), env.ORDERS.get(dayKey)]);
  return { hourCount: parseInt(h, 10) || 0, dayCount: parseInt(d, 10) || 0, hourKey, dayKey };
}

async function bumpRateLimit(env, counts) {
  await Promise.all([
    env.ORDERS.put(counts.hourKey, String(counts.hourCount + 1), { expirationTtl: 2 * 60 * 60 }),
    env.ORDERS.put(counts.dayKey, String(counts.dayCount + 1), { expirationTtl: 48 * 60 * 60 }),
  ]);
}

function callerIp(request) {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function newOrderId() {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return "ph_" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a, b) {
  const sa = String(a ?? "");
  const sb = String(b ?? "");
  let diff = sa.length ^ sb.length;
  const len = Math.max(sa.length, sb.length);
  for (let i = 0; i < len; i++) {
    diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function parseApiKeys(env) {
  return new Set(
    String(env.API_KEYS || "")
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean)
  );
}

function checkBearer(request, env) {
  const header = request.headers.get("authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  const presented = match[1].trim();
  for (const key of parseApiKeys(env)) {
    if (timingSafeEqual(presented, key)) return true;
  }
  return false;
}

function checkAdmin(request, env) {
  if (!env.ADMIN_KEY) return false;
  const url = new URL(request.url);
  const fromQuery = url.searchParams.get("key") || "";
  const fromHeader = request.headers.get("x-admin-key") || "";
  return timingSafeEqual(fromQuery, env.ADMIN_KEY) || timingSafeEqual(fromHeader, env.ADMIN_KEY);
}

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/* ------------------------------------------------------------------ */
/* Order creation — shared by /v1/letters and the MCP send_letter tool */
/* ------------------------------------------------------------------ */

function unwrapPayload(body) {
  if (body && typeof body === "object" && body.arguments && typeof body.arguments === "object") {
    return body.arguments;
  }
  return body;
}

/* ------------------------------------------------------------------ */
/* Partner sites                                                       */
/*                                                                     */
/* A partner site sends orders from its own server, with an API key,   */
/* and passes `partner: "<id>"`. Its customers see the partner's       */
/* product name at checkout and return to the partner's site after     */
/* paying. Without a valid key the partner field is ignored, so a      */
/* public caller can't borrow a partner's name or return address.      */
/* ------------------------------------------------------------------ */

export const PARTNERS = {
  taxappealcheck: {
    product: "Property tax appeal letter (printed and mailed)",
    success_url: "https://taxappealcheck.pages.dev/?mail=paid&order={ORDER_ID}",
    cancel_url: "https://taxappealcheck.pages.dev/?mail=cancelled&order={ORDER_ID}",
  },
};

export function partnerFor(input, keyed) {
  if (keyed !== true) return null;
  const id = typeof input?.partner === "string" ? input.partner.trim() : "";
  return Object.prototype.hasOwnProperty.call(PARTNERS, id) ? id : null;
}

export function checkoutDetails(order) {
  const partner = order.partner && PARTNERS[order.partner];
  if (partner) {
    const fill = (u) => u.replace("{ORDER_ID}", encodeURIComponent(order.id));
    return { name: partner.product, success_url: fill(partner.success_url), cancel_url: fill(partner.cancel_url) };
  }
  const name =
    order.format === "postcard"
      ? "Posthaste handwritten postcard"
      : order.format === "card"
        ? "Posthaste thank you card"
        : order.format === "gift"
          ? "Posthaste baby gift (card + book)"
          : "Posthaste letter";
  return {
    name,
    success_url: `https://sendposthaste.com/?order_id=${order.id}&status=paid`,
    cancel_url: `https://sendposthaste.com/?order_id=${order.id}&status=cancelled`,
  };
}

async function createStripeCheckout(env, order) {
  const { name, success_url, cancel_url } = checkoutDetails(order);
  const params = new URLSearchParams();
  params.set("mode", "payment");
  params.set("allow_promotion_codes", "true");
  params.set("client_reference_id", order.id);
  params.set("success_url", success_url);
  params.set("cancel_url", cancel_url);
  params.set("metadata[order_id]", order.id);
  params.set("line_items[0][quantity]", "1");
  params.set("line_items[0][price_data][currency]", "usd");
  params.set("line_items[0][price_data][unit_amount]", String(order.price.total_cents));
  params.set("line_items[0][price_data][product_data][name]", name);

  const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.message || `Stripe returned HTTP ${res.status}`);
  }
  return data; // { id, url, payment_intent, ... }
}

export async function createOrder(env, rawInput, context = {}) {
  // Documents arrive three ways: a multipart file (the router puts the
  // bytes in context), JSON document_base64, or MCP document_base64.
  // Normalize all of them to raw bytes before validation.
  const input = { ...(rawInput || {}) };
  let earlyBytes = context.documentBytes instanceof Uint8Array ? context.documentBytes : null;
  if (!earlyBytes && typeof input.document_base64 === "string" && input.document_base64) {
    try {
      earlyBytes = base64ToBytes(input.document_base64);
    } catch (err) {
      return { status: 400, body: { error: "validation_failed", details: [String(err?.message || err)] } };
    }
  }
  delete input.document_base64;
  if (earlyBytes) {
    input.document_bytes = earlyBytes;
    if (!input.document_filename && context.documentFilename) input.document_filename = context.documentFilename;
  }

  const { valid, errors, value, documentBytes } = validateOrder(input);
  if (!valid) {
    return { status: 400, body: { error: "validation_failed", details: errors } };
  }
  if (!env.ORDERS) {
    return { status: 500, body: { error: "storage_not_configured", details: ["The ORDERS KV binding is missing."] } };
  }

  // Open access: no key required. A valid key only raises the rate limit.
  const keyed = context.keyed === true;
  const ip = context.callerIp || "unknown";
  const counts = await readRateLimitCounts(env, ip);
  const decision = rateLimitDecision({ hourCount: counts.hourCount, dayCount: counts.dayCount, keyed });
  if (!decision.allowed) {
    return {
      status: 429,
      body: {
        error: "rate_limited",
        details: [
          `Rate limit exceeded: ${keyed ? "keyed" : "public"} callers may create at most ${decision.limit} orders per ${decision.limitedBy}. Please try again later.`,
        ],
      },
    };
  }

  const price = computePrice(value);
  const order = {
    id: newOrderId(),
    status: "awaiting_payment",
    created_at: new Date().toISOString(),
    source: keyed ? "keyed" : "public",
    api_key_used: keyed,
    partner: partnerFor(input, keyed),
    caller_ip: ip,
    ...value,
    price,
  };

  let checkoutUrl = null;
  let payment = "not_configured";
  if (env.STRIPE_SECRET_KEY) {
    try {
      const session = await createStripeCheckout(env, order);
      checkoutUrl = session.url || null;
      order.stripe_session_id = session.id || null;
      payment = "checkout_created";
    } catch (err) {
      payment = "stripe_error";
      order.stripe_error = String(err?.message || err);
    }
  }

  await env.ORDERS.put(order.id, JSON.stringify(order));
  if (documentBytes) {
    await env.ORDERS.put(`doc:${order.id}`, documentBytes, { expirationTtl: DOCUMENT_TTL_SECONDS });
  }
  await bumpRateLimit(env, counts);

  return {
    status: 201,
    body: {
      order_id: order.id,
      status: order.status,
      format: order.format,
      international: order.international,
      price: price,
      total_cents: price.total_cents,
      total: `$${(price.total_cents / 100).toFixed(2)}`,
      payment,
      checkout_url: checkoutUrl,
      ...(order.document ? { document: order.document, pages: order.pages } : {}),
      ...(order.gift_book ? { book: order.gift_book, book_title: order.gift_book_title } : {}),
    },
  };
}

/* ------------------------------------------------------------------ */
/* Stripe webhook                                                      */
/* ------------------------------------------------------------------ */

async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* ------------------------------------------------------------------ */
/* Owner notification email (Resend)                                   */
/* ------------------------------------------------------------------ */

const NOTIFY_EMAIL = "joshuajclark1@gmail.com";

export function orderNotification(order) {
  const total = order.price ? `$${(order.price.total_cents / 100).toFixed(2)}` : "";
  const subject = `Posthaste: new paid order ${order.id}${total ? ` (${total})` : ""}`;
  const lines = [
    `New paid Posthaste order ${order.id} — ${total}`,
    ``,
    `Format: ${order.format}${order.international ? " · International" : ""}`,
    `To: ${order.to_name}, ${order.to_address}${order.to_country ? ` (${order.to_country})` : ""}`,
    `From: ${order.from_name}, ${order.from_address}`,
    `Style: ${order.style || "typed"} · Speed: ${order.speed || "next_business_day"}`,
  ];
  if (order.partner) lines.push(`Partner: ${order.partner}`);
  if (order.postcard_origin) lines.push(`Postcard origin: ${order.postcard_origin}`);
  if (order.design) lines.push(`Design: ${order.design}`);
  if (order.gift_book_title) lines.push(`Book: ${order.gift_book_title} (ship gift-style to the recipient)`);
  if (order.document)
    lines.push(
      `Document: ${order.document.filename} (${order.document.pages} pages, ${Math.max(1, Math.round((order.document.size_bytes || 0) / 1024))} KB) — download it from the queue to print.`
    );
  if (order.note) lines.push(`Sender note: ${order.note}`);
  const letterText =
    order.document && (order.document.kind === "pdf" || order.document.kind === "image")
      ? "(The letter is the uploaded document — no separate text.)"
      : order.body || "";
  lines.push(``, `--- Letter text ---`, letterText, ``, `Queue: https://api.sendposthaste.com/admin`);
  return { subject, text: lines.join("\n") };
}

async function notifyPaidOrder(env, order) {
  if (!env.RESEND_API_KEY) return;
  try {
    const { subject, text } = orderNotification(order);
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.RESEND_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        from: "Posthaste <onboarding@resend.dev>",
        to: [NOTIFY_EMAIL],
        subject,
        text,
      }),
    });
  } catch {
    /* Email must never break the webhook. */
  }
}

async function handleStripeWebhook(request, env) {
  if (!env.STRIPE_WEBHOOK_SECRET) {
    return json({ error: "webhook_not_configured" }, 503);
  }
  const rawBody = await request.text();
  const header = request.headers.get("stripe-signature") || "";
  const parts = Object.fromEntries(
    header.split(",").map((kv) => {
      const idx = kv.indexOf("=");
      return [kv.slice(0, idx).trim(), kv.slice(idx + 1).trim()];
    })
  );
  const timestamp = parts.t;
  const signature = parts.v1;
  if (!timestamp || !signature) {
    return json({ error: "invalid_signature_header" }, 400);
  }
  const ageSeconds = Math.abs(Date.now() / 1000 - Number(timestamp));
  if (!Number.isFinite(ageSeconds) || ageSeconds > 300) {
    return json({ error: "stale_timestamp" }, 400);
  }
  const expected = await hmacSha256Hex(env.STRIPE_WEBHOOK_SECRET, `${timestamp}.${rawBody}`);
  if (!timingSafeEqual(expected, signature)) {
    return json({ error: "signature_mismatch" }, 400);
  }

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data?.object || {};
    const orderId = session.metadata?.order_id || session.client_reference_id;
    if (orderId && env.ORDERS) {
      const raw = await env.ORDERS.get(orderId);
      if (raw) {
        const order = JSON.parse(raw);
        const wasPaid = order.status === "paid_queued" || order.status === "mailed";
        order.status = "paid_queued";
        order.paid_at = new Date().toISOString();
        order.stripe_session_id = session.id || order.stripe_session_id || null;
        order.stripe_payment_intent = session.payment_intent || null;
        await env.ORDERS.put(orderId, JSON.stringify(order));
        if (!wasPaid) await notifyPaidOrder(env, order);
      }
    }
  }

  return json({ received: true });
}

/* ------------------------------------------------------------------ */
/* MCP server (stateless, Streamable HTTP, JSON-RPC 2.0)               */
/* ------------------------------------------------------------------ */

const SEND_LETTER_TOOL = {
  name: "send_letter",
  title: "Send a letter, postcard, or thank you card",
  annotations: { title: "Send a letter, postcard, or thank you card", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  description:
    "Send a real physical letter, handwritten postcard, or thank you card by US mail through Posthaste. No API key or account is required — anyone can call this tool. It returns an order id and a Stripe checkout URL; the item is queued for mailing once payment completes through that link, and every order is human-reviewed before it goes out. A human prints (or handwrites), stamps, and mails it, and a photo of the sealed envelope comes back as proof. Thank you cards are printed in a handwriting font on folded card stock; choose a design (classic, botanical, or postmark) and keep the message under 400 characters. You can also send a document instead of typed text: pass document_base64 (the file bytes in base64) and document_filename. PDFs are printed exactly as uploaded and priced by their page count; TXT and MD files are typeset as the letter text; an image (JPG or PNG) is printed as one full page and priced as a 1-page letter. Documents are letters only, up to 10 MB and 20 pages (4 pages international). Baby gifts (format \"gift\") pair a congratulations card with one of five classic board books: set design (moon, botanical, or classic), book (moon, caterpillar, guess, wonderful, or giraffes), and a card message under 400 characters in body; US addresses only. Real estate agents: Posthaste also runs prospecting campaigns (enter a ZIP code, we pull tax delinquent, probate, or divorce-filing lists from public records and mail listing postcards at $2.50 each); arrange campaigns at https://sendposthaste.com/real-estate-prospecting/.",
  inputSchema: {
    type: "object",
    properties: {
      to_name: { type: "string", description: "Recipient name." },
      to_address: {
        type: "string",
        description: "Recipient postal address. For international mail, put the destination country in capitals on the last line.",
      },
      from_name: { type: "string", description: "Sender name (appears in the return address)." },
      from_address: { type: "string", description: "Return address." },
      body: {
        type: "string",
        description: "Message text. Required unless document_base64 is provided; with a PDF or image document, any text here is kept as a private note to the mailer and is not printed. Letters: about 3,000 characters per printed page; international letters max 4 pages. Postcards: max 600 characters. Thank you cards: max 400 characters.",
      },
      document_base64: {
        type: "string",
        description: "A document to mail as the letter, base64-encoded: a PDF (printed exactly as uploaded, priced by page count), a TXT/MD file (typeset as the letter text), or an image, JPG or PNG (printed as one full page, priced as a 1-page letter). Letters only, max 10 MB and 20 pages.",
      },
      document_filename: {
        type: "string",
        description: "The document's file name, e.g. \"contract.pdf\", \"letter.md\", or \"photo.jpg\". Sent with document_base64.",
      },
      format: { type: "string", enum: FORMATS, default: "letter", description: "letter, postcard, card (a thank you card), or gift (a baby gift: congratulations card plus a board book)." },
      design: {
        type: "string",
        enum: [...CARD_DESIGNS, "moon"],
        default: "classic",
        description: 'Card design. Cards: "classic", "botanical", or "postmark". Baby gifts: "moon", "botanical", or "classic".',
      },
      book: {
        type: "string",
        enum: Object.keys(GIFT_BOOKS),
        description: 'Baby gifts only: the board book to include — "moon" (Goodnight Moon), "caterpillar" (The Very Hungry Caterpillar), "guess" (Guess How Much I Love You), "wonderful" (The Wonderful Things You Will Be), or "giraffes" (Giraffes Can\'t Dance).',
      },
      to_country: {
        type: "string",
        description: 'Destination country, e.g. "United States" or "Canada". Required for international orders.',
      },
      international: { type: "boolean", description: "True if the destination is outside the United States." },
      postcard_origin: {
        type: "string",
        description: 'Postcards only: the city or place the postcard should be from, e.g. "Bayfield, Wisconsin".',
      },
      style: { type: "string", enum: STYLES, default: "typed", description: "Letters only: typed, handwritten, or formal." },
      speed: {
        type: "string",
        enum: SPEEDS,
        default: "next_business_day",
        description: "Letters only: next_business_day or same_day. Postcards always ship in 5-7 business days.",
      },
    },
    required: ["to_name", "to_address", "from_name", "from_address"],
  },
};

function rpcResult(id, result) {
  return json({ jsonrpc: "2.0", id, result });
}
function rpcError(id, code, message) {
  return json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

async function handleMcpMessage(msg, request, env) {
  const isNotification = msg.id === undefined || msg.id === null;
  const method = msg.method || "";

  if (method === "initialize") {
    return rpcResult(msg.id, {
      protocolVersion: "2025-03-26",
      capabilities: { tools: {} },
      serverInfo: { name: "posthaste", version: "0.5.0" },
      instructions:
        "Posthaste sends real physical mail: letters, handwritten postcards, thank you cards, documents, and baby gifts. Also available: real estate prospecting campaigns for agents. Give Posthaste a ZIP code and it pulls public-record prospect lists (tax delinquent properties, probate and estate properties, divorce filings) and mails a listing postcard to each owner the agent approves, $2.50 per postcard with list research included. Campaigns are arranged at https://sendposthaste.com/real-estate-prospecting/ today; this MCP tool (send_letter) handles individual mail.",
    });
  }
  if (method.startsWith("notifications/")) {
    return new Response(null, { status: 202 });
  }
  if (isNotification) {
    return new Response(null, { status: 202 });
  }
  if (method === "ping") {
    return rpcResult(msg.id, {});
  }
  if (method === "tools/list") {
    return rpcResult(msg.id, { tools: [SEND_LETTER_TOOL] });
  }
  if (method === "tools/call") {
    const toolName = msg.params?.name;
    if (toolName !== "send_letter") {
      return rpcError(msg.id, -32602, `Unknown tool: ${toolName}`);
    }
    const context = { keyed: checkBearer(request, env), callerIp: callerIp(request) };
    const result = await createOrder(env, msg.params?.arguments || {}, context);
    if (result.status >= 400) {
      const label = result.body.error === "rate_limited" ? "Rate limit hit" : "Order rejected";
      return rpcResult(msg.id, {
        content: [{ type: "text", text: `${label}: ${(result.body.details || [result.body.error]).join(" ")}` }],
        isError: true,
      });
    }
    return rpcResult(msg.id, {
      content: [{ type: "text", text: JSON.stringify(result.body, null, 2) }],
      structuredContent: result.body,
      isError: false,
    });
  }
  return rpcError(msg.id, -32601, `Method not found: ${method}`);
}

async function handleMcp(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return rpcError(null, -32700, "Parse error: body must be valid JSON.");
  }
  if (Array.isArray(body)) {
    const responses = [];
    for (const msg of body) {
      const res = await handleMcpMessage(msg, request, env);
      if (res.status !== 202) responses.push(await res.json());
    }
    return responses.length ? json(responses) : new Response(null, { status: 202 });
  }
  return handleMcpMessage(body, request, env);
}

/* ------------------------------------------------------------------ */
/* Admin fulfillment queue                                             */
/* ------------------------------------------------------------------ */

async function handleAdminPage(request, env) {
  if (!env.ADMIN_KEY) return json({ error: "admin_not_configured" }, 503);
  if (!checkAdmin(request, env)) {
    return new Response("Unauthorized. Add ?key=YOUR_ADMIN_KEY to the URL.", { status: 401 });
  }
  if (!env.ORDERS) return json({ error: "storage_not_configured" }, 500);

  const key = new URL(request.url).searchParams.get("key") || "";
  const listed = await env.ORDERS.list();
  const orders = [];
  for (const k of listed.keys) {
    if (!k.name.startsWith("ph_")) continue; // skip rate-limit counters etc.
    const raw = await env.ORDERS.get(k.name);
    if (raw) {
      try {
        orders.push(JSON.parse(raw));
      } catch {
        /* skip corrupt entries */
      }
    }
  }
  orders.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));

  const rows = orders
    .map((o) => {
      const price = o.price ? `$${(o.price.total_cents / 100).toFixed(2)}` : "";
      const mailedForm =
        o.status === "mailed"
          ? `<div>Mailed ${escapeHtml(o.mailed_at || "")}</div>`
          : `<form method="POST" action="/admin/orders/${encodeURIComponent(o.id)}/mailed?key=${encodeURIComponent(key)}"><button type="submit">Mark mailed</button></form>`;
      return `<article>
        <h2>${escapeHtml(o.id)} — ${escapeHtml(o.status)}</h2>
        <p><strong>${escapeHtml(o.format)}</strong> · ${price} · ${o.international ? "International" : "Domestic"} · ${escapeHtml(o.created_at || "")}</p>
        <p><strong>To:</strong> ${escapeHtml(o.to_name)}<br>${escapeHtml(o.to_address).replaceAll("\n", "<br>")}<br><strong>Country:</strong> ${escapeHtml(o.to_country || "United States")}</p>
        ${o.postcard_origin ? `<p><strong>Postcard from:</strong> ${escapeHtml(o.postcard_origin)}</p>` : ""}
        ${o.design ? `<p><strong>Design:</strong> ${escapeHtml(o.design)}</p>` : ""}
        ${o.gift_book_title ? `<p><strong>📚 Book:</strong> ${escapeHtml(o.gift_book_title)} — ship gift-style to the recipient</p>` : ""}
        ${o.document ? `<p><strong>📄 Document:</strong> ${escapeHtml(o.document.filename || "document")} · ${escapeHtml(String(o.document.pages || ""))} pages · ${Math.max(1, Math.round((o.document.size_bytes || 0) / 1024))} KB — <a href="/admin/orders/${encodeURIComponent(o.id)}/document?key=${encodeURIComponent(key)}">Download to print</a></p>` : ""}
        ${o.note ? `<p><strong>Sender note:</strong> ${escapeHtml(o.note)}</p>` : ""}
        <p><strong>From:</strong> ${escapeHtml(o.from_name)}, ${escapeHtml(o.from_address)}</p>
        <p><strong>Style:</strong> ${escapeHtml(o.style || "typed")} · <strong>Speed:</strong> ${escapeHtml(o.speed || "next_business_day")}</p>
        ${o.source ? `<p><strong>Source:</strong> ${escapeHtml(o.source)}${o.caller_ip ? ` · <strong>IP:</strong> ${escapeHtml(o.caller_ip)}` : ""}</p>` : ""}
        ${o.document && (o.document.kind === "pdf" || o.document.kind === "image") ? `<p><em>The letter text is in the uploaded document above.</em></p>` : `<pre>${escapeHtml(o.body)}</pre>`}
        ${mailedForm}
      </article>`;
    })
    .join("\n");

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Posthaste — fulfillment queue</title>
<style>body{font-family:system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem}article{border:1px solid #ccc;border-radius:8px;padding:1rem;margin:1rem 0}pre{white-space:pre-wrap;background:#f7f7f7;padding:.75rem;border-radius:6px}button{padding:.5rem 1rem;cursor:pointer}</style>
</head><body>
<h1>Posthaste fulfillment queue</h1>
<p>${orders.length} order(s), newest first. Print, stamp, mail, then mark it mailed.</p>
${rows || "<p>No orders yet.</p>"}
</body></html>`;

  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
}

async function handleMarkMailed(request, env, orderId) {
  if (!env.ADMIN_KEY) return json({ error: "admin_not_configured" }, 503);
  if (!checkAdmin(request, env)) {
    return new Response("Unauthorized.", { status: 401 });
  }
  if (!env.ORDERS) return json({ error: "storage_not_configured" }, 500);
  const raw = await env.ORDERS.get(orderId);
  if (!raw) return json({ error: "order_not_found" }, 404);
  const order = JSON.parse(raw);
  order.status = "mailed";
  order.mailed_at = new Date().toISOString();
  await env.ORDERS.put(orderId, JSON.stringify(order));
  const key = new URL(request.url).searchParams.get("key") || "";
  const back = new URL(`/admin?key=${encodeURIComponent(key)}`, request.url);
  return Response.redirect(back.toString(), 303);
}

async function handleAdminDocument(request, env, orderId) {
  if (!env.ADMIN_KEY) return json({ error: "admin_not_configured" }, 503);
  if (!checkAdmin(request, env)) {
    return new Response("Unauthorized.", { status: 401 });
  }
  if (!env.ORDERS) return json({ error: "storage_not_configured" }, 500);
  const raw = await env.ORDERS.get(orderId);
  if (!raw) return json({ error: "order_not_found" }, 404);
  const order = JSON.parse(raw);
  const buf = await env.ORDERS.get(`doc:${orderId}`, "arrayBuffer");
  if (!buf) return json({ error: "document_not_found" }, 404);
  const meta = order.document || {};
  const filename = String(meta.filename || "document").replaceAll('"', "");
  return new Response(buf, {
    headers: {
      "content-type": meta.content_type || "application/octet-stream",
      "content-disposition": `attachment; filename="${filename}"`,
    },
  });
}

/* ------------------------------------------------------------------ */
/* Router                                                              */
/* ------------------------------------------------------------------ */

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (request.method === "GET" && path === "/health") {
        return json({ ok: true });
      }

      if (request.method === "GET" && path === "/.well-known/openai-apps-challenge") {
        // OpenAI plugin directory domain verification for api.sendposthaste.com.
        if (env.OPENAI_APPS_CHALLENGE) {
          return new Response(env.OPENAI_APPS_CHALLENGE, { headers: { "content-type": "text/plain" } });
        }
        return new Response("not configured", { status: 404 });
      }

      if (path === "/v1/letters" && request.method === "OPTIONS") {
        // Browser preflight for the sendposthaste.com order forms.
        return new Response(null, {
          status: 204,
          headers: {
            "access-control-allow-origin": "https://sendposthaste.com",
            "access-control-allow-methods": "POST",
            "access-control-allow-headers": "content-type, authorization",
            "access-control-max-age": "86400",
          },
        });
      }

      if (request.method === "POST" && path === "/v1/letters") {
        const context = { keyed: checkBearer(request, env), callerIp: callerIp(request) };
        const contentType = request.headers.get("content-type") || "";
        let result;
        if (contentType.includes("multipart/form-data")) {
          // Browser uploads: form fields plus the document in a
          // "document" file part.
          let form;
          try {
            form = await request.formData();
          } catch {
            return json({ error: "invalid_form", details: ["Request body must be valid multipart form data."] }, 400);
          }
          const input = {};
          for (const field of [
            "to_name", "to_address", "from_name", "from_address", "body", "format", "design", "book",
            "to_country", "style", "speed", "postcard_origin", "document_filename",
          ]) {
            const v = form.get(field);
            if (typeof v === "string" && v !== "") input[field] = v;
          }
          const intlField = form.get("international");
          if (typeof intlField === "string" && intlField !== "") input.international = intlField === "true";
          const file = form.get("document");
          if (file && typeof file === "object" && typeof file.arrayBuffer === "function" && file.size > 0) {
            context.documentBytes = new Uint8Array(await file.arrayBuffer());
            if (!input.document_filename && file.name) input.document_filename = file.name;
          }
          result = await createOrder(env, input, context);
        } else {
          let body;
          try {
            body = await request.json();
          } catch {
            return json({ error: "invalid_json", details: ["Request body must be valid JSON."] }, 400);
          }
          result = await createOrder(env, unwrapPayload(body), context);
        }
        const res = json(result.body, result.status);
        res.headers.set("access-control-allow-origin", "https://sendposthaste.com");
        return res;
      }

      if (request.method === "POST" && path === "/webhooks/stripe") {
        return handleStripeWebhook(request, env);
      }

      if (request.method === "POST" && path === "/mcp") {
        return handleMcp(request, env);
      }

      if (request.method === "GET" && path === "/admin") {
        return handleAdminPage(request, env);
      }

      const mailedMatch = path.match(/^\/admin\/orders\/([^/]+)\/mailed$/);
      if (request.method === "POST" && mailedMatch) {
        return handleMarkMailed(request, env, decodeURIComponent(mailedMatch[1]));
      }

      const docMatch = path.match(/^\/admin\/orders\/([^/]+)\/document$/);
      if (request.method === "GET" && docMatch) {
        return handleAdminDocument(request, env, decodeURIComponent(docMatch[1]));
      }

      return json({ error: "not_found" }, 404);
    } catch (err) {
      return json({ error: "internal_error", details: [String(err?.message || err)] }, 500);
    }
  },
};
