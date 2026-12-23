// Ledger & Lattice: the autobook library (9.9.0) for Cloudflare Workers.
//
// One place that both the game and the website read and write, so they can't drift apart: the books players chose to
// send in, who owns which, what was paid, who is owed what, and the payouts. It also serves the website itself
// (site.html). Nothing here is needed to play the game; it's only used by players who open the library.
//
// James's rules (Dec 13 and Dec 23):
//   In the app, Google Play takes its 15% first. On the website, 10% goes to the buyer as store credit (it was the same 15%;
//   lowered to make up for the card company's fee).
//   Expenses come off the top as well, so both sides share them: on the website that's the card company's fee. Then 70%
//   of what's left goes to the author and 30% to the house.
//   Nobody is paid until $10.00 is ready. Stripe charges us $2 in any month that an author is paid, and 0.25% and 25c a
//   payout. That's split in half between the author and the house, so that both have a reason to send it less often.
//   Credit is backed by real money: it goes into a pool at the sale, and the pool pays when the credit is spent.
//
// Secrets (set in Cloudflare, never in this file): ADMIN_KEY, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
// PLAY_SERVICE_ACCOUNT (the JSON), MAIL_KEY. Each is optional: whatever isn't set up shows as "not open yet".

import { DurableObject } from "cloudflare:workers";
import SITE from "./site.html";

// ----- the numbers, all in one place -----
export const MONEY = {
  GOOGLE: 0.15,            // Google Play's cut in the app
  CREDIT: 0.10,            // James, Dec 23: the buyer's store credit on the website
  AUTHOR: 0.70,            // James: the author's share of the rest; the house keeps 30%
  CARD_FEE_FROM: "top",    // James, Dec 23: before the 70/30 split, so both share it ("house" would take it from our 30%)
  CARD_PCT: 0.029,         // Stripe's US card fee, used until the real one is known
  CARD_FIXED: 30,
  STEP: 50,                // Proposed: prices go in steps of 50 cents (Google Play needs a product for every price)
  MIN: 100,                // Proposed: the lowest price, $1.00
  MAX: 1850,               // above the highest price a character can reach ($18.20)
  HOLD_WEB_DAYS: 14,       // Proposed: an author's share is theirs to take once the refund time has passed
  HOLD_PLAY_DAYS: 45,      // Proposed: Google pays us in the middle of the month after a sale
  PAYOUT_MIN: 1000,        // James, Dec 23: $10.00
  AUTO_MIN: 10000,         // James, Dec 23: $100.00 is sent by itself on the first of the month, to everyone
  AUTO_SKIP_DAYS: 30,      // James, Dec 23: but not to somebody who has asked for a payout in the last 30 days
  PAYOUT_MONTH: 200,       // what Stripe charges us: $2 in any month an author is paid...
  PAYOUT_FIXED: 25,        // ...and 25 cents and 0.25% every time
  PAYOUT_PCT: 0.0025,
  PAYOUT_SPLIT: 0.5,       // James, Dec 23: half each
  WINDOW_DAYS: 7,          // James: the week before a book is listed
};
const DAY = 86400000;
const STRIPE_MIN = 50;     // Stripe won't charge a card less than 50 cents
const STRIPE_VERSION = "2026-12-16.endive";
const MAX_BODY = 2000000;
const SAMPLE_CHARS = 2600;
const PAGE = 200;          // catalogue rows in one answer

export function priceStep(cents) {
  const c = Math.round(cents / MONEY.STEP) * MONEY.STEP;
  return Math.max(MONEY.MIN, Math.min(MONEY.MAX, c));
}

export function productId(cents) {
  return "book_" + String(cents).padStart(4, "0");
}

// Who gets what when a book sells. credit: how much of the price the buyer paid with store credit (website only).
// realFee: Stripe's own number, once it's known. Everything is in whole cents, and the parts always add up to the cash.
export function split(price, shop, credit = 0, realFee = null) {
  if (shop === "play") {
    const google = Math.round(price * MONEY.GOOGLE), left = price - google;
    const author = Math.round(left * MONEY.AUTHOR);
    return { price, cash: price, skim: google, google, fee: 0, author, house: left - author, bonus: 0, pool: 0, credit: 0 };
  }
  const skim = Math.round(price * MONEY.CREDIT);
  const cash = price - credit;
  const fee = cash <= 0 ? 0 : (realFee === null ? Math.min(cash, Math.round(cash * MONEY.CARD_PCT) + MONEY.CARD_FIXED) : realFee);
  const left = price - skim - (MONEY.CARD_FEE_FROM === "top" ? fee : 0);
  const author = Math.round(left * MONEY.AUTHOR);
  // house: before the card fee, which is its own line in the ledger; what the house keeps is house less fee
  const house = price - skim - author;
  return { price, cash, skim, google: 0, fee, author, house, bonus: Math.round(cash * MONEY.CREDIT), pool: skim - credit, credit };
}

// What it costs to send an author their money, and who bears it. first: whether it's their first payout this month.
export function payoutCost(cents, first) {
  const full = (first ? MONEY.PAYOUT_MONTH : 0) + MONEY.PAYOUT_FIXED + Math.ceil(cents * MONEY.PAYOUT_PCT);
  const cut = Math.floor(full * MONEY.PAYOUT_SPLIT);
  return { cents, full, cut, ours: full - cut, net: cents - cut };
}

// ----- small tools -----
class Say extends Error {
  constructor(message, status = 400, code = "") { super(message); this.status = status; this.code = code; }
}
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const rnd = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const CARD_ABC = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
function newCard() {
  let out = "";
  while (out.length < 20) {
    for (const b of crypto.getRandomValues(new Uint8Array(32))) {
      if (b < 240 && out.length < 20) out += CARD_ABC[b % 30];   // 240 is 8 x 30, so every letter is as likely
    }
  }
  return "LL-" + out.match(/.{5}/g).join("-");
}
const plainCard = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^LL(?=.{20}$)/, "");
const money = (c) => (c < 0 ? "-" : "") + "$" + Math.floor(Math.abs(c) / 100) + "." + String(Math.abs(c) % 100).padStart(2, "0");
const text = (v, max) => String(v === null || v === undefined ? "" : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, max);
const line = (v, max) => text(v, max * 2).replace(/\s+/g, " ").slice(0, max);
const isEmail = (s) => /^[^\s@<>",;:]{1,64}@[^\s@<>",;:]{1,190}\.[A-Za-z]{2,24}$/.test(s);
function same(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function json(o, status = 200, headers = {}) {
  return new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
}
// Stripe's older calls take a form: {a: {b: 1}, c: [2]} is a[b]=1&c[0]=2
export function form(o, pre = "", out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(o)) {
    if (v === null || v === undefined) continue;
    const key = pre ? pre + "[" + k + "]" : k;
    if (typeof v === "object") form(v, key, out); else out.append(key, String(v));
  }
  return out;
}

// A book's chapters, cut out of its sealed text by its own headings, so the text that was fingerprinted is the only copy.
export function carve(body, heads) {
  const mark = "\nTHE STORY\n";
  const i0 = body.indexOf(mark);
  if (i0 < 0) throw new Say("This doesn't look like a finished book from the game.");
  const cuts = [];
  let at = i0 + mark.length - 1;
  for (const h of heads) {
    const i = body.indexOf("\n" + h + "\n", at);
    if (i < 0) throw new Say("One of the book's chapters couldn't be found in its text: " + String(h).slice(0, 60));
    cuts.push([i + 1, h]);
    at = i + 1 + h.length;
  }
  const out = [];
  let part = "";
  const lead = body.slice(i0 + mark.length, cuts.length ? cuts[0][0] : body.length).trim();
  if (/^PART [A-Z-]+: .+$/.test(lead)) part = lead;
  cuts.forEach((c, k) => {
    let b = body.slice(c[0] + c[1].length, k + 1 < cuts.length ? cuts[k + 1][0] : body.length).trim();
    const m = b.match(/(?:^|\n\n)(PART [A-Z-]+: [^\n]+)$/);
    const mine = part;
    part = "";
    if (m) { part = m[1]; b = b.slice(0, m.index).trim(); }   // the next part's name stands at the foot of this chapter
    out.push({ n: k + 1, part: mine, title: c[1], body: b });
  });
  return { front: body.slice(0, i0).trim(), chapters: out };
}

export function sampleOf(chapters) {
  const first = chapters.length ? chapters[0].body : "";
  if (first.length <= SAMPLE_CHARS) return first;
  const cut = first.lastIndexOf("\n\n", SAMPLE_CHARS);
  return first.slice(0, cut > 600 ? cut : SAMPLE_CHARS).trim();
}

const PEN_NO = /(https?:|www\.|@|\.com\b)/i;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, card TEXT UNIQUE, handle TEXT UNIQUE, pen TEXT DEFAULT '', email TEXT UNIQUE,
  created INTEGER, country TEXT DEFAULT '', stripe TEXT, stripe_live INTEGER DEFAULT 0, stripe_ready INTEGER DEFAULT 0, stripe_seen INTEGER DEFAULT 0,
  auto_pay INTEGER DEFAULT 0, agreed INTEGER DEFAULT 0, blocked INTEGER DEFAULT 0, last_auto TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS sessions (tok TEXT PRIMARY KEY, acct TEXT, kind TEXT, created INTEGER, seen INTEGER);
CREATE INDEX IF NOT EXISTS sessions_acct ON sessions(acct);
CREATE TABLE IF NOT EXISTS books (id TEXT PRIMARY KEY, author TEXT, title TEXT, pen TEXT, char TEXT, calling TEXT, second TEXT, genre TEXT, voice TEXT,
  roads TEXT, words INTEGER, chapters INTEGER, diff REAL, pct REAL, reason TEXT, sealed_cents INTEGER, cents INTEGER, hash TEXT UNIQUE, seal TEXT, blurb TEXT,
  sheet TEXT, sample TEXT, status TEXT, ok INTEGER DEFAULT 0, sent INTEGER, opens INTEGER, listed INTEGER DEFAULT 0, note TEXT DEFAULT '', rev INTEGER, ed TEXT);
CREATE INDEX IF NOT EXISTS books_rev ON books(rev);
CREATE INDEX IF NOT EXISTS books_author ON books(author);
CREATE INDEX IF NOT EXISTS books_status ON books(status);
CREATE TABLE IF NOT EXISTS chapters (book TEXT, n INTEGER, part TEXT, title TEXT, body TEXT, PRIMARY KEY (book, n));
CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, buyer TEXT, book TEXT, author TEXT, shop TEXT, cents INTEGER, credit INTEGER DEFAULT 0, status TEXT,
  session TEXT, pi TEXT UNIQUE, token TEXT UNIQUE, play_order TEXT, consumed INTEGER DEFAULT 0, fee INTEGER, created INTEGER, paid INTEGER, test INTEGER DEFAULT 0, note TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS orders_buyer ON orders(buyer);
