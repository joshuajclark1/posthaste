/**
 * Posthaste pricing / validation tests.
 * Run with:  node --test pricing.test.mjs   (or: node pricing.test.mjs)
 * No dependencies — uses node:test and node:assert only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { computePrice, validateOrder, pagesFor, rateLimitDecision, orderNotification } from "./worker.js";

const baseLetter = {
  to_name: "Mom & Dad",
  to_address: "412 Oak Street\nSpringfield, IL 62704",
  from_name: "Alex Sender",
  from_address: "100 Example Street, Springfield, IL 62701",
  body: "Dear Mom and Dad,\n\nThank you for the weekend at the lake.\n\nLove, Alex",
  format: "letter",
  to_country: "United States",
  international: false,
  style: "typed",
  speed: "next_business_day",
};

function priceOf(input) {
  const { valid, errors, value } = validateOrder(input);
  assert.equal(valid, true, `expected valid order, got errors: ${errors.join(" | ")}`);
  return computePrice(value);
}

test("plain domestic letter is $4.95", () => {
  const price = priceOf(baseLetter);
  assert.equal(price.total_cents, 495);
  assert.equal(price.base, 495);
  assert.equal(price.extra_pages, 0);
});

test("handwritten + same-day letter is $9.45", () => {
  const price = priceOf({ ...baseLetter, style: "handwritten", speed: "same_day" });
  assert.equal(price.style, 200);
  assert.equal(price.speed, 250);
  assert.equal(price.total_cents, 945);
});

test("7-page letter charges for 4 extra pages", () => {
  const body = "x".repeat(3000 * 6 + 1); // ceil(18001/3000) = 7 pages
  assert.equal(pagesFor(body), 7);
  const price = priceOf({ ...baseLetter, body });
  assert.equal(price.extra_pages, 4 * 40);
  assert.equal(price.total_cents, 495 + 160);
});

test("international letter adds $2.00", () => {
  const price = priceOf({ ...baseLetter, to_country: "Canada", international: true });
  assert.equal(price.international, 200);
  assert.equal(price.total_cents, 695);
});

test("international is inferred from a non-US country", () => {
  const { valid, value } = validateOrder({ ...baseLetter, to_country: "Germany", international: undefined });
  assert.equal(valid, true);
  assert.equal(value.international, true);
  assert.equal(computePrice(value).total_cents, 695);
});

test("international 5-page letter is rejected", () => {
  const body = "x".repeat(3000 * 4 + 1); // 5 pages
  const { valid, errors } = validateOrder({ ...baseLetter, body, to_country: "Canada", international: true });
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.includes("4 pages")), `errors: ${errors.join(" | ")}`);
});

test("international without a country is rejected", () => {
  const { valid, errors } = validateOrder({ ...baseLetter, to_country: "", international: true });
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.includes("to_country")), `errors: ${errors.join(" | ")}`);
});

test("postcard is $14.95 flat", () => {
  const price = priceOf({ ...baseLetter, format: "postcard", postcard_origin: "Bayfield, Wisconsin", body: "Wish you were here!" });
  assert.equal(price.base, 1495);
  assert.equal(price.total_cents, 1495);
});

test("international postcard is $16.95", () => {
  const price = priceOf({
    ...baseLetter,
    format: "postcard",
    postcard_origin: "Bayfield, Wisconsin",
    body: "Wish you were here!",
    to_country: "France",
    international: true,
  });
  assert.equal(price.total_cents, 1695);
});

test("postcard over 600 characters is rejected", () => {
  const { valid, errors } = validateOrder({ ...baseLetter, format: "postcard", body: "x".repeat(601) });
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.includes("600")), `errors: ${errors.join(" | ")}`);
});

test("missing recipient is rejected", () => {
  const { valid, errors } = validateOrder({ ...baseLetter, to_name: "", to_address: "" });
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.includes("to_name")), `errors: ${errors.join(" | ")}`);
  assert.ok(errors.some((e) => e.includes("to_address")), `errors: ${errors.join(" | ")}`);
});

test("empty body is rejected", () => {
  const { valid, errors } = validateOrder({ ...baseLetter, body: "   " });
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.includes("body")), `errors: ${errors.join(" | ")}`);
});

test("body over 20,000 characters is rejected (hard cap, either format)", () => {
  const body = "x".repeat(20001);
  const letter = validateOrder({ ...baseLetter, body });
  assert.equal(letter.valid, false);
  assert.ok(letter.errors.some((e) => e.includes("20000")), `errors: ${letter.errors.join(" | ")}`);
  const card = validateOrder({ ...baseLetter, format: "postcard", body });
  assert.equal(card.valid, false);
  assert.ok(card.errors.some((e) => e.includes("20000")), `errors: ${card.errors.join(" | ")}`);
});

test("rate limit allows public callers under both limits", () => {
  const d = rateLimitDecision({ hourCount: 9, dayCount: 49, keyed: false });
  assert.equal(d.allowed, true);
  assert.equal(d.limitedBy, null);
  assert.equal(d.hourLimit, 10);
  assert.equal(d.dayLimit, 50);
});

test("rate limit blocks public callers over the hourly limit", () => {
  const d = rateLimitDecision({ hourCount: 10, dayCount: 3, keyed: false });
  assert.equal(d.allowed, false);
  assert.equal(d.limitedBy, "hour");
  assert.equal(d.limit, 10);
});

test("rate limit blocks public callers over the daily limit", () => {
  const d = rateLimitDecision({ hourCount: 2, dayCount: 50, keyed: false });
  assert.equal(d.allowed, false);
  assert.equal(d.limitedBy, "day");
  assert.equal(d.limit, 50);
});

test("keyed callers get the higher rate limits", () => {
  // Counts that would block a public caller are fine for a keyed one.
  assert.equal(rateLimitDecision({ hourCount: 50, dayCount: 200, keyed: false }).allowed, false);
  const d = rateLimitDecision({ hourCount: 50, dayCount: 200, keyed: true });
  assert.equal(d.allowed, true);
  assert.equal(d.hourLimit, 100);
  assert.equal(d.dayLimit, 500);
  // And the keyed ceilings still bite.
  assert.equal(rateLimitDecision({ hourCount: 100, dayCount: 0, keyed: true }).allowed, false);
  assert.equal(rateLimitDecision({ hourCount: 0, dayCount: 500, keyed: true }).allowed, false);
});

test("order notification email carries the order essentials", () => {
  const n = orderNotification({
    id: "ph_test123",
    format: "letter",
    international: false,
    to_name: "Jane Doe",
    to_address: "1 Main St, Duluth, MN 55802",
    to_country: "United States",
    from_name: "John Roe",
    from_address: "2 Oak Ave, Duluth, MN 55802",
    body: "Hello there.",
    price: { total_cents: 495 },
  });
  assert.match(n.subject, /ph_test123/);
  assert.match(n.subject, /\$4\.95/);
  assert.match(n.text, /Jane Doe/);
  assert.match(n.text, /Hello there\./);
});

test("order notification handles postcards and missing price", () => {
  const n = orderNotification({
    id: "ph_pc1",
    format: "postcard",
    international: false,
    to_name: "A",
    to_address: "B",
    from_name: "C",
    from_address: "D",
    body: "Wish you were here",
    postcard_origin: "Bayfield, Wisconsin",
  });
  assert.match(n.text, /Postcard origin: Bayfield, Wisconsin/);
  assert.doesNotMatch(n.subject, /\$/);
});

test("thank you card is $7.95 flat", () => {
  const price = priceOf({ ...baseLetter, format: "card", design: "botanical", body: "Thank you for everything!" });
  assert.equal(price.base, 795);
  assert.equal(price.total_cents, 795);
});

test("card defaults to the classic design", () => {
  const { valid, value } = validateOrder({ ...baseLetter, format: "card", body: "Thanks!" });
  assert.equal(valid, true);
  assert.equal(value.design, "classic");
});

test("card with an unknown design is rejected", () => {
  const { valid, errors } = validateOrder({ ...baseLetter, format: "card", design: "neon", body: "Thanks!" });
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.includes("design")));
});

test("card over 400 characters is rejected", () => {
  const { valid, errors } = validateOrder({ ...baseLetter, format: "card", body: "x".repeat(401) });
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.includes("400")));
});

test("international card is $9.95", () => {
  const price = priceOf({
    ...baseLetter,
    format: "card",
    body: "Merci beaucoup!",
    to_country: "Canada",
    international: true,
  });
  assert.equal(price.total_cents, 995);
});

test("card notification email names the design and has no empty country parens", () => {
  const { value } = validateOrder({ ...baseLetter, format: "card", design: "postmark", body: "Thanks a ton!" });
  const order = { id: "ph_test", ...value, price: computePrice(value) };
  const { text } = orderNotification(order);
  assert.ok(text.includes("Design: postmark"));
  assert.ok(!text.includes("()"));
});

/* ---------------- Document uploads ---------------- */
import { pdfPageCount, base64ToBytes, bytesToBase64, createOrder } from "./worker.js";

