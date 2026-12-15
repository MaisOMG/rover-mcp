#!/usr/bin/env node
// Real-world sweep: drive the Rover browser across many public sites, READ-ONLY (the only click is the cookie-consent
// button), and measure whether every core tool behaves: navigate, page state + challenge detection, cookie banner,
// scan (size, interactive count, time), form audit, read (main vs all), extract headings, find a common control.
//   node test/sweep.mjs                 all sites
//   node test/sweep.mjs --only=fiverr,amazon   substring filter on the host
//   node test/sweep.mjs --limit=20
// Writes a JSON report to test/sweep-report.json and prints a summary table.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist", "index.js");
const ONLY = (process.argv.find(a => a.startsWith("--only=")) || "").slice(7).split(",").filter(Boolean);
const LIMIT = Number((process.argv.find(a => a.startsWith("--limit=")) || "").slice(8)) || 0;

export const SITES = [
  // freelance / marketplaces
  "https://www.fiverr.com/", "https://www.upwork.com/", "https://www.malt.fr/", "https://www.freelancer.com/", "https://www.peopleperhour.com/",
  "https://www.toptal.com/", "https://99designs.fr/", "https://www.codeur.com/", "https://comeup.com/fr", "https://www.guru.com/",
  // e-commerce
  "https://www.amazon.fr/", "https://www.ebay.fr/", "https://www.etsy.com/fr/", "https://www.aliexpress.com/", "https://www.leboncoin.fr/",
  "https://www.vinted.fr/", "https://www.fnac.com/", "https://www.cdiscount.com/", "https://www.zalando.fr/", "https://www.decathlon.fr/",
  "https://www.ikea.com/fr/fr/", "https://www.apple.com/fr/", "https://www.nike.com/fr/", "https://www.shein.com/", "https://www.temu.com/fr",
  // social
  "https://www.linkedin.com/", "https://www.instagram.com/", "https://x.com/", "https://www.facebook.com/", "https://www.tiktok.com/",
  "https://www.reddit.com/", "https://www.youtube.com/", "https://www.pinterest.fr/", "https://www.threads.net/", "https://www.twitch.tv/",
  // dev / saas
  "https://github.com/", "https://gitlab.com/", "https://stackoverflow.com/", "https://www.npmjs.com/", "https://vercel.com/",
  "https://www.notion.so/", "https://www.figma.com/", "https://slack.com/", "https://trello.com/", "https://www.atlassian.com/",
  "https://huggingface.co/", "https://openai.com/", "https://www.anthropic.com/", "https://docs.python.org/3/", "https://developer.mozilla.org/fr/",
  "https://react.dev/", "https://wordpress.com/", "https://www.shopify.com/fr", "https://stripe.com/fr", "https://www.cloudflare.com/",
  // news / media
  "https://www.lemonde.fr/", "https://www.lefigaro.fr/", "https://www.bbc.com/", "https://www.nytimes.com/", "https://www.theguardian.com/",
  "https://www.20minutes.fr/", "https://www.liberation.fr/", "https://www.francetvinfo.fr/", "https://medium.com/", "https://substack.com/",
  // gov / public FR
  "https://www.service-public.fr/", "https://www.impots.gouv.fr/", "https://www.ameli.fr/", "https://www.laposte.fr/", "https://www.sncf-connect.com/",
  "https://www.ratp.fr/", "https://www.francetravail.fr/", "https://www.caf.fr/", "https://www.education.gouv.fr/", "https://www.legifrance.gouv.fr/",
  // travel
  "https://www.booking.com/", "https://www.airbnb.fr/", "https://www.expedia.fr/", "https://www.ryanair.com/fr/fr", "https://www.skyscanner.fr/",
  "https://www.tripadvisor.fr/", "https://www.uber.com/fr/fr/", "https://www.blablacar.fr/", "https://www.hotels.com/", "https://www.kayak.fr/",
  // finance
  "https://www.paypal.com/fr/home", "https://www.revolut.com/fr-FR/", "https://www.boursorama.com/", "https://www.coinbase.com/", "https://www.binance.com/fr",
  "https://wise.com/fr", "https://qonto.com/fr", "https://n26.com/fr-fr", "https://www.lydia-app.com/", "https://www.creditagricole.fr/",
  // search / tools / apps
  "https://www.google.com/", "https://www.bing.com/", "https://duckduckgo.com/", "https://fr.wikipedia.org/", "https://chatgpt.com/",
  "https://claude.ai/", "https://www.canva.com/", "https://www.deepl.com/fr/translator", "https://www.calendly.com/", "https://www.typeform.com/",
  "https://tally.so/", "https://www.jotform.com/", "https://wetransfer.com/", "https://zoom.us/", "https://www.dropbox.com/",
  "https://discord.com/", "https://web.whatsapp.com/", "https://mail.proton.me/", "https://www.doctolib.fr/", "https://www.leroymerlin.fr/",
  // crypto
  "https://www.coingecko.com/", "https://etherscan.io/", "https://coinmarketcap.com/", "https://www.dextools.io/", "https://dexscreener.com/",
];