CREATE INDEX IF NOT EXISTS orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS orders_book ON orders(book);
CREATE TABLE IF NOT EXISTS owned (acct TEXT, book TEXT, ord TEXT, at INTEGER, PRIMARY KEY (acct, book));
CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, who TEXT, kind TEXT, cents INTEGER, ord TEXT, payout TEXT, free INTEGER, test INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS ledger_who ON ledger(who, test);
CREATE INDEX IF NOT EXISTS ledger_ord ON ledger(ord);
CREATE TABLE IF NOT EXISTS payouts (id TEXT PRIMARY KEY, author TEXT, cents INTEGER, status TEXT, transfer TEXT, at INTEGER, why TEXT DEFAULT '', test INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, book TEXT, who TEXT, why TEXT, at INTEGER, done INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS hides (acct TEXT, handle TEXT, PRIMARY KEY (acct, handle));
CREATE TABLE IF NOT EXISTS mails (email TEXT PRIMARY KEY, code TEXT, acct TEXT, until INTEGER, tries INTEGER);
CREATE TABLE IF NOT EXISTS limits (k TEXT PRIMARY KEY, n INTEGER, until INTEGER);
CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, at INTEGER);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
`;

const BOOK_ROW = "b.id, b.title, b.pen, a.handle, b.char, b.calling, b.second, b.genre, b.voice, b.roads, b.words, b.chapters, b.cents, b.reason, b.blurb, b.listed, b.rev";

export class Library extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec(SCHEMA);
    // 9.9.2: what a payout cost, for a library that was already open before it was split
    const has = this.sql.exec("SELECT * FROM meta WHERE k=?", "payout_cost").toArray().length;
    if (!has) {
      for (const col of ["cut", "full"]) { try { this.sql.exec("ALTER TABLE payouts ADD COLUMN " + col + " INTEGER DEFAULT 0"); } catch (e) { /* it has it */ } }
      this.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", "payout_cost", "1");
    }
    if (!this.meta("payout_auto")) {
      // 9.9.4: whether a payout was sent by itself or asked for
      try { this.sql.exec("ALTER TABLE payouts ADD COLUMN auto INTEGER DEFAULT 0"); } catch (e) { /* it has it */ }
      this.setMeta("payout_auto", "1");
    }
    if (!this.meta("auto_off")) {
      // 9.9.3: being paid every month from $10.00 starts switched off; until now nobody had been asked
      this.run("UPDATE accounts SET auto_pay=0, last_auto=''");
      this.setMeta("auto_off", "1");
    }
    this.now = () => Date.now();
    this.gtok = null;
  }

  q(s, ...a) { return this.sql.exec(s, ...a).toArray(); }
  one(s, ...a) { return this.q(s, ...a)[0] || null; }
  run(s, ...a) { this.sql.exec(s, ...a); }
  tx(fn) { return this.ctx.storage.transactionSync(fn); }
  meta(k, d = "") { const r = this.one("SELECT v FROM meta WHERE k=?", k); return r ? r.v : d; }
  setMeta(k, v) { this.run("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", k, String(v)); }
  // every change to what the shelves show gets the next number; the game asks for "everything since N"
  nextRev() { const r = Number(this.meta("rev", "0")) + 1; this.setMeta("rev", r); return r; }

  // ----- what's set up -----
  key() { return String(this.env.STRIPE_SECRET_KEY || "").trim(); }
  test() { return /^(sk|rk)_test_/.test(this.key()) ? 1 : 0; }
  webOpen() { return this.key() !== "" && String(this.env.STRIPE_WEBHOOK_SECRET || "") !== ""; }
  playOpen() { return String(this.env.PLAY_SERVICE_ACCOUNT || "").trim() !== "" && this.pkg() !== ""; }
  mailOpen() { return String(this.env.MAIL_KEY || "") !== "" && String(this.env.MAIL_FROM || "") !== ""; }
  pkg() { return String(this.env.PLAY_PACKAGE || "").trim(); }
  home() { return String(this.env.SITE_URL || this.origin || "").replace(/\/+$/, ""); }

  // ----- the door -----
  async fetch(request) {
    const url = new URL(request.url);
    this.origin = url.origin;
    try {
      return await this.route(request, url);
    } catch (e) {
      if (e instanceof Say) return json({ error: e.message, code: e.code }, e.status);
      console.error("library:", e && e.stack ? e.stack : e);
      return json({ error: "Something went wrong on our side. Try again in a minute." }, 500);
    }
  }

  async route(req, url) {
    const p = url.pathname.replace(/^\/api/, "").replace(/\/+$/, "") || "/";
    if (p === "/stripe/webhook" && req.method === "POST") return this.webhook(req);
    let body = {};
    if (req.method === "POST") {
      // a form on somebody else's page can't send this header, so it can't act as a signed-in reader
      if (!req.headers.get("x-ll")) throw new Say("That request didn't come from the library.", 403);
      if (Number(req.headers.get("content-length") || 0) > MAX_BODY) throw new Say("That's too big to send.", 413);
      const raw = await req.text();
      if (raw.length > MAX_BODY) throw new Say("That's too big to send.", 413);
      try { body = raw ? JSON.parse(raw) : {}; } catch (e) { throw new Say("That couldn't be read."); }
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new Say("That couldn't be read.");
    } else if (req.method !== "GET") {
      throw new Say("Not that way.", 405);
    }
    const ip = await sha("ip" + new Date(this.now()).toISOString().slice(0, 10) + (req.headers.get("cf-connecting-ip") || "?"));
    const me = await this.who(req);
    const c = { req, url, body, ip, me, app: req.headers.get("x-ll") === "app" };
    const bm = p.match(/^\/book\/([a-z0-9_]{4,40})(\/text)?$/);
    if (bm && req.method === "GET") return bm[2] ? this.bookText(c, bm[1]) : this.bookPage(c, bm[1]);
    const table = {
      "GET /info": () => this.info(c), "GET /books": () => this.books(c), "GET /me": () => this.meOut(c),
      "POST /me": () => this.meSet(c), "POST /account/new": () => this.accountNew(c), "POST /account/signin": () => this.signIn(c),
      "POST /account/signout": () => this.signOut(c), "POST /account/card": () => this.cardNew(c), "POST /account/join": () => this.join(c),
      "POST /account/delete": () => this.accountDelete(c), "POST /email/start": () => this.mailStart(c), "POST /email/finish": () => this.mailFinish(c),
      "POST /submit": () => this.submit(c), "POST /withdraw": () => this.withdraw(c), "GET /author": () => this.author(c),
      "POST /author/stripe": () => this.stripeStart(c), "POST /author/dashboard": () => this.stripeDash(c), "POST /author/payout": () => this.payoutAsk(c),
      "POST /buy": () => this.buy(c), "GET /order": () => this.orderSee(c), "POST /play/order": () => this.playOrder(c), "POST /play/done": () => this.playDone(c),
      "POST /report": () => this.report(c), "POST /hide": () => this.hide(c), "POST /admin/signin": () => this.adminIn(c),
      "GET /admin/desk": () => this.admin(c, "desk"), "POST /admin/book": () => this.admin(c, "book"), "POST /admin/report": () => this.admin(c, "report"),
      "POST /admin/refund": () => this.admin(c, "refund"), "POST /admin/prices": () => this.admin(c, "prices"), "POST /admin/sweep": () => this.admin(c, "sweep"),
      "POST /admin/cleartest": () => this.admin(c, "cleartest"), "POST /admin/account": () => this.admin(c, "account"), "GET /admin/sales": () => this.admin(c, "sales"),
    };
    const f = table[req.method + " " + p];
    if (!f) throw new Say("There's nothing here.", 404);
    return f();
  }

  limit(k, max, secs) {
    const t = this.now();
    const r = this.one("SELECT n, until FROM limits WHERE k=?", k);
    if (!r || r.until < t) { this.run("INSERT OR REPLACE INTO limits (k, n, until) VALUES (?, 1, ?)", k, t + secs * 1000); return; }
    if (r.n >= max) throw new Say("That's too many tries for now. Wait a while, then try again.", 429, "slow");
    this.run("UPDATE limits SET n=n+1 WHERE k=?", k);
  }

  // ----- who's asking -----
  tokenOf(req, name = "ll") {
    const a = req.headers.get("authorization") || "";
    if (name === "ll" && a.startsWith("Bearer ")) return a.slice(7).trim();
    const m = (req.headers.get("cookie") || "").match(new RegExp("(?:^|; )" + name + "=([a-f0-9]{64})"));
    return m ? m[1] : "";
  }

  async who(req) {
    const t = this.tokenOf(req);
    if (!t) return null;
    const h = await sha(t);
    const s = this.one("SELECT s.kind, s.seen, a.* FROM sessions s JOIN accounts a ON a.id=s.acct WHERE s.tok=? AND s.kind!='admin'", h);
    if (!s) return null;
    if (this.now() - s.seen > DAY) this.run("UPDATE sessions SET seen=? WHERE tok=?", this.now(), h);
    return s;
  }

  need(c) {
    if (!c.me) throw new Say("Sign in with your library card first.", 401, "signin");
    if (c.me.blocked) throw new Say("This account has been closed by the library.", 403, "blocked");
    return c.me;
  }

  cookie(name, tok, days) {
    return name + "=" + tok + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + Math.round(days * 86400);
  }

  // Signs somebody in. The game keeps its key itself; a browser gets a cookie that the page's own script can't read.
  async letIn(c, acct, extra = {}) {
    const tok = rnd(32);
    this.run("INSERT INTO sessions (tok, acct, kind, created, seen) VALUES (?, ?, ?, ?, ?)", await sha(tok), acct, c.app ? "app" : "site", this.now(), this.now());
    const me = this.one("SELECT * FROM accounts WHERE id=?", acct);
    const out = { ...extra, me: this.meData(me) };
    if (c.app) return json({ ...out, tok });
    return json(out, 200, { "set-cookie": this.cookie("ll", tok, 390) });
  }

  makeAccount(cardHash) {
    const id = "a_" + rnd(10);
    this.run("INSERT INTO accounts (id, card, handle, auto_pay, created) VALUES (?, ?, ?, 0, ?)", id, cardHash, "w" + rnd(6), this.now());
    return id;
  }

  async accountNew(c) {
    if (c.me) return json({ me: this.meData(c.me) });
    this.limit("new:" + c.ip, 12, 3600);
    const card = newCard();
    return this.letIn(c, this.makeAccount(await sha(plainCard(card))), { card });
  }

  async signIn(c) {
    this.limit("card:" + c.ip, 20, 900);
    const p = plainCard(c.body.card);
    if (p.length !== 20) throw new Say("A library card has twenty letters and numbers after LL. Check that none are missing.");
    const a = this.one("SELECT * FROM accounts WHERE card=?", await sha(p));
    if (!a) throw new Say("No library card matches that. Check the letters and try again.", 404);
    if (a.blocked) throw new Say("This account has been closed by the library.", 403, "blocked");
    return this.letIn(c, a.id);
  }

  async signOut(c) {
    const t = this.tokenOf(c.req);
    if (t) this.run("DELETE FROM sessions WHERE tok=?", await sha(t));
    return json({ ok: true }, 200, c.app ? {} : { "set-cookie": this.cookie("ll", "0", 0) });
  }

  // A new card for the same account: the old one stops working, and so does every other device that was signed in.
  async cardNew(c) {
    const me = this.need(c);
    this.limit("recard:" + me.id, 5, 86400);
    const card = newCard();
    const h = await sha(plainCard(card));
    const t = await sha(this.tokenOf(c.req));
    this.tx(() => {
      this.run("UPDATE accounts SET card=? WHERE id=?", h, me.id);
      this.run("DELETE FROM sessions WHERE acct=? AND tok!=?", me.id, t);
    });
    return json({ card });
  }

  // The game made an account of its own and the player has another card already: everything moves onto that card.
  async join(c) {
    const me = this.need(c);
    this.limit("card:" + c.ip, 20, 900);
    const to = this.one("SELECT * FROM accounts WHERE card=?", await sha(plainCard(c.body.card)));
    if (!to) throw new Say("No library card matches that. Check the letters and try again.", 404);
    if (to.id === me.id) return json({ me: this.meData(me) });
    if (to.blocked) throw new Say("This account has been closed by the library.", 403, "blocked");
    this.merge(me, to);
    return this.letIn(c, to.id);
  }

  merge(from, to) {
    if (from.stripe && to.stripe) throw new Say("Both cards are set up to be paid by Stripe, so they can't be joined. Sign out, then sign in with the other card.");
    if (this.one("SELECT 1 AS x FROM payouts WHERE author=? AND status='sending'", from.id)) throw new Say("A payout is on its way. Join the cards once it has arrived.");
    this.tx(() => {
      for (const o of this.q("SELECT * FROM owned WHERE acct=?", from.id)) this.run("INSERT OR IGNORE INTO owned (acct, book, ord, at) VALUES (?, ?, ?, ?)", to.id, o.book, o.ord, o.at);
      this.run("DELETE FROM owned WHERE acct=?", from.id);
      const r = this.nextRev();
      this.run("UPDATE books SET author=?, rev=? WHERE author=?", to.id, r, from.id);
      this.run("UPDATE orders SET buyer=? WHERE buyer=?", to.id, from.id);
      this.run("UPDATE orders SET author=? WHERE author=?", to.id, from.id);
      this.run("UPDATE payouts SET author=? WHERE author=?", to.id, from.id);
      this.run("UPDATE ledger SET who=? WHERE who=?", "a:" + to.id, "a:" + from.id);
      this.run("UPDATE ledger SET who=? WHERE who=?", "c:" + to.id, "c:" + from.id);
      this.run("INSERT OR IGNORE INTO hides (acct, handle) SELECT ?, handle FROM hides WHERE acct=?", to.id, from.id);
      this.run("DELETE FROM hides WHERE acct=?", from.id);
      if (from.stripe) this.run("UPDATE accounts SET stripe=?, stripe_live=?, stripe_ready=?, country=? WHERE id=?", from.stripe, from.stripe_live, from.stripe_ready, from.country, to.id);
      if (!to.pen && from.pen) this.run("UPDATE accounts SET pen=? WHERE id=?", from.pen, to.id);
      if (from.agreed > to.agreed) this.run("UPDATE accounts SET agreed=? WHERE id=?", from.agreed, to.id);
      this.run("DELETE FROM sessions WHERE acct=?", from.id);
      this.run("DELETE FROM accounts WHERE id=?", from.id);
      if (!to.email && from.email) this.run("UPDATE accounts SET email=? WHERE id=?", from.email, to.id);
    });
  }

  // Google Play asks for this of any app that makes accounts. Sales records stay, with nobody's name on them.
  async accountDelete(c) {
    const me = this.need(c);
    const b = this.balance("a:" + me.id);
    const left = b.free + b.held;
    if (left > 0 && c.body.forfeit !== true) throw new Say("You're still owed " + money(left) + ". Get paid first, or confirm that you're giving it up.", 409, "owed");
    if (this.one("SELECT 1 AS x FROM payouts WHERE author=? AND status='sending'", me.id)) throw new Say("A payout is on its way. Delete the account once it has arrived.", 409);
    this.tx(() => {
      const r = this.nextRev();
      for (const bk of this.q("SELECT id FROM books WHERE author=?", me.id)) {
        // readers who paid keep their copy; it's no longer sold, and the author's name comes off it. Its fingerprint goes
        // too, so that they can send it in again if they ever come back
        this.run("UPDATE books SET status='removed', pen='A former author', note='', hash=NULL, rev=? WHERE id=?", r, bk.id);
        if (!this.one("SELECT 1 AS x FROM owned WHERE book=? AND acct!=?", bk.id, me.id)) {
          this.run("DELETE FROM chapters WHERE book=?", bk.id);
          this.run("UPDATE books SET sheet='', sample='', blurb='', title='', char='' WHERE id=?", bk.id);
        }
      }
      // what they gave up stops being owed: their share and their credit go to the house, and the pool pays it over
      const cr = this.credit(me.id), x = { test: this.test() };
      this.run("UPDATE ledger SET free=? WHERE who=? AND free>?", this.now(), "a:" + me.id, this.now());
      this.put("a:" + me.id, "given up", -left, x);
      this.put("c:" + me.id, "given up", -cr, x);
      this.put("pool", "given up", -cr, x);
      this.put("house", "given up", left + cr, x);
      for (const t of ["owned", "hides"]) this.run("DELETE FROM " + t + " WHERE acct=?", me.id);
      this.run("DELETE FROM sessions WHERE acct=?", me.id);
      this.run("DELETE FROM accounts WHERE id=?", me.id);
    });
    return json({ ok: true }, 200, c.app ? {} : { "set-cookie": this.cookie("ll", "0", 0) });
  }

  meData(a) {
    if (!a) return null;
    return { id: a.id, handle: a.handle, pen: a.pen, email: a.email || "", credit: this.credit(a.id), agreed: a.agreed > 0, auto_pay: a.auto_pay === 1,
      owned: this.ownedIds(a.id), mine: this.q("SELECT id, title, status, hash, seal, opens, note, cents FROM books WHERE author=? ORDER BY sent DESC", a.id),
      hides: this.q("SELECT handle FROM hides WHERE acct=?", a.id).map((r) => r.handle) };
  }

  ownedIds(acct) {
    return this.q("SELECT w.book FROM owned w JOIN orders o ON o.id=w.ord WHERE w.acct=? AND (o.test=0 OR o.shop='play' OR ?=1) ORDER BY w.at DESC", acct, this.test()).map((r) => r.book);
  }

  meOut(c) { return json({ me: this.meData(c.me) }); }

  meSet(c) {
    const me = this.need(c);
    if (c.body.pen !== undefined) this.run("UPDATE accounts SET pen=? WHERE id=?", this.penOk(c.body.pen), me.id);
    if (c.body.auto_pay !== undefined) this.run("UPDATE accounts SET auto_pay=? WHERE id=?", c.body.auto_pay ? 1 : 0, me.id);
    return json({ me: this.meData(this.one("SELECT * FROM accounts WHERE id=?", me.id)) });
  }

  penOk(v) {
    const p = line(v, 40);
    if (p.length < 2) throw new Say("Choose an author name of at least two letters.");
    if (PEN_NO.test(p)) throw new Say("An author name can't be a link or an address.");
    return p;
  }

  // ----- signing in by email (only when a mail service is set up) -----
  async mailStart(c) {
    if (!this.mailOpen()) throw new Say("Signing in by email isn't set up yet. Use your library card.", 503);
    const email = line(c.body.email, 250).toLowerCase();
    if (!isEmail(email)) throw new Say("That doesn't look like an email address.");
    this.limit("mail:" + c.ip, 6, 3600);
    this.limit("mailto:" + await sha(email), 4, 3600);
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
    this.run("INSERT OR REPLACE INTO mails (email, code, acct, until, tries) VALUES (?, ?, ?, ?, 0)", email, await sha(email + code), c.me ? c.me.id : null, this.now() + 15 * 60000);
    const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { authorization: "Bearer " + this.env.MAIL_KEY, "content-type": "application/json" },
      body: JSON.stringify({ from: this.env.MAIL_FROM, to: [email], subject: code + " is your library code", text: "Your code for the Ledger & Lattice autobook library is " + code + ".\n\nIt works for 15 minutes. If you didn't ask for it, you can ignore this message." }) });
    if (!r.ok) throw new Say("The email couldn't be sent. Check the address, or use your library card.", 502);
    return json({ ok: true });
  }

  async mailFinish(c) {
    const email = line(c.body.email, 250).toLowerCase();
    const m = this.one("SELECT * FROM mails WHERE email=?", email);
    if (!m || m.until < this.now() || m.tries >= 5) throw new Say("That code has run out. Ask for a new one.", 410);
    this.run("UPDATE mails SET tries=tries+1 WHERE email=?", email);
    if (!same(m.code, await sha(email + String(c.body.code || "").replace(/\D/g, "")))) throw new Say("That isn't the code. Check the email and try again.");
    this.run("DELETE FROM mails WHERE email=?", email);
    const has = this.one("SELECT * FROM accounts WHERE email=?", email);
    if (has) {
      if (has.blocked) throw new Say("This account has been closed by the library.", 403, "blocked");
      if (c.me && c.me.id !== has.id) this.merge(c.me, has);   // both are proved to be theirs, so they become one
      return this.letIn(c, has.id);
    }
    if (c.me) {
      this.run("UPDATE accounts SET email=? WHERE id=?", email, c.me.id);
      return json({ me: this.meData(this.one("SELECT * FROM accounts WHERE id=?", c.me.id)) });
    }
    const card = newCard();
    const id = this.makeAccount(await sha(plainCard(card)));
    this.run("UPDATE accounts SET email=? WHERE id=?", email, id);
    return this.letIn(c, id, { card });
  }

  // ----- the shelves -----
  info(c) {
    return json({ v: 1, web: this.webOpen(), play: this.playOpen(), mail: this.mailOpen(), test: this.test() === 1, rev: Number(this.meta("rev", "0")),
      skim: MONEY.CREDIT, author: MONEY.AUTHOR, step: MONEY.STEP, min: MONEY.MIN, window_days: MONEY.WINDOW_DAYS, hold_days: MONEY.HOLD_WEB_DAYS,
      hold_play_days: MONEY.HOLD_PLAY_DAYS, payout_min: MONEY.PAYOUT_MIN, ten: { web: split(1000, "web"), play: split(1000, "play") }, support: String(this.env.SUPPORT_EMAIL || "") });
  }

  // Approved books whose week is over go on the shelves. Asked on every visit, so it never waits for the nightly sweep.
  openWindows() {
    const due = this.q("SELECT id FROM books WHERE status='window' AND ok=1 AND opens<=?", this.now());
    if (!due.length) return;
    this.tx(() => {
      const r = this.nextRev();
      for (const b of due) this.run("UPDATE books SET status='listed', listed=?, rev=? WHERE id=?", this.now(), r, b.id);
    });
  }

  // Everything on the shelves that changed after `since`, oldest change first; "gone" is what has left them.
  books(c) {
    this.openWindows();
    const since = Math.max(0, parseInt(c.url.searchParams.get("since") || "0", 10) || 0);
    const rows = this.q("SELECT " + BOOK_ROW + ", b.status FROM books b LEFT JOIN accounts a ON a.id=b.author WHERE b.rev>? AND (b.status='listed' OR (?>0 AND b.listed>0)) ORDER BY b.rev, b.id LIMIT ?", since, since, 5000);
    const books = [];
    const gone = [];
    let upto = since;
    let more = false;
    for (const r of rows) {
      if (books.length + gone.length >= PAGE && r.rev !== upto) { more = true; break; }   // never part-way through one change
      upto = r.rev;
      if (r.status === "listed") { delete r.status; books.push(r); } else gone.push(r.id);
    }
    return json({ books, gone, rev: more ? upto : Number(this.meta("rev", "0")), more });
  }

  bookOf(id) {
    return this.one("SELECT " + BOOK_ROW + ", b.author, b.status, b.sheet, b.sample, b.diff, b.pct, b.sealed_cents, b.opens, b.note FROM books b LEFT JOIN accounts a ON a.id=b.author WHERE b.id=?", id);
  }

  async may(c, b) {
    if (c.me && (b.author === c.me.id || this.ownedIds(c.me.id).includes(b.id))) return true;
    return this.isAdmin(c.req);
  }

  async bookPage(c, id) {
    this.openWindows();
    const b = this.bookOf(id);
    const may = b ? await this.may(c, b) : false;
    if (!b || (b.status !== "listed" && !may)) throw new Say("That book isn't on the shelves.", 404);
    const heads = this.q("SELECT n, part, title FROM chapters WHERE book=? AND n>0 ORDER BY n", id);
    const mine = !!c.me && b.author === c.me.id;
    const { author, sealed_cents, note, opens, ...pub } = b;
    return json({ book: { ...pub, contents: heads }, may_read: may, mine, on_sale: b.status === "listed", product: productId(b.cents) });
  }

  async bookText(c, id) {
    const b = this.bookOf(id);
    if (!b) throw new Say("That book isn't here.", 404);
    if (!(await this.may(c, b))) throw new Say(c.me ? "You don't own this book." : "Sign in with your library card first.", c.me ? 403 : 401, c.me ? "" : "signin");
    const rows = this.q("SELECT n, part, title, body FROM chapters WHERE book=? ORDER BY n", id);
    return json({ id, title: b.title, pen: b.pen, front: rows.length && rows[0].n === 0 ? rows[0].body : "", chapters: rows.filter((r) => r.n > 0) });
  }

  report(c) {
    this.limit("report:" + c.ip, 10, 86400);
    const b = this.one("SELECT id FROM books WHERE id=?", line(c.body.book, 40));
    if (!b) throw new Say("That book isn't here.", 404);
    const why = text(c.body.why, 600);
    if (why.length < 3) throw new Say("Say what's wrong with it, so that we know what to look for.");
    this.run("INSERT INTO reports (book, who, why, at) VALUES (?, ?, ?, ?)", b.id, c.me ? c.me.id : "", why, this.now());
    return json({ ok: true });
  }

  hide(c) {
    const me = this.need(c);
    const h = line(c.body.handle, 40);
    if (!h) throw new Say("Whose books?");
    if (c.body.off) this.run("DELETE FROM hides WHERE acct=? AND handle=?", me.id, h);
    else this.run("INSERT OR IGNORE INTO hides (acct, handle) VALUES (?, ?)", me.id, h);
    return json({ me: this.meData(me) });
  }

  // ----- sending a book in: only ever because its player asked to -----
  async submit(c) {
    const me = this.need(c);
    const d = c.body;
    if (d.agree !== true) throw new Say("Agree to the author terms first.");
    this.limit("submit:" + me.id, 20, 86400);
    const body = String(d.text || "");
    if (body.length < 400 || body.length > 1500000) throw new Say("That isn't the length of a book from the game.");
    const h = await sha(body);
    if (!same(h, String(d.hash || ""))) throw new Say("The book arrived damaged. Try sending it again.", 422);
    const heads = (Array.isArray(d.heads) ? d.heads : []).slice(0, 500).map((x) => String(x).slice(0, 200));
    if (!heads.length) throw new Say("That book has no chapters.");
    const cut = carve(body, heads);
    const m = d.meta && typeof d.meta === "object" ? d.meta : {};
    const diff = Number(m.diff), pct = Number(m.pct);
    // the price is worked out here again, from the same two numbers the game used
    if (!(diff >= 0 && diff <= 18.2001 && pct >= 0 && pct <= 1)) throw new Say("The book's price doesn't add up.");
    const cents = Math.round(diff * pct * 100);
    if (Math.abs(cents - Number(m.cents)) > 2) throw new Say("The book's price doesn't add up.");
    const pen = this.penOk(d.pen || me.pen);
    const old = this.one("SELECT id, author, status FROM books WHERE hash=?", h);
    if (old && (old.author !== me.id || !["withdrawn", "declined"].includes(old.status))) {
      throw new Say(old.author === me.id ? "That book is already with the library." : "That book has already been sent in by another account.", 409, "already");
    }
    const back = Math.max(0, Math.min(8, Math.floor(Number(m.back) || 0)));   // the pages after the last chapter
    const id = old ? old.id : "b_" + rnd(6);
    const t = this.now();
    this.tx(() => {
      if (old) { this.run("DELETE FROM books WHERE id=?", id); this.run("DELETE FROM chapters WHERE book=?", id); }
      this.run("INSERT INTO books (id, author, title, pen, char, calling, second, genre, voice, roads, words, chapters, diff, pct, reason, sealed_cents, cents, hash, seal, blurb, sheet, sample, status, ok, sent, opens, rev, ed) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?)",
        id, me.id, line(m.title, 120) || "A story from the valley", pen, line(m.char, 60), line(m.calling, 60), line(m.second, 60), line(m.genre, 60), line(m.voice, 40), line(m.roads, 200),
        body.split(/\s+/).length, Math.max(1, cut.chapters.length - back), diff, pct, m.reason === "finished" ? "finished" : "died", cents, priceStep(cents), h,
        line(d.seal, 64), text(m.blurb, 400), text(m.sheet, 60000), sampleOf(cut.chapters), "window", t, t + MONEY.WINDOW_DAYS * DAY, this.nextRev(), line(m.ed, 20));
      this.run("INSERT INTO chapters (book, n, part, title, body) VALUES (?, 0, '', '', ?)", id, cut.front);
      for (const x of cut.chapters) this.run("INSERT INTO chapters (book, n, part, title, body) VALUES (?, ?, ?, ?, ?)", id, x.n, x.part, x.title, x.body);
      this.run("UPDATE accounts SET pen=?, agreed=? WHERE id=?", pen, t, me.id);
    });
    return json({ id, cents: priceStep(cents), opens: t + MONEY.WINDOW_DAYS * DAY, me: this.meData(this.one("SELECT * FROM accounts WHERE id=?", me.id)) });
  }

  // The author can take a book off sale whenever they like. Anyone who bought it keeps it.
  withdraw(c) {
    const me = this.need(c);
    const b = this.one("SELECT id, status, listed FROM books WHERE id=? AND author=?", line(c.body.book, 40), me.id);
    if (!b) throw new Say("That isn't one of your books.", 404);
    if (c.body.back === true) {
      if (b.status !== "withdrawn" || !b.listed) throw new Say("That book can't go back on the shelves from here. Send it in again.");
      this.run("UPDATE books SET status='listed', rev=? WHERE id=?", this.nextRev(), b.id);
    } else {
      if (!["window", "listed"].includes(b.status)) throw new Say("That book isn't on sale.");
      this.run("UPDATE books SET status='withdrawn', rev=? WHERE id=?", this.nextRev(), b.id);
    }
    return json({ me: this.meData(me) });
  }

  // ----- the ledger -----
  put(who, kind, cents, x = {}) {
    if (!cents) return;
    this.run("INSERT INTO ledger (at, who, kind, cents, ord, payout, free, test) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", this.now(), who, kind, cents, x.ord || null, x.payout || null, x.free || this.now(), x.test || 0);
  }

  balance(who) {
    const t = this.now();
    const r = this.one("SELECT COALESCE(SUM(CASE WHEN free<=? THEN cents ELSE 0 END), 0) AS free, COALESCE(SUM(CASE WHEN free>? THEN cents ELSE 0 END), 0) AS held, MIN(CASE WHEN free>? AND cents>0 THEN free END) AS nxt FROM ledger WHERE who=? AND test=?", t, t, t, who, this.test());
    return { free: r.free, held: r.held, next: r.nxt || 0 };
  }

  credit(acct) { return this.balance("c:" + acct).free; }

  sum(where, ...a) { return this.one("SELECT COALESCE(SUM(cents), 0) AS s FROM ledger WHERE test=? AND " + where, this.test(), ...a).s; }

  // A sale is final: the book is theirs, and every cent has somewhere to be. Safe to call twice for the same order.
  // Returns "paid", "already", or "dup" (they own the book from another order, so this one has to be given back).
  settle(ordId, x = {}) {
    return this.tx(() => {
      const o = this.one("SELECT * FROM orders WHERE id=?", ordId);
      if (!o) return "none";
      if (!["new", "expired", "pending"].includes(o.status)) return "already";
      const has = this.one("SELECT ord FROM owned WHERE acct=? AND book=?", o.buyer, o.book);
      const held = this.one("SELECT 1 AS x FROM ledger WHERE ord=? AND kind='hold'", o.id);
      if (held) this.run("DELETE FROM ledger WHERE ord=? AND kind='hold'", o.id);
      if (has && has.ord !== o.id) {
        this.run("UPDATE orders SET status='dup', paid=?, pi=COALESCE(?, pi), token=COALESCE(?, token), play_order=COALESCE(?, play_order) WHERE id=?", this.now(), x.pi || null, x.token || null, x.play_order || null, o.id);
        return "dup";
      }
      const test = x.test === undefined ? o.test : x.test;
      this.run("UPDATE orders SET status='paid', paid=?, test=?, pi=COALESCE(?, pi), token=COALESCE(?, token), play_order=COALESCE(?, play_order) WHERE id=?", this.now(), test, x.pi || null, x.token || null, x.play_order || null, o.id);
      this.run("INSERT OR REPLACE INTO owned (acct, book, ord, at) VALUES (?, ?, ?, ?)", o.buyer, o.book, o.id, this.now());
      this.entries(o, test);
      return "paid";
    });
  }

  entries(o, test, kind = "sale") {
    const s = split(o.cents, o.shop, o.credit, o.shop === "web" && o.fee !== null ? o.fee : null);
    const free = this.now() + (o.shop === "play" ? MONEY.HOLD_PLAY_DAYS : MONEY.HOLD_WEB_DAYS) * DAY;
    const x = { ord: o.id, test };
    this.put("a:" + o.author, kind, s.author, { ...x, free });
    this.put("house", kind, s.house, x);
    this.put("google", kind, s.google, x);
    this.put("pool", kind, s.pool, x);
    this.put("c:" + o.buyer, "spent", -s.credit, x);
    this.put("c:" + o.buyer, "bonus", s.bonus, x);
  }

  // Stripe's own fee, once it has told us. It comes off the top, before the author's share and the house's.
  feeSet(ordId, fee) {
    this.tx(() => {
      const o = this.one("SELECT * FROM orders WHERE id=?", ordId);
      if (!o || o.fee !== null) return;
      this.run("UPDATE orders SET fee=? WHERE id=?", fee, o.id);
      this.put("house", "card fee", -fee, { ord: o.id, test: o.test });
      // the sale was shared out on a guess at the fee; cards from abroad cost more, so put both shares right
      const more = split(o.cents, "web", o.credit, fee).author - split(o.cents, "web", o.credit).author;
      const l = this.one("SELECT free FROM ledger WHERE ord=? AND who=? ORDER BY id LIMIT 1", o.id, "a:" + o.author);
      if (more && l && o.status === "paid") {
        this.put("a:" + o.author, "fee put right", more, { ord: o.id, test: o.test, free: l.free });
        this.put("house", "fee put right", -more, { ord: o.id, test: o.test });
      }
    });
  }

  // The money went back (a refund, or a card company's dispute): undo every line of the sale but the card fee.
  undo(ordId, status) {
    return this.tx(() => {
      const o = this.one("SELECT * FROM orders WHERE id=?", ordId);
      if (!o || o.status !== "paid") return false;
      for (const l of this.q("SELECT * FROM ledger WHERE ord=? AND kind!='card fee' ORDER BY id", o.id)) {
        this.put(l.who, status, -l.cents, { ord: o.id, test: l.test, free: l.free });
      }
      this.run("UPDATE orders SET status=? WHERE id=?", status, o.id);
      this.run("DELETE FROM owned WHERE acct=? AND book=? AND ord=?", o.buyer, o.book, o.id);
      return true;
    });
  }

  // A dispute that we won: the sale stands again.
  redo(ordId) {
    this.tx(() => {
      const o = this.one("SELECT * FROM orders WHERE id=?", ordId);
      if (!o || o.status !== "disputed") return;
      this.run("UPDATE orders SET status='paid' WHERE id=?", o.id);
      this.run("INSERT OR IGNORE INTO owned (acct, book, ord, at) VALUES (?, ?, ?, ?)", o.buyer, o.book, o.id, this.now());
      this.entries(o, o.test, "dispute won");
    });
  }

  // ----- Stripe -----
  async stripe(method, path, data = null, idem = "") {
    if (!this.key()) throw new Say("Payments aren't set up yet.", 503, "closed");
    const v2 = path.startsWith("/v2/");
    const h = { authorization: "Bearer " + this.key(), "stripe-version": STRIPE_VERSION };
    let body;
    if (data && method === "POST") {
      h["content-type"] = v2 ? "application/json" : "application/x-www-form-urlencoded";
      body = v2 ? JSON.stringify(data) : form(data).toString();
    }
    if (idem) h["idempotency-key"] = idem;
    let r;
    try { r = await fetch("https://api.stripe.com" + path, { method, headers: h, body }); } catch (e) { const s = new Say("Stripe can't be reached. Try again in a minute.", 502, "stripe_net"); throw s; }
    let o = {};
    try { o = await r.json(); } catch (e) { o = {}; }
    if (!r.ok) {
      const er = o.error || o;
      console.error("stripe", path, r.status, er.code || "", er.message || "");
      const s = new Say(er.message || "Stripe refused that.", 502, r.status >= 500 || r.status === 429 || r.status === 409 ? "stripe_net" : "stripe_no");
      s.stripe = er.code || "";
      throw s;
    }
    return o;
  }

  sellable(c, id) {
    this.openWindows();
    const b = this.one("SELECT id, title, pen, author, cents, status, chapters FROM books WHERE id=?", id);
    if (!b || b.status !== "listed") throw new Say("That book isn't on sale any more.", 410);
    if (b.author === c.me.id) throw new Say("That's your own book. You can read it for nothing.", 409);
    if (this.ownedIds(c.me.id).includes(b.id)) throw new Say("You own this book already.", 409, "owned");
    return b;
  }

  async buy(c) {
    this.need(c);
    if (c.app) throw new Say("In the game, books are bought through Google Play.", 400);
    if (!this.webOpen()) throw new Say("Buying on the website isn't open yet.", 503, "closed");
    const b = this.sellable(c, line(c.body.book, 40));
    this.limit("buy:" + c.me.id, 30, 3600);
    // an unfinished checkout for the same book lets go of its credit first
    for (const o of this.q("SELECT id, session FROM orders WHERE buyer=? AND book=? AND status='new' AND shop='web'", c.me.id, b.id)) await this.settleOrLetGo(o, true);
    if (this.ownedIds(c.me.id).includes(b.id)) throw new Say("You own this book already.", 409, "owned");
    const id = "o_" + rnd(10);
    const o = this.tx(() => {
      let use = c.body.credit === false ? 0 : Math.max(0, Math.min(b.cents, this.credit(c.me.id)));
      const cash = b.cents - use;
      if (cash > 0 && cash < STRIPE_MIN) use = b.cents - STRIPE_MIN;
      this.run("INSERT INTO orders (id, buyer, book, author, shop, cents, credit, status, created, test) VALUES (?, ?, ?, ?, 'web', ?, ?, 'new', ?, ?)", id, c.me.id, b.id, b.author, b.cents, use, this.now(), this.test());
      this.put("c:" + c.me.id, "hold", -use, { ord: id, test: this.test() });
      return { use, cash: b.cents - use };
    });
    if (o.cash === 0) { this.settle(id); return json({ done: true, order: id }); }
    const item = { quantity: 1, price_data: { currency: "usd", unit_amount: o.cash, product_data: { name: b.title, description: "By " + b.pen + ", " + b.chapters + " chapters" + (o.use ? ". " + money(b.cents) + ", less " + money(o.use) + " of your credit" : "") } } };
    const s = { mode: "payment", client_reference_id: id, success_url: this.home() + "/bought/" + id, cancel_url: this.home() + "/book/" + b.id,
      expires_at: Math.floor(this.now() / 1000) + 1860, metadata: { order: id }, payment_intent_data: { metadata: { order: id }, transfer_group: id, description: "Autobook: " + b.title },
      line_items: [item], customer_email: c.me.email || undefined };
    if (String(this.env.STRIPE_TAX || "") === "on") {
      s.automatic_tax = { enabled: true };
      item.price_data.tax_behavior = "exclusive";
      item.price_data.product_data.tax_code = String(this.env.STRIPE_TAX_CODE || "txcd_10302000");
    }
    let ses;
    try { ses = await this.stripe("POST", "/v1/checkout/sessions", s, id); } catch (e) { this.letGo(id); throw e; }
    this.run("UPDATE orders SET session=? WHERE id=?", ses.id, id);
    return json({ url: ses.url, order: id });
  }

  letGo(id) {
    this.tx(() => {
      this.run("UPDATE orders SET status='expired' WHERE id=? AND status='new'", id);
      if (this.one("SELECT 1 AS x FROM orders WHERE id=? AND status='expired'", id)) this.run("DELETE FROM ledger WHERE ord=? AND kind='hold'", id);
    });
  }

  // What did Stripe make of this checkout? Used by the "thank you" page, by the nightly sweep, and before a second try,
  // so a sale is never lost because one message from Stripe didn't arrive.
  async settleOrLetGo(o, close = false) {
    if (!o.session) { this.letGo(o.id); return; }
    let s = await this.stripe("GET", "/v1/checkout/sessions/" + o.session);
    if (close && s.status === "open") {
      try { s = await this.stripe("POST", "/v1/checkout/sessions/" + o.session + "/expire", {}); } catch (e) { s = await this.stripe("GET", "/v1/checkout/sessions/" + o.session); }
    }
    await this.fromSession(s);
  }

  async fromSession(s) {
    const id = (s.metadata && s.metadata.order) || s.client_reference_id || "";
    const o = this.one("SELECT * FROM orders WHERE id=? AND shop='web'", id);
    if (!o) return;
    if (s.payment_status === "paid") {
      const got = s.amount_subtotal === undefined || s.amount_subtotal === null ? s.amount_total : s.amount_subtotal;
      if (got !== o.cents - o.credit || String(s.currency).toLowerCase() !== "usd") { this.run("UPDATE orders SET note='The amount paid did not match' WHERE id=?", id); return; }
      const pi = typeof s.payment_intent === "string" ? s.payment_intent : (s.payment_intent || {}).id || null;
      const r = this.settle(id, { pi });
      if (r === "dup") await this.giveBack(id);
      if (r === "paid") await this.learnFee(id);
    } else if (s.status === "expired") {
      this.letGo(id);
    } else if (s.status === "complete" && o.status === "new") {
      this.run("UPDATE orders SET status='pending' WHERE id=?", id);   // a slow way of paying: the money isn't in yet
    }
  }

  async learnFee(id) {
    const o = this.one("SELECT * FROM orders WHERE id=?", id);
    if (!o || !o.pi || o.fee !== null) return;
    try {
      const pi = await this.stripe("GET", "/v1/payment_intents/" + o.pi + "?expand[]=latest_charge.balance_transaction");
      const bt = pi.latest_charge && pi.latest_charge.balance_transaction;
      if (bt && typeof bt === "object" && Number.isInteger(bt.fee)) this.feeSet(id, bt.fee);
    } catch (e) { /* the nightly sweep asks again */ }
  }

  async giveBack(id) {
    const o = this.one("SELECT * FROM orders WHERE id=?", id);
    if (!o || !o.pi) return;
    try {
      await this.stripe("POST", "/v1/refunds", { payment_intent: o.pi, metadata: { order: id } }, "back_" + id);
      this.run("UPDATE orders SET status='refunded', note='Bought twice; the second was refunded' WHERE id=?", id);
    } catch (e) { this.run("UPDATE orders SET note='Bought twice; the refund has not gone through yet' WHERE id=?", id); }
  }

  async webhook(req) {
    const raw = await req.text();
    const secret = String(this.env.STRIPE_WEBHOOK_SECRET || "");
    if (!secret) return json({ error: "not set up" }, 503);
    const parts = (req.headers.get("stripe-signature") || "").split(",").map((x) => x.trim().split("="));
    const t = (parts.find((x) => x[0] === "t") || [])[1] || "";
    if (!/^\d+$/.test(t) || Math.abs(this.now() / 1000 - Number(t)) > 300) return json({ error: "old or unsigned" }, 400);
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const want = hex(await crypto.subtle.sign("HMAC", key, enc.encode(t + "." + raw)));
    if (!parts.some((x) => x[0] === "v1" && same(want, x[1] || ""))) return json({ error: "bad signature" }, 400);
    const ev = JSON.parse(raw);
    if (this.one("SELECT 1 AS x FROM events WHERE id=?", ev.id)) return json({ ok: true, again: true });
    const ob = (ev.data && ev.data.object) || {};
    if (ev.type.startsWith("checkout.session.")) await this.fromSession(ob);
    else if (ev.type === "charge.refunded" || ev.type.startsWith("charge.dispute.")) {
      const pi = typeof ob.payment_intent === "string" ? ob.payment_intent : "";
      const o = this.one("SELECT id FROM orders WHERE pi=? OR id=?", pi || "-", (ob.metadata && ob.metadata.order) || "-");
      if (o) {
        if (ev.type === "charge.refunded" && ob.refunded === true) this.undo(o.id, "refunded");
        else if (ev.type === "charge.refunded") this.run("UPDATE orders SET note='Part of this was refunded in Stripe; the ledger still has the whole sale' WHERE id=?", o.id);
        else if (ev.type === "charge.dispute.created") this.undo(o.id, "disputed");
        else if (ev.type === "charge.dispute.closed" && ob.status === "won") this.redo(o.id);
      }
    }
    this.run("INSERT OR IGNORE INTO events (id, at) VALUES (?, ?)", ev.id, this.now());   // last, so that a failure is sent again
    return json({ ok: true });
  }

  async orderSee(c) {
    const me = this.need(c);
    const id = line(c.url.searchParams.get("id"), 40);
    let o = this.one("SELECT * FROM orders WHERE id=? AND buyer=?", id, me.id);
    if (!o) throw new Say("That order isn't yours.", 404);
    if (o.shop === "web" && o.status === "new" && o.session) { await this.settleOrLetGo(o); o = this.one("SELECT * FROM orders WHERE id=?", id); }
    return json({ status: o.status, book: o.book, cents: o.cents, credit_used: o.credit, bonus: o.shop === "web" ? split(o.cents, "web", o.credit).bonus : 0, me: this.meData(me) });
  }

  // ----- getting paid -----
  hasStripe(a) { return !!a.stripe && a.stripe_live === (this.test() ? 0 : 1); }   // an account made while testing is no use once live

  async stripeStart(c) {
    const me = this.need(c);
    this.limit("onb:" + me.id, 20, 3600);
    let acct = this.hasStripe(me) ? me.stripe : "";
    // the wrong country can only be put right by starting again, and only before Stripe has said yes
    if (acct && !me.stripe_ready && c.body.country && String(c.body.country).toUpperCase() !== me.country) acct = "";
    if (!acct) {
      const email = line(c.body.email || me.email, 250).toLowerCase();
      if (!isEmail(email)) throw new Say("Stripe needs an email address for you.", 400, "email");
      const country = line(c.body.country || String(this.env.PLATFORM_COUNTRY || "US"), 2).toUpperCase();
      if (!/^[A-Z]{2}$/.test(country)) throw new Say("Choose your country.");
      const r = await this.stripe("POST", "/v2/core/accounts", { contact_email: email, display_name: me.pen || "Autobook author", dashboard: "express", identity: { country: country.toLowerCase() },
        defaults: { responsibilities: { fees_collector: "application", losses_collector: "application" } },
        configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } }, metadata: { author: me.id }, include: ["configuration.recipient", "requirements"] },
        "acct_" + me.id + "_" + (this.test() ? "t" : "l") + "_" + country + "_" + (await sha(email)).slice(0, 8));
      acct = r.id;
      this.run("UPDATE accounts SET stripe=?, stripe_live=?, stripe_ready=0, country=? WHERE id=?", acct, this.test() ? 0 : 1, country, me.id);
    }
    const back = this.home() + "/paid-setup" + (c.app ? "?from=game" : "");
    const l = await this.stripe("POST", "/v2/core/account_links", { account: acct, use_case: { type: "account_onboarding", account_onboarding: { collection_options: { fields: "eventually_due" },
      refresh_url: back + (c.app ? "&" : "?") + "again=1", return_url: back } } });
    return json({ url: l.url });
  }

  async stripeDash(c) {
    const me = this.need(c);
    if (!this.hasStripe(me)) throw new Say("Set up getting paid first.", 409);
    const l = await this.stripe("POST", "/v1/accounts/" + me.stripe + "/login_links", {});
    return json({ url: l.url });
  }

  async stripeCheck(a, force = false) {
    if (!this.hasStripe(a)) return false;
    if (!force && (a.stripe_ready ? this.now() - a.stripe_seen < DAY : this.now() - a.stripe_seen < 20000)) return a.stripe_ready === 1;
    let ready = a.stripe_ready;
    try {
      const r = await this.stripe("GET", "/v2/core/accounts/" + a.stripe + "?include[0]=configuration.recipient");
      const cap = (((((r.configuration || {}).recipient || {}).capabilities || {}).stripe_balance || {}).stripe_transfers || {}).status;
      ready = cap === "active" ? 1 : 0;
    } catch (e) { if (e.code !== "stripe_net") ready = 0; }
    this.run("UPDATE accounts SET stripe_ready=?, stripe_seen=? WHERE id=?", ready, this.now(), a.id);
    return ready === 1;
  }

  async author(c) {
    const me = this.need(c);
    this.openWindows();
    const ready = await this.stripeCheck(me, c.url.searchParams.get("check") === "1");
    const b = this.balance("a:" + me.id);
    const books = this.q("SELECT id, title, status, ok, cents, opens, listed, note, words, chapters FROM books WHERE author=? ORDER BY sent DESC", me.id).map((x) => {
      const s = this.q("SELECT o.shop, COUNT(DISTINCT o.id) AS n, COALESCE(SUM(l.cents), 0) AS e FROM orders o JOIN ledger l ON l.ord=o.id AND l.who=? WHERE o.book=? AND o.status='paid' AND o.test=? GROUP BY o.shop", "a:" + me.id, x.id, this.test());
      const f = (k) => s.find((y) => y.shop === k) || { n: 0, e: 0 };
      return { ...x, web: f("web").n, play: f("play").n, earned: f("web").e + f("play").e, each: split(x.cents, "web").author, each_play: split(x.cents, "play").author };
    });
    return json({ books, money: { ...b, paid: this.one("SELECT COALESCE(SUM(cents-cut), 0) AS s FROM payouts WHERE author=? AND test=? AND status!='failed'", me.id, this.test()).s },
      now: payoutCost(Math.max(MONEY.PAYOUT_MIN, Math.min(b.free, b.free + b.held)), this.firstThisMonth(me.id)), payouts: this.q("SELECT id, cents-cut AS cents, cut, status, at, why FROM payouts WHERE author=? AND test=? ORDER BY at DESC LIMIT 40", me.id, this.test()),
      stripe: { has: this.hasStripe(me), ready, country: me.country, open: this.key() !== "" }, auto_pay: me.auto_pay === 1, min: MONEY.PAYOUT_MIN, auto_min: MONEY.AUTO_MIN, test: this.test() === 1, me: this.meData(me) });
  }

  async payoutAsk(c) {
    const me = this.need(c);
    if (!(await this.stripeCheck(me, true))) throw new Say("Finish setting up with Stripe first, so that there's somewhere to send it.", 409, "setup");
    const r = await this.pay(this.one("SELECT * FROM accounts WHERE id=?", me.id));
    if (r.why) throw new Say(r.why, 409, r.code || "");
    return json({ sent: r.cents, cut: r.cut });
  }

  // The balance is taken first and the money sent second, under one name, so two taps can never pay twice.
  async pay(a, auto = 0) {
    const id = "p_" + rnd(10);
    const cents = this.tx(() => {
      if (this.one("SELECT 1 AS x FROM payouts WHERE author=? AND status='sending'", a.id)) return -1;
      const b = this.balance("a:" + a.id);
      if (Math.min(b.free, b.free + b.held) < MONEY.PAYOUT_MIN) return 0;
      const amt = Math.min(b.free, b.free + b.held);
      const k = payoutCost(amt, this.firstThisMonth(a.id)), x = { payout: id, test: this.test() };
      this.run("INSERT INTO payouts (id, author, cents, cut, full, status, at, test, auto) VALUES (?, ?, ?, ?, ?, 'sending', ?, ?, ?)", id, a.id, amt, k.cut, k.full, this.now(), this.test(), auto);
      this.put("a:" + a.id, "payout", -k.net, x);
      this.put("a:" + a.id, "half of Stripe's charge", -k.cut, x);
      this.put("house", "half of Stripe's charge", -k.ours, x);
      return amt;
    });
    if (cents === -1) return { why: "A payout is already on its way.", code: "sending" };
    if (cents === 0) return { why: "There has to be " + money(MONEY.PAYOUT_MIN) + " ready before it can be sent.", code: "small" };
    return this.send(id);
  }

  firstThisMonth(author) {
    const d = new Date(this.now());
    return !this.one("SELECT 1 AS x FROM payouts WHERE author=? AND test=? AND status!='failed' AND at>=?", author, this.test(), Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  }

  async send(id) {
    const p = this.one("SELECT p.*, a.stripe FROM payouts p JOIN accounts a ON a.id=p.author WHERE p.id=?", id);
    if (!p || p.status !== "sending") return { why: "That payout is finished with." };
    try {
      // after a day Stripe may forget the name it was sent under, so look for it before sending it again
      if (this.now() - p.at > 20 * 3600000) {
        const l = await this.stripe("GET", "/v1/transfers?limit=1&transfer_group=" + id);
        if (l.data && l.data.length) { this.run("UPDATE payouts SET status='sent', transfer=? WHERE id=?", l.data[0].id, id); return { cents: p.cents - p.cut, cut: p.cut }; }
      }
      const t = await this.stripe("POST", "/v1/transfers", { amount: p.cents - p.cut, currency: "usd", destination: p.stripe, transfer_group: id, metadata: { payout: id, author: p.author }, description: "Autobook sales" }, id);
      this.run("UPDATE payouts SET status='sent', transfer=? WHERE id=?", t.id, id);
      return { cents: p.cents - p.cut, cut: p.cut };
    } catch (e) {
      if (e.code === "stripe_net") return { why: "Stripe didn't answer. Your money is safe, and it'll be sent again by itself.", code: "sending" };
      const low = e.stripe === "balance_insufficient";
      this.tx(() => {
        this.run("UPDATE payouts SET status='failed', why=? WHERE id=?", String(e.message).slice(0, 300), id);
        for (const l of this.q("SELECT who, cents, test FROM ledger WHERE payout=? ORDER BY id", id)) this.put(l.who, "payout returned", -l.cents, { payout: id, test: l.test });
      });
      return { why: low ? "The library's own account is being topped up. Nothing is lost; try again tomorrow." : "Stripe couldn't send it: " + e.message, code: low ? "low" : "failed" };
    }
  }

  // ----- Google Play -----
  async google(method, path, data = null) {
    const r = await fetch("https://androidpublisher.googleapis.com/androidpublisher/v3/applications/" + this.pkg() + path, { method,
      headers: { authorization: "Bearer " + (await this.googleToken()), ...(data ? { "content-type": "application/json" } : {}) }, body: data ? JSON.stringify(data) : undefined });
    const raw = await r.text();
    let o = {};
    try { o = raw ? JSON.parse(raw) : {}; } catch (e) { o = {}; }
    if (!r.ok) {
      console.error("google", path.slice(0, 60), r.status, (o.error || {}).message || "");
      const s = new Say("Google Play said: " + ((o.error || {}).message || "no") + ".", 502, r.status >= 500 || r.status === 429 ? "google_net" : "google_no");
      s.http = r.status;
      throw s;
    }
    return o;
  }

  async googleToken() {
    if (this.gtok && this.gtok.until > this.now()) return this.gtok.t;
    let sa;
    try { sa = JSON.parse(this.env.PLAY_SERVICE_ACCOUNT); } catch (e) { throw new Say("The Google Play key isn't readable. Paste the whole JSON file into PLAY_SERVICE_ACCOUNT.", 503); }
    const b64 = (s) => btoa(typeof s === "string" ? s : String.fromCharCode(...new Uint8Array(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const iat = Math.floor(this.now() / 1000);
    const head = b64(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." + b64(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/androidpublisher", aud: "https://oauth2.googleapis.com/token", iat, exp: iat + 3600 }));
    const der = Uint8Array.from(atob(String(sa.private_key).replace(/-----[^-]+-----|\s/g, "")), (ch) => ch.charCodeAt(0));
    const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
    const jwt = head + "." + b64(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(head)));
    const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=" + encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer") + "&assertion=" + jwt });
    const o = await r.json();
    if (!r.ok || !o.access_token) throw new Say("Google wouldn't let the library in. Check the service account in the Play Console.", 502, "google_no");
    this.gtok = { t: o.access_token, until: this.now() + 50 * 60000 };
    return this.gtok.t;
  }

  // The game asks for an order, buys the product for that price, then brings back Google's token to be checked.
  playOrder(c) {
    this.need(c);
    if (!this.playOpen()) throw new Say("Buying in the game isn't open yet.", 503, "closed");
    const b = this.sellable(c, line(c.body.book, 40));
    const old = this.one("SELECT id FROM orders WHERE buyer=? AND book=? AND shop='play' AND status IN ('new','pending') AND cents=?", c.me.id, b.id, b.cents);
    const id = old ? old.id : "g_" + rnd(10);
    if (!old) this.run("INSERT INTO orders (id, buyer, book, author, shop, cents, status, created) VALUES (?, ?, ?, ?, 'play', ?, 'new', ?)", id, c.me.id, b.id, b.author, b.cents, this.now());
    return json({ order: id, product: productId(b.cents), cents: b.cents });
  }

  async playDone(c) {
    const me = this.need(c);
    if (!this.playOpen()) throw new Say("Buying in the game isn't open yet.", 503, "closed");
    const token = String(c.body.token || "");
    if (!/^[\w.\-]{20,2000}$/.test(token)) throw new Say("That isn't a Google Play purchase.");
    const seen = this.one("SELECT * FROM orders WHERE token=?", token);
    if (seen && seen.status !== "pending") {
      if (!seen.consumed) await this.consume(seen);
      return json({ status: seen.status, book: seen.book, me: this.meData(me) });
    }
    const g = await this.google("GET", "/purchases/productsv2/tokens/" + encodeURIComponent(token));
    const item = (g.productLineItem || [])[0] || {};
    const prof = g.obfuscatedExternalProfileId || "";
    const o = this.one("SELECT * FROM orders WHERE id=? AND shop='play'", prof || line(c.body.order, 40));
    if (!o) throw new Say("That purchase doesn't belong to an order here. Write to us and we'll put it right.", 409, "lost");
    if (!prof && o.buyer !== me.id) throw new Say("That purchase belongs to another library card.", 403);
    if (item.productId !== productId(o.cents)) throw new Say("That purchase was for a different price.", 409);
    const st = (g.purchaseStateContext || {}).purchaseState;
    if (st === "PENDING") {
      this.run("UPDATE orders SET status='pending', token=? WHERE id=?", token, o.id);
      return json({ status: "pending", book: o.book, me: this.meData(me) });
    }
    if (st !== "PURCHASED") throw new Say("Google Play says that purchase was cancelled.", 409, "cancelled");
    const r = this.settle(o.id, { token, play_order: g.orderId || null, test: g.testPurchaseContext ? 1 : 0 });
    if (r === "dup") return json({ status: "dup", book: o.book, me: this.meData(me) });   // not consumed: Google gives the money back by itself after three days
    await this.consume(this.one("SELECT * FROM orders WHERE id=?", o.id));
    return json({ status: "paid", book: o.book, me: this.meData(me) });
  }

  // Tells Google that it's been delivered. Until then Google would refund it, and the same price couldn't be bought again.
  async consume(o) {
    if (!o || !o.token || o.consumed || o.status !== "paid") return;
    try {
      await this.google("POST", "/purchases/products/" + productId(o.cents) + "/tokens/" + encodeURIComponent(o.token) + ":consume");
      this.run("UPDATE orders SET consumed=1 WHERE id=?", o.id);
    } catch (e) {
      const g = e.code === "google_no" ? await this.google("GET", "/purchases/productsv2/tokens/" + encodeURIComponent(o.token)).catch(() => null) : null;
      if (g && (((g.productLineItem || [])[0] || {}).productOfferDetails || {}).consumptionState === "CONSUMPTION_STATE_CONSUMED") this.run("UPDATE orders SET consumed=1 WHERE id=?", o.id);
    }
  }

  // Makes the product for one price in the Play Console, in every country Google sells in, and switches it on.
  async makePrice(cents) {
    const id = productId(cents);
    const conv = await this.google("POST", "/pricing:convertRegionPrices", { price: { currencyCode: "USD", units: String(Math.floor(cents / 100)), nanos: (cents % 100) * 10000000 } });
    const regions = Object.values(conv.convertedRegionPrices || {}).map((r) => ({ regionCode: r.regionCode, price: r.price, availability: "AVAILABLE" }));
    const other = conv.convertedOtherRegionsPrice || {};
    const opt = { purchaseOptionId: "buy", buyOption: { legacyCompatible: true, multiQuantityEnabled: false }, regionalPricingAndAvailabilityConfigs: regions };
    if (other.usdPrice && other.eurPrice) opt.newRegionsConfig = { usdPrice: other.usdPrice, eurPrice: other.eurPrice, availability: "AVAILABLE" };
    const ver = (conv.regionVersion || {}).version || "";
    await this.google("PATCH", "/onetimeproducts/" + id + "?allowMissing=true&updateMask=listings,purchaseOptions&regionsVersion.version=" + encodeURIComponent(ver),
      { packageName: this.pkg(), productId: id, listings: [{ languageCode: "en-US", title: "An autobook at " + money(cents), description: "One player-made book from the autobook library, to keep." }], purchaseOptions: [opt] });
    await this.google("POST", "/oneTimeProducts/" + id + "/purchaseOptions:batchUpdateStates", { requests: [{ activatePurchaseOptionRequest: { packageName: this.pkg(), productId: id, purchaseOptionId: "buy" } }] });
  }

  // ----- the library's own desk -----
  async isAdmin(req) {
    const t = this.tokenOf(req, "lladmin");
    if (!t) return false;
    const s = this.one("SELECT created FROM sessions WHERE tok=? AND kind='admin'", await sha(t));
    return !!s && this.now() - s.created < 12 * 3600000;
  }

  async adminIn(c) {
    this.limit("admin:" + c.ip, 8, 900);
    const k = String(this.env.ADMIN_KEY || "");
    if (k.length < 12) throw new Say("Set ADMIN_KEY in Cloudflare first (at least twelve characters).", 503);
    if (!same(await sha("k" + String(c.body.key || "").trim()), await sha("k" + k.trim()))) throw new Say("That isn't the key.", 403);
    const tok = rnd(32);
    this.run("INSERT INTO sessions (tok, acct, kind, created, seen) VALUES (?, '', 'admin', ?, ?)", await sha(tok), this.now(), this.now());
    return json({ ok: true }, 200, { "set-cookie": this.cookie("lladmin", tok, 0.5) });
  }

  async admin(c, what) {
    if (!(await this.isAdmin(c.req))) throw new Say("Sign in to the desk first.", 401, "admin");
    const d = c.body;
    if (what === "desk") return json(await this.desk());
    if (what === "book") {
      const b = this.one("SELECT * FROM books WHERE id=?", line(d.id, 40));
      if (!b) throw new Say("That book isn't here.", 404);
      const note = text(d.note, 400);
      if (d.act === "approve") {
        if (b.status !== "window") throw new Say("That book isn't waiting.");
        this.run("UPDATE books SET ok=1, note='' WHERE id=?", b.id);
        this.openWindows();
      } else if (d.act === "decline" || d.act === "remove") {
        if (!note) throw new Say("Say why. The author sees it.");
        this.run("UPDATE books SET status=?, ok=0, note=?, rev=? WHERE id=?", d.act === "decline" ? "declined" : "removed", note, this.nextRev(), b.id);
      } else if (d.act === "restore") {
        if (b.status !== "removed" || !b.title) throw new Say("That book can't be put back.");
        this.run("UPDATE books SET status='listed', note='', listed=CASE WHEN listed=0 THEN ? ELSE listed END, rev=? WHERE id=?", this.now(), this.nextRev(), b.id);
      } else throw new Say("Do what with it?");
      return json(await this.desk());
    }
    if (what === "report") { this.run("UPDATE reports SET done=1 WHERE id=?", Number(d.id) || 0); return json(await this.desk()); }
    if (what === "account") {
      this.tx(() => {
        const a = this.one("SELECT id FROM accounts WHERE handle=?", line(d.handle, 40));
        if (!a) throw new Say("No such author.", 404);
        this.run("UPDATE accounts SET blocked=? WHERE id=?", d.blocked ? 1 : 0, a.id);
        if (d.blocked) {
          const r = this.nextRev();
          this.run("UPDATE books SET status='removed', note='This account was closed by the library', rev=? WHERE author=? AND status IN ('window','listed')", r, a.id);
        }
      });
      return json(await this.desk());
    }
    if (what === "refund") {
      const o = this.one("SELECT * FROM orders WHERE id=?", line(d.order, 40));
      if (!o || o.status !== "paid") throw new Say("There's no paid order with that number.", 404);
      if (o.shop === "play") throw new Say("Refund a Google Play order in the Play Console, under Order management. The library hears about it overnight.");
      if (o.pi) await this.stripe("POST", "/v1/refunds", { payment_intent: o.pi, metadata: { order: o.id } }, "ref_" + o.id);
      this.undo(o.id, "refunded");
      return json(await this.desk());
    }
    if (what === "prices") {
      if (!this.playOpen()) throw new Say("Set PLAY_SERVICE_ACCOUNT and PLAY_PACKAGE first.", 503);
      // a few at a time, so that one request never runs too long; the page keeps asking until it's done
      const have = new Set(JSON.parse(this.meta("prices", "[]")));
      if (d.again === true) have.clear();
      let n = 0;
      for (let p = MONEY.MIN; p <= MONEY.MAX && n < 4; p += MONEY.STEP) {
        if (have.has(p)) continue;
        await this.makePrice(p);
        have.add(p);
        n++;
        this.setMeta("prices", JSON.stringify([...have]));
      }
      return json({ done: have.size, of: (MONEY.MAX - MONEY.MIN) / MONEY.STEP + 1 });
    }
    if (what === "sweep") return json({ log: await this.sweep(), desk: await this.desk() });
    if (what === "cleartest") {
      // rehearsal sales from Stripe's test mode; real ones can't be touched from here
      const n = this.one("SELECT COUNT(*) AS n FROM orders WHERE test=1").n;
      this.tx(() => {
        this.run("DELETE FROM owned WHERE ord IN (SELECT id FROM orders WHERE test=1 AND shop='web')");
        this.run("DELETE FROM ledger WHERE test=1");
        this.run("DELETE FROM payouts WHERE test=1");
        this.run("DELETE FROM orders WHERE test=1 AND shop='web'");
      });
      return json({ cleared: n, desk: await this.desk() });
    }
    if (what === "sales") {
      const rows = this.q("SELECT o.id, o.shop, o.paid, o.status, b.title, o.cents, o.credit, o.fee, o.play_order, (SELECT COALESCE(SUM(cents),0) FROM ledger WHERE ord=o.id AND who='a:'||o.author) AS author, (SELECT COALESCE(SUM(cents),0) FROM ledger WHERE ord=o.id AND who='house') AS house FROM orders o JOIN books b ON b.id=o.book WHERE o.paid IS NOT NULL AND o.test=? ORDER BY o.paid", this.test());
      const cell = (v) => { let s = String(v === null ? "" : v); if (/^[=+\-@]/.test(s) && !/^-?\d/.test(s)) s = "'" + s; return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
      const csv = ["order,shop,paid,status,book,price,credit used,card fee,author,house,google order"].concat(rows.map((r) => [r.id, r.shop, new Date(r.paid).toISOString(), r.status, r.title, r.cents / 100, r.credit / 100, r.fee === null ? "" : r.fee / 100, r.author / 100, r.house / 100, r.play_order || ""].map(cell).join(",")));
      return new Response(csv.join("\n") + "\n", { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment; filename=\"autobook-sales.csv\"", "cache-control": "no-store" } });
    }
    throw new Say("Nothing to do.");
  }

  async desk() {
    const t = this.test();
    const owed = this.one("SELECT COALESCE(SUM(cents),0) AS s FROM ledger WHERE who LIKE 'a:%' AND test=?", t).s;
    const credit = this.one("SELECT COALESCE(SUM(cents),0) AS s FROM ledger WHERE who LIKE 'c:%' AND test=?", t).s;
    let bal = null;
    if (this.key()) {
      try {
        const b = await this.stripe("GET", "/v1/balance");
        bal = [...(b.available || []), ...(b.pending || [])].filter((x) => x.currency === "usd").reduce((n, x) => n + x.amount, 0);
      } catch (e) { bal = null; }
    }
    const d0 = new Date(this.now());
    const due = this.one("SELECT COALESCE(SUM(full), 0) AS s FROM payouts WHERE test=? AND status!='failed' AND at>=?", t, Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), 1)).s;
    const keep = owed + credit + due;   // what has to stay in Stripe: every author's share, every buyer's credit, and Stripe's own bill for this month's payouts
    return {
      setup: { stripe: this.key() !== "", webhook: String(this.env.STRIPE_WEBHOOK_SECRET || "") !== "", test: t === 1, play: this.playOpen(), pkg: this.pkg(), mail: this.mailOpen(), prices: JSON.parse(this.meta("prices", "[]")).length, support: String(this.env.SUPPORT_EMAIL || "") },
      waiting: this.q("SELECT b.id, b.title, b.pen, a.handle, b.char, b.calling, b.genre, b.words, b.cents, b.sealed_cents, b.sent, b.opens, b.ok, b.ed, (b.hash=b.seal) AS as_sealed FROM books b LEFT JOIN accounts a ON a.id=b.author WHERE b.status='window' ORDER BY b.ok, b.opens"),
      shelves: this.q("SELECT b.id, b.title, b.pen, a.handle, b.cents, b.status, b.note, (SELECT COUNT(*) FROM orders o WHERE o.book=b.id AND o.status='paid' AND o.test=?) AS sold FROM books b LEFT JOIN accounts a ON a.id=b.author WHERE b.status IN ('listed','removed') AND b.title!='' ORDER BY b.listed DESC LIMIT 200", t),
      reports: this.q("SELECT r.id, r.book, r.why, r.at, b.title, b.pen, a.handle FROM reports r JOIN books b ON b.id=r.book LEFT JOIN accounts a ON a.id=b.author WHERE r.done=0 ORDER BY r.at LIMIT 100"),
      money: { house: this.sum("who='house'"), google: this.sum("who='google'"), owed, credit, pool: this.sum("who='pool'"), due, paid: this.one("SELECT COALESCE(SUM(cents-cut), 0) AS s FROM payouts WHERE test=? AND status!='failed'", t).s, balance: bal, keep, add: bal === null ? null : Math.max(0, keep - bal), take: bal === null ? null : Math.max(0, bal - keep) },
      orders: this.q("SELECT o.id, o.shop, o.status, o.cents, o.credit, o.paid, o.note, b.title FROM orders o JOIN books b ON b.id=o.book WHERE o.paid IS NOT NULL OR o.note!='' ORDER BY COALESCE(o.paid, o.created) DESC LIMIT 60"),
      payouts: this.q("SELECT p.id, p.cents-p.cut AS cents, p.status, p.at, p.why, a.pen FROM payouts p LEFT JOIN accounts a ON a.id=p.author WHERE p.test=? ORDER BY p.at DESC LIMIT 40", t),
      swept: this.meta("swept", ""),
    };
  }

  // ----- every night -----
  async sweep() {
    const log = [];
    const t = this.now();
    const step = async (name, f) => { try { const r = await f(); if (r) log.push(name + ": " + r); } catch (e) { log.push(name + ": " + (e.message || e)); } };
    this.openWindows();
    this.run("DELETE FROM limits WHERE until<?", t);
    this.run("DELETE FROM mails WHERE until<?", t);
    this.run("DELETE FROM events WHERE at<?", t - 40 * DAY);
    this.run("DELETE FROM sessions WHERE (kind='admin' AND created<?) OR (kind='site' AND seen<?)", t - DAY, t - 400 * DAY);
    if (this.webOpen()) {
      for (const o of this.q("SELECT id, session FROM orders WHERE shop='web' AND status IN ('new','pending') AND created<? LIMIT 100", t - 2 * 3600000)) await step("checkout " + o.id, () => this.settleOrLetGo(o));
      for (const o of this.q("SELECT id FROM orders WHERE shop='web' AND status='paid' AND fee IS NULL AND pi IS NOT NULL LIMIT 100")) await step("fee " + o.id, () => this.learnFee(o.id));
      for (const o of this.q("SELECT id FROM orders WHERE shop='web' AND status='dup' LIMIT 50")) await step("bought twice " + o.id, () => this.giveBack(o.id));
      for (const p of this.q("SELECT id FROM payouts WHERE status='sending' AND test=? AND at<?", this.test(), t - 600000)) await step("payout " + p.id, async () => { const r = await this.send(p.id); return r.why || "sent " + money(r.cents); });
      // The first of the month (or the first sweep after it, if that one was missed): whoever has enough goes on the list.
      // Anybody who gets there later in the month waits for the next first.
      const day1 = new Date(t), month = day1.toISOString().slice(0, 7), last = this.meta("auto_month");
      // It's there so that nobody forgets a larger sum: somebody who's asked for theirs lately hasn't, so they're left alone.
      // An author who switched monthly payouts on asked for exactly that, and gets it either way.
      const asked = (a) => !!this.one("SELECT 1 AS x FROM payouts WHERE author=? AND test=? AND auto=0 AND status!='failed' AND at>=?", a.id, this.test(), t - MONEY.AUTO_SKIP_DAYS * DAY);
      const enough = (a) => { const b = this.balance("a:" + a.id); return Math.min(b.free, b.free + b.held) >= (a.auto_pay ? MONEY.PAYOUT_MIN : MONEY.AUTO_MIN) && (a.auto_pay || !asked(a)); };
      if (last !== month) {
        if (last || day1.getUTCDate() === 1) this.tx(() => {
          for (const a of this.q("SELECT * FROM accounts WHERE stripe IS NOT NULL AND blocked=0")) this.run("UPDATE accounts SET last_auto=? WHERE id=?", enough(a) ? "due" : "", a.id);
        });
        this.setMeta("auto_month", month);
      }
      for (const a of this.q("SELECT * FROM accounts WHERE last_auto='due' AND blocked=0 LIMIT 400")) {
        await step("monthly payout to " + (a.pen || a.id), async () => {
          const r = !enough(a) ? { why: "", code: "small" } : ((await this.stripeCheck(a, true)) ? await this.pay(a, 1) : { why: "not set up yet", code: "setup" });
          // only when our own account was short is it tried again tomorrow; anything else has gone, or waits for next month
          if (r.code !== "low") this.run("UPDATE accounts SET last_auto='' WHERE id=?", a.id);
          return r.why || (r.cents ? "sent " + money(r.cents) : "");
        });
      }
    }
    if (this.playOpen()) {
      for (const o of this.q("SELECT * FROM orders WHERE shop='play' AND status='paid' AND consumed=0 AND token IS NOT NULL LIMIT 50")) await step("delivered " + o.id, () => this.consume(o));
      await step("Google Play refunds", async () => {
        let n = 0, tok = "";
        for (let i = 0; i < 10; i++) {
          const r = await this.google("GET", "/purchases/voidedpurchases?startTime=" + (t - 29 * DAY) + (tok ? "&pageSelection.token=" + encodeURIComponent(tok) : ""));
          for (const v of r.voidedPurchases || []) { const o = this.one("SELECT id FROM orders WHERE token=?", v.purchaseToken); if (o && this.undo(o.id, "refunded")) n++; }
          tok = (r.tokenPagination || {}).nextPageToken || "";
          if (!tok) break;
        }
        return n ? n + " taken back" : "";
      });
      this.run("DELETE FROM orders WHERE shop='play' AND status='new' AND token IS NULL AND created<?", t - 60 * DAY);
    }
    this.setMeta("swept", new Date(t).toISOString());
    return log;
  }

  // for a book's link when it's shared: its name and its first lines
  peek(id) {
    this.openWindows();
    return this.one("SELECT title, pen, blurb FROM books WHERE id=? AND status='listed'", id);
  }
}

// ----- the front door: the website, and everything else to the one library -----
const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const lib = env.LIBRARY.get(env.LIBRARY.idFromName("library"));
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return lib.fetch(request);
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Not that way.", { status: 405 });
    if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /api/\nDisallow: /desk\nDisallow: /me\n", { headers: { "content-type": "text/plain" } });
    if (/\.[a-z0-9]{2,5}$/i.test(url.pathname)) return new Response("There's nothing here.", { status: 404 });
    let title = "The Autobook Library", about = "Books written by playing Ledger & Lattice. Every one is somebody's own road through the valley.";
    const m = url.pathname.match(/^\/book\/([a-z0-9_]{4,40})$/);
    if (m) {
      try { const b = await lib.peek(m[1]); if (b) { title = b.title + ", by " + b.pen; about = b.blurb || about; } } catch (e) { /* the page still works without it */ }
    }
    const nonce = rnd(16);
    const head = "<title>" + esc(title) + "</title><meta name=\"description\" content=\"" + esc(about) + "\"><meta property=\"og:title\" content=\"" + esc(title) + "\"><meta property=\"og:description\" content=\"" + esc(about) + "\">";
    // functions, not strings: a "$&" in somebody's title would otherwise be read as an instruction
    const page = SITE.replace("<!--HEAD-->", () => head).replaceAll("__NONCE__", () => nonce);
    return new Response(request.method === "HEAD" ? null : page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "same-origin", "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" } });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(env.LIBRARY.get(env.LIBRARY.idFromName("library")).sweep());
  },
};