function makePdf(pages, withCount = true) {
  const objs = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj",
    `2 0 obj\n<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${3 + i} 0 R`).join(" ")}]${withCount ? ` /Count ${pages}` : ""} >>\nendobj`,
    ...Array.from({ length: pages }, (_, i) => `${3 + i} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj`),
  ];
  return new TextEncoder().encode(`%PDF-1.4\n${objs.join("\n")}\n%%EOF`);
}

function docOrder(extra) {
  return validateOrder({ ...baseLetter, body: "", ...extra });
}

test("pdfPageCount reads the page tree count", () => {
  assert.equal(pdfPageCount(makePdf(5)), 5);
  assert.equal(pdfPageCount(makePdf(1)), 1);
});

test("pdfPageCount falls back to counting page dicts, and gives up on garbage", () => {
  assert.equal(pdfPageCount(makePdf(3, false)), 3);
  assert.equal(pdfPageCount(new TextEncoder().encode("not a pdf at all")), null);
});

test("base64 helpers round-trip and reject garbage", () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 251, 252]);
  assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes);
  assert.throws(() => base64ToBytes("not!base64!"));
  assert.throws(() => base64ToBytes(""));
});

test("a 5-page PDF letter is priced by its pages: $5.75", () => {
  const { valid, errors, value } = docOrder({ document_bytes: makePdf(5), document_filename: "contract.pdf" });
  assert.equal(valid, true, errors.join(" | "));
  assert.equal(value.document.kind, "pdf");
  assert.equal(value.pages, 5);
  assert.equal(computePrice(value).total_cents, 575);
});

test("a 3-page PDF letter is the base $4.95, and a body becomes a private note", () => {
  const { valid, value } = docOrder({ document_bytes: makePdf(3), document_filename: "a.pdf", body: "Please mail before Friday." });
  assert.equal(valid, true);
  assert.equal(computePrice(value).total_cents, 495);
  assert.equal(value.note, "Please mail before Friday.");
  assert.equal(value.body, "");
});

test("PDF with handwritten style is rejected", () => {
  const { valid, errors } = docOrder({ document_bytes: makePdf(2), document_filename: "a.pdf", style: "handwritten" });
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.includes("Handwritten style")), errors.join(" | "));
});

test("documents cannot be postcards or cards", () => {
  const { valid, errors } = docOrder({ document_bytes: makePdf(2), document_filename: "a.pdf", format: "postcard", body: "hi" });
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.includes("only be sent as letters")), errors.join(" | "));
});

test("international PDF over 4 pages is rejected", () => {
  const { valid, errors } = docOrder({ document_bytes: makePdf(5), document_filename: "a.pdf", to_country: "Canada", international: true });
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.includes("4 pages")), errors.join(" | "));
});

test("a TXT document becomes the letter body and is priced by length", () => {
  const text = "Dear Sir,\n\n" + "x".repeat(9000); // 9,011 chars -> 4 pages
  const bytes = new TextEncoder().encode(text);
  const { valid, errors, value } = docOrder({ document_bytes: bytes, document_filename: "letter.txt" });
  assert.equal(valid, true, errors.join(" | "));
  assert.equal(value.document.kind, "text");
  assert.equal(value.body, text);
  assert.equal(value.pages, 4);
  assert.equal(computePrice(value).total_cents, 535);
});

test("an unsupported file type is rejected with export guidance", () => {
  const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0x00, 0x99]);
  const { valid, errors } = docOrder({ document_bytes: zipBytes, document_filename: "letter.docx" });
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.includes("not supported")), errors.join(" | "));
});

test("an oversized document is rejected", () => {
  const big = new Uint8Array(10 * 1024 * 1024 + 1);
  const { valid, errors } = docOrder({ document_bytes: big, document_filename: "big.pdf" });
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.includes("10 MB")), errors.join(" | "));
});

test("createOrder stores the document beside the order (MCP base64 path)", async () => {
  const store = new Map();
  const env = {
    ORDERS: {
      async get(k) { return store.has(k) ? store.get(k) : null; },
      async put(k, v) { store.set(k, v); },
      async list() { return { keys: [...store.keys()].map((name) => ({ name })) }; },
    },
  };
  const pdf = makePdf(2);
  const result = await createOrder(env, {
    ...baseLetter,
    body: "",
    document_base64: bytesToBase64(pdf),
    document_filename: "agreement.pdf",
  }, { callerIp: "test" });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal(result.body.document.pages, 2);
  assert.equal(result.body.total_cents, 495);
  const docKey = `doc:${result.body.order_id}`;
  assert.ok(store.has(docKey), "document bytes stored in KV");
  assert.deepEqual(store.get(docKey), pdf);
});

test("document order notification points at the file", () => {
  const { value } = docOrder({ document_bytes: makePdf(4), document_filename: "will.pdf" });
  const order = { id: "ph_doc1", ...value, price: computePrice(value) };
  const { text } = orderNotification(order);
  assert.ok(text.includes("Document: will.pdf (4 pages"), text);
  assert.ok(text.includes("no separate text"), text);
});

const baseGift = {
  ...baseLetter,
  format: "gift",
  design: "moon",
  book: "moon",
  body: "Welcome to the world, little one!",
};

test("baby gift with Goodnight Moon is $21.94", () => {
  const price = priceOf(baseGift);
  assert.equal(price.base, 795);
  assert.equal(price.book, 899);
  assert.equal(price.handling, 500);
  assert.equal(price.total_cents, 2194);
});

test("baby gift stores the book title", () => {
  const { valid, value } = validateOrder({ ...baseGift, book: "wonderful" });
  assert.equal(valid, true);
  assert.equal(value.gift_book, "wonderful");
  assert.equal(value.gift_book_title, "The Wonderful Things You Will Be");
  assert.equal(computePrice(value).total_cents, 795 + 1099 + 500);
});

test("baby gift requires a known book", () => {
  const noBook = validateOrder({ ...baseGift, book: "" });
  assert.equal(noBook.valid, false);
  assert.ok(noBook.errors.some((e) => e.includes("book")), noBook.errors.join(" | "));
  const badBook = validateOrder({ ...baseGift, book: "cat-in-the-hat" });
  assert.equal(badBook.valid, false);
});

test("baby gift rejects card-only designs and long messages", () => {
  const badDesign = validateOrder({ ...baseGift, design: "postmark" });
  assert.equal(badDesign.valid, false);
  const longBody = validateOrder({ ...baseGift, body: "x".repeat(401) });
  assert.equal(longBody.valid, false);
});

test("baby gift is US only", () => {
  const { valid, errors } = validateOrder({ ...baseGift, to_country: "Canada", international: true });
  assert.equal(valid, false);
  assert.ok(errors.some((e) => e.includes("United States only")), errors.join(" | "));
});

test("baby gift notification names the book", () => {
  const { value } = validateOrder(baseGift);
  const order = { id: "ph_gift1", ...value, price: computePrice(value) };
  const { text } = orderNotification(order);
  assert.ok(text.includes("Book: Goodnight Moon"), text);
});

/* ---------- partner sites ---------- */
import { partnerFor, checkoutDetails, PARTNERS } from "./worker.js";

test("partner: only a keyed caller can use a partner", () => {
  assert.equal(partnerFor({ partner: "taxappealcheck" }, true), "taxappealcheck");
  assert.equal(partnerFor({ partner: "taxappealcheck" }, false), null);
  assert.equal(partnerFor({ partner: "taxappealcheck" }, undefined), null);
});

test("partner: unknown or missing partner ids are ignored", () => {
  assert.equal(partnerFor({ partner: "someone-else" }, true), null);
  assert.equal(partnerFor({ partner: "toString" }, true), null);
  assert.equal(partnerFor({ partner: "__proto__" }, true), null);
  assert.equal(partnerFor({}, true), null);
  assert.equal(partnerFor(null, true), null);
});

test("checkout: ordinary orders keep the Posthaste name and return to sendposthaste.com", () => {
  assert.deepEqual(checkoutDetails({ id: "ph_1", format: "letter" }), {
    name: "Posthaste letter",
    success_url: "https://sendposthaste.com/?order_id=ph_1&status=paid",
    cancel_url: "https://sendposthaste.com/?order_id=ph_1&status=cancelled",
  });
  assert.equal(checkoutDetails({ id: "ph_2", format: "postcard" }).name, "Posthaste handwritten postcard");
  assert.equal(checkoutDetails({ id: "ph_3", format: "card", partner: null }).name, "Posthaste thank you card");
});

test("checkout: a partner order shows the partner's product and returns to the partner", () => {
  const d = checkoutDetails({ id: "ph_9", format: "letter", partner: "taxappealcheck" });
  assert.equal(d.name, PARTNERS.taxappealcheck.product);
  assert.equal(d.success_url, "https://taxappealcheck.pages.dev/?mail=paid&order=ph_9");
  assert.equal(d.cancel_url, "https://taxappealcheck.pages.dev/?mail=cancelled&order=ph_9");
});

test("partner orders are priced like any letter ($4.95)", () => {
  assert.equal(priceOf({ ...baseLetter, partner: "taxappealcheck" }).total_cents, 495);
});