// Lesser-known / local sites: small hosting companies, forums, regional press, indie SaaS, static sites
export const EXTRA_SITES = [
  "https://www.gandi.net/fr", "https://www.infomaniak.com/fr", "https://www.o2switch.fr/", "https://www.alsacreations.com/", "https://grafikart.fr/",
  "https://zestedesavoir.com/", "https://www.developpez.com/", "https://linuxfr.org/", "https://www.smashingmagazine.com/", "https://www.marmiton.org/",
  "https://www.jeuxvideo.com/", "https://www.commentcamarche.net/", "https://www.pagesjaunes.fr/", "https://www.ouest-france.fr/", "https://www.cuisineaz.com/",
  "https://fr.indeed.com/", "https://www.welcometothejungle.com/fr", "https://www.hellowork.com/", "https://www.lacentrale.fr/", "https://www.seloger.com/",
];

const SET = (process.argv.find(a => a.startsWith("--set=")) || "").slice(6);
let sites = SET === "extra" ? EXTRA_SITES : SET === "all" ? [...SITES, ...EXTRA_SITES] : SITES;
if (ONLY.length) sites = sites.filter(u => ONLY.some(o => u.includes(o)));
if (LIMIT) sites = sites.slice(0, LIMIT);

const transport = new StdioClientTransport({ command: process.execPath, args: [DIST], stderr: "pipe", env: { ...process.env, ROVER_HUMAN: process.env.ROVER_HUMAN ?? "0" } });
const client = new Client({ name: "rover-sweep", version: "1.0.0" });
await client.connect(transport);
const t0 = Date.now();
async function call(tool, args = {}, timeout = 45_000) {
  const res = await client.callTool({ name: tool, arguments: args }, undefined, { timeout });
  const text = (res.content ?? []).filter(c => c.type === "text").map(c => c.text).join("\n");
  if (res.isError || /^Error:/.test(text)) throw new Error(text.split("\n")[0].slice(0, 200));
  return text;
}
const timed = async (fn) => { const s = Date.now(); try { const v = await fn(); return { ok: true, v, ms: Date.now() - s }; } catch (e) { return { ok: false, err: String(e?.message ?? e).slice(0, 200), ms: Date.now() - s }; } };

// our own tab; remember what was open before so we never close the owner's tabs
const before = await call("rover_tabs", { action: "list" });
const beforeUrls = new Set((before.match(/\] (\S+)/g) || []).map(m => m.slice(2)));
const opened = await call("rover_tabs", { action: "new", url: "about:blank" });
let myTab = Number(opened.match(/tab \[(\d+)\]/)?.[1] ?? -1);
const closeStrayTabs = async () => {
  const list = await call("rover_tabs", { action: "list" }).catch(() => "");
  const rows = list.split("\n").filter(l => /\[\d+\]/.test(l)).map(l => ({ idx: Number(l.match(/\[(\d+)\]/)[1]), url: (l.match(/\] (\S+)/) || [])[1] || "", active: l.startsWith("*") }));
  // our tab = the active one after our own navigate, unless a popup stole focus: prefer the row whose url is not in beforeUrls and not a popup
  const strays = rows.filter(r => !beforeUrls.has(r.url) && r.idx !== myTab && r.idx > myTab);
  for (const s of strays.reverse()) await call("rover_tabs", { action: "close", tabIndex: s.idx }).catch(() => {});
  const listAfter = await call("rover_tabs", { action: "list" }).catch(() => "");
  const mine = listAfter.split("\n").find(l => /\[\d+\]/.test(l) && !beforeUrls.has((l.match(/\] (\S+)/) || [])[1] || ""));
  if (mine) { myTab = Number(mine.match(/\[(\d+)\]/)[1]); if (!mine.startsWith("*")) await call("rover_tabs", { action: "switch", tabIndex: myTab }).catch(() => {}); }
};

const results = [];
for (let i = 0; i < sites.length; i++) {
  const url = sites[i];
  const host = new URL(url).hostname.replace(/^www\./, "");
  const r = { host, url, errors: [] };
  const nav = await timed(() => call("rover_navigate", { url }, 40_000));
  r.nav_ms = nav.ms;
  if (!nav.ok) { r.nav = "error"; r.errors.push("navigate: " + nav.err); results.push(r); console.log(`${String(i + 1).padStart(3)} ${host.padEnd(28)} NAV ERROR ${nav.err.slice(0, 80)}`); if (/did not respond|Target closed|Protocol error/.test(nav.err)) await call("rover_reconnect").catch(() => {}); await closeStrayTabs(); continue; }
  r.nav = /load timed out/.test(nav.v) ? "slow" : "ok";
  r.new_tab = /NEW TAB/.test(nav.v);
  const page = await timed(() => call("rover_page"));
  r.challenge = page.ok ? ((page.v.match(/CHALLENGE: (\w+)/) || [])[1] || "") : "?";
  r.modal = page.ok ? /MODAL OPEN/.test(page.v) : false;
  if (!page.ok) r.errors.push("page: " + page.err);
  const cookie = await timed(() => call("rover_cookie_accept", {}, 25_000));
  r.cookie = cookie.ok ? (/accepted/i.test(cookie.v) ? "accepted" : "none") : "error";
  if (!cookie.ok) r.errors.push("cookie: " + cookie.err);
  const scan = await timed(() => call("rover_scan", { filter: "clickable", maxChars: 12000 }));
  r.scan_ms = scan.ms;
  if (scan.ok) { r.interactive = Number((scan.v.match(/\| (\d+) interactive/) || [])[1] || 0); r.scan_chars = scan.v.length; r.scan_truncated = /truncated/.test(scan.v); r.engine_fallback = /engine=/.test(scan.v); }
  else r.errors.push("scan: " + scan.err);
  const audit = await timed(() => call("rover_form_audit"));
  r.audit_ms = audit.ms;
  if (audit.ok) r.fields = Number((audit.v.match(/Form audit — (\d+) field/) || [])[1] || 0); else r.errors.push("audit: " + audit.err);
  const readMain = await timed(() => call("rover_read", { maxLength: 20000 }));
  const readAll = await timed(() => call("rover_read", { maxLength: 20000, scope: "all" }));
  if (readMain.ok && readAll.ok) { r.read_main = readMain.v.length; r.read_all = readAll.v.length; r.read_trimmed = /main content/.test(readMain.v); }
  else r.errors.push("read: " + (readMain.err || readAll.err));
  const heads = await timed(() => call("rover_extract", { query: "headings" }));
  if (heads.ok) r.headings = (heads.v.match(/^#+ /gm) || []).length; else r.errors.push("extract: " + heads.err);
  const find = await timed(() => call("rover_find", { query: "Search", limit: 3 }));
  r.find_ms = find.ms;
  if (find.ok) r.find = /candidate\(s\)/.test(find.v) ? "hit" : "miss"; else r.errors.push("find: " + find.err);
  r.total_ms = nav.ms + page.ms + cookie.ms + scan.ms + audit.ms + readMain.ms + readAll.ms + heads.ms + find.ms;
  results.push(r);
  console.log(`${String(i + 1).padStart(3)} ${host.padEnd(28)} nav ${String(r.nav).padEnd(5)} ${String(r.nav_ms).padStart(6)}ms  ch=${(r.challenge || "-").padEnd(10)} cookie=${r.cookie.padEnd(8)} scan ${String(r.interactive ?? "?").padStart(3)} ctl ${String(r.scan_ms).padStart(5)}ms  fields ${String(r.fields ?? "?").padStart(3)}  read ${String(r.read_main ?? "?").padStart(5)}/${String(r.read_all ?? "?").padEnd(5)} find=${r.find || "?"}${r.errors.length ? "  ERR " + r.errors.join(" | ").slice(0, 120) : ""}`);
  await closeStrayTabs();
}

// cleanup: close our tab and any tab we did not have at the start
try {
  const list = await call("rover_tabs", { action: "list" });
  const rows = list.split("\n").filter(l => /\[\d+\]/.test(l)).map(l => ({ idx: Number(l.match(/\[(\d+)\]/)[1]), url: (l.match(/\] (\S+)/) || [])[1] || "" }));
  for (const r of rows.filter(r => !beforeUrls.has(r.url)).reverse()) await call("rover_tabs", { action: "close", tabIndex: r.idx }).catch(() => {});
} catch {}
await client.close().catch(() => {});

const n = results.length;
const okNav = results.filter(r => r.nav === "ok" || r.nav === "slow").length;
const withErr = results.filter(r => r.errors.length).length;
const challenges = results.filter(r => r.challenge).map(r => `${r.host}(${r.challenge})`);
const cookies = results.filter(r => r.cookie === "accepted").length;
const avg = (k) => Math.round(results.filter(r => typeof r[k] === "number").reduce((s, r) => s + r[k], 0) / Math.max(1, results.filter(r => typeof r[k] === "number").length));
const summary = {
  sites: n, navigated: okNav, slow_loads: results.filter(r => r.nav === "slow").length, with_tool_errors: withErr, challenges,
  cookie_banners_accepted: cookies, scan_truncated: results.filter(r => r.scan_truncated).length, engine_fallback: results.filter(r => r.engine_fallback).length,
  avg_nav_ms: avg("nav_ms"), avg_scan_ms: avg("scan_ms"), avg_audit_ms: avg("audit_ms"), avg_find_ms: avg("find_ms"), avg_total_ms: avg("total_ms"),
  avg_interactive: avg("interactive"), avg_fields: avg("fields"), read_trimmed_sites: results.filter(r => r.read_trimmed).length,
  avg_read_main: avg("read_main"), avg_read_all: avg("read_all"), find_hits: results.filter(r => r.find === "hit").length,
  errors: results.flatMap(r => r.errors.map(e => `${r.host}: ${e}`)),
  elapsed_s: Math.round((Date.now() - t0) / 1000),
};
writeFileSync(join(ROOT, "test", "sweep-report.json"), JSON.stringify({ summary, results }, null, 1));
console.log("\nSUMMARY", JSON.stringify(summary, null, 1));
