/**
 * Stock Doctor -> QAV, without the download.
 *
 * Doug, 2026-11-14: "Can more be automated.. eg. logging in to stock doctor,
 * running the QAV_checklist stock filter and taking the downloaded CSV and
 * importing it into the site?"
 *
 * WHAT WAS LEARNED ABOUT STOCK DOCTOR (probed in his signed-in session):
 *
 *   - "Save to CSV" on /StockFilter is an ordinary form post. The page fills
 *     eight hidden fields on `#saveCsvForm` and submits it to
 *     /StockFilter/CsvExport; the server answers with the CSV as an attachment,
 *     which is what raises Chrome's save dialog.
 *   - The same post made with fetch() returns the CSV as bytes instead — no
 *     dialog, no file in Downloads. Compared against the export Doug saved by
 *     hand the same morning: header identical, all 446 rows identical and in
 *     the same order. The ONLY difference is the timestamp on the first line
 *     ("STOCKFILTER - 14 Nov 2026 11:40:41:AM"), which is why two exports are
 *     never byte-identical.
 *   - The filter's criteria must go through the page's own
 *     `validateCriteriaList(model)` first. It rewrites the operands in place
 *     ("Greater Than" -> "GreaterThan"); post the raw view-model and the server
 *     fails with "Error converting value 'Greater Than' to type
 *     SDO.Data.Operand".
 *   - A saved filter is an <li> whose id is the filter's id. Clicking it puts
 *     that id in the page's Knockout view-model (`MainFilterGroup.FilterId`)
 *     about 1.5s BEFORE its criteria arrive; the page is ready when the id
 *     matches and `jQuery.active` is back to 0. Exporting inside that gap
 *     returns a header with no rows — the first end-to-end run did exactly
 *     that.
 *   - Stock Doctor sends no Content-Security-Policy and no
 *     Cross-Origin-Opener-Policy, so a window it opens can be messaged.
 *
 * HOW THE HANDOVER WORKS. A bookmarklet, clicked on Stock Doctor's Stock Filter
 * page, loads the saved filter, fetches the export, opens this site and
 * postMessages the CSV text to it. The page (app/page.tsx) listens, accepts a
 * message ONLY from the Stock Doctor origin, loads the CSV exactly as if it had
 * been dropped, and acknowledges with the row count.
 *
 * Why postMessage and not a server endpoint: the CSV is Stock Doctor's
 * subscriber data and this site has no login, so anything stored server-side
 * would be readable by anyone with the URL. This way it travels from one of his
 * tabs to another and is kept only in his browser (lib/csv-storage.ts).
 *
 * Why a self-contained bookmarklet and not a script loaded from this site: the
 * code runs inside his signed-in Stock Doctor session, so it should be exactly
 * what he dragged to his bookmarks bar, not whatever this site serves later.
 * The cost is that a change here means dragging the bookmark again.
 *
 * It signs nobody in. If the Stock Doctor session has expired the export comes
 * back as a login page, the bookmarklet says so, and he signs in as usual.
 *
 * ADDED 2026-12-12, for the code lookup (components/code-lookup.tsx). Doug:
 * "Yes, go with both once SD is back" — a whole-market export and a "Read
 * history" button. Both ride on this bookmarklet, so it has to be dragged to
 * the bookmarks bar once more.
 *
 *   - THE WHOLE MARKET. After the checklist, the same filter is exported again
 *     with every condition set to Stock Doctor's own "Any" operand: the same
 *     35 columns, no screening. Probed in his session: 2,426 rows in ~4s, no
 *     row cap (`csvPage` is ignored — page 2 is the whole list again), every
 *     checklist stock inside it with identical columns. It travels in the same
 *     message as `market`, and the site keeps it apart from the checklist, for
 *     lookups only. If it fails, the checklist is still sent.
 *   - HISTORY READS, two ways. (a) After sending, the bookmarklet stays
 *     listening in the Stock Doctor tab: the QAV tab it opened can ask it to
 *     read one company's financials page in a hidden frame, the way the Phase 2
 *     scrape does (tools/sd_scrape_harness.js), and gets the PE and Equity rows
 *     back. (b) When that tab is not there to ask, the popup opens the
 *     company's financials page itself, and the bookmarklet clicked THERE reads
 *     the page and posts it back to the QAV tab that opened it.
 *   Every message is accepted only from the other site's exact origin, and a
 *   history request only ever names a code (letters and digits) to read.
 *
 * ADDED 2026-12-15, for the ETF & LIC page's income check (lib/sd-distributions.ts).
 * Another drag of the bookmark.
 *
 *   - FUND DISTRIBUTIONS. The same listening Stock Doctor tab, asked with a
 *     list of codes, reads each one's distribution table from
 *     `/Dividends/Details/<CODE>` — the request Stock Doctor's own dividend
 *     page makes, two at a time — and posts back the last four years of
 *     payments (ex-date, cents, type). No frame and no page render: it is a
 *     plain fetch in his signed-in session. A progress message goes back every
 *     twenty funds, and one at the start, so the page can tell an old bookmark
 *     (which never answers) from a slow one.
 *     STOCK DOCTOR'S LIMIT. Its refusal says "the maximum number of requests
 *     per 10 minutes", and then it answers "Too many requests" to everything —
 *     his own browsing too. The first read of all 529 funds at once ran into
 *     it after 136 (15 Dec 2026); a batch of 100 after the block lifted got 9
 *     through and a longer block, so it tightens after a breach. So the page
 *     asks for 40 at a time, half an hour apart, and stops for an hour past
 *     any refusal; this reads no more than 50 per request whatever it is
 *     asked; and it stops at the first "Too many requests" page and says so
 *     (`throttled`), rather than spending the rest of the list on it.
 *   An older bookmark's listener is already installed on a Stock Doctor page
 *   that has not been reloaded; the new bookmark then adds a listener for this
 *   request alone, so the older one's history reads are not doubled.
 */

/*
 * ADDED 2026-12-16: four dividend columns on the whole-market export — DPS,
 * special DPS, DPS growth 1 yr and DPS growth 2 yr (Stock Doctor criteria
 * 318, 336, 310, 313, operand "Any", so nothing is screened out). They ride
 * on the export the bookmark already makes, so they cost no extra request.
 * The ETF page rebuilds each fund's last three years of distributions from
 * them (lib/sd-distributions.ts, `exportYears`) and reads distribution pages
 * only for the funds they cannot cover. Another drag of the bookmark.
 */

/** The only origin a CSV is accepted from. */
export const SD_ORIGIN = "https://www.stockdoctor.com.au";

/** The saved filter the bookmarklet runs. Matched by its exact name. */
export const SD_FILTER_NAME = "2. QAV_checklist";

/** Message shapes, both directions. `market` is Stock Doctor's whole-market
 *  export, sent by the bookmarklet since 2026-12-12 (an older one omits it). */
export interface BridgeCsvMessage { type: "qav-csv"; name: string; csv: string; market?: string }
/** `error` is set, with rows 0, when the CSV arrived but could not be read —
 *  so the sender can say why instead of waiting for an answer that never comes.
 *  `marketRows` / `marketError` answer for the whole-market export the same way. */
export interface BridgeAckMessage {
  type: "qav-csv-ack"; rows: number; error?: string; marketRows?: number; marketError?: string;
}

export function isBridgeCsvMessage(d: unknown): d is BridgeCsvMessage {
  const m = d as Partial<BridgeCsvMessage> | null;
  return !!m && m.type === "qav-csv" && typeof m.csv === "string" && m.csv.length > 0;
}

/** One company's PE / Equity history, or why it could not be read. The payload
 *  is checked field by field in lib/lookup-history-storage.ts. */
export function isBridgeHistoryMessage(d: unknown): d is { type: "qav-history"; code: string } {
  const m = d as { type?: unknown; code?: unknown } | null;
  return !!m && m.type === "qav-history" && typeof m.code === "string";
}

/** Stock Doctor's financials page for a code — where the history is read. */
export function sdFinancialsUrl(code: string): string {
  return `${SD_ORIGIN}/Company/${encodeURIComponent(code)}?page=financials`;
}

/**
 * The Stock Doctor tab whose bookmarklet is still listening, or null.
 *
 * When the bookmarklet opened this tab, `window.opener` is that Stock Doctor
 * tab. It answers a ping only if the bookmarklet's listener is alive there —
 * the tab has not been reloaded or navigated since. Posting with Stock
 * Doctor's origin as the target means nothing is delivered if the opener is
 * anywhere else by now. Never throws.
 */
export function pingBridge(timeoutMs = 800): Promise<Window | null> {
  return new Promise((resolve) => {
    let op: Window | null = null;
    try { op = window.opener as Window | null; } catch { op = null; }
    if (!op || op.closed) { resolve(null); return; }
    let settled = false;
    const finish = (w: Window | null) => {
      if (settled) return;
      settled = true;
      window.removeEventListener("message", onMsg);
      clearTimeout(timer);
      resolve(w);
    };
    const onMsg = (e: MessageEvent) => {
      if (e.origin === SD_ORIGIN && e.source === op && (e.data as { type?: unknown } | null)?.type === "qav-bridge-pong") finish(op);
    };
    window.addEventListener("message", onMsg);
    const timer = setTimeout(() => finish(null), timeoutMs);
    try { op.postMessage({ type: "qav-bridge-ping" }, SD_ORIGIN); } catch { finish(null); }
  });
}

/** Ask the listening Stock Doctor tab to read one company's history. The
 *  answer arrives as a `qav-history` message (handled in app/page.tsx). */
export function requestHistoryVia(bridge: Window, code: string): boolean {
  try { bridge.postMessage({ type: "qav-history-request", code }, SD_ORIGIN); return true; } catch { return false; }
}

/** The distributions read, both its messages. `data` is checked row by row in
 *  lib/sd-distributions.ts before anything is stored. */
export interface BridgeDistProgress { type: "qav-distributions-progress"; id: string; done: number; total: number }
export interface BridgeDistResult {
  type: "qav-distributions"; id: string; total: number;
  data: unknown;
  /** Codes Stock Doctor answered with no distribution table. */
  missing: string[];
  /** Codes whose request failed outright (network, server error). */
  failed: string[];
  /** The session had expired: the read stopped at the first sign of it. */
  signedOut: boolean;
  /** Stock Doctor's ten-minute request limit was reached and the read stopped:
   *  the codes in none of the lists above were not read. `retryAfter` is its
   *  own wording of when it answers again ("15/12/2026 5:50 pm"), or "". */
  throttled?: boolean;
  retryAfter?: string;
}

export function isBridgeDistMessage(d: unknown, id: string): d is BridgeDistProgress | BridgeDistResult {
  const m = d as { type?: unknown; id?: unknown } | null;
  return !!m && m.id === id && (m.type === "qav-distributions-progress" || m.type === "qav-distributions");
}

/** Ask the listening Stock Doctor tab for these funds' distributions. */
export function requestDistributionsVia(bridge: Window, codes: string[], id: string): boolean {
  try { bridge.postMessage({ type: "qav-distributions-request", id, codes }, SD_ORIGIN); return true; } catch { return false; }
}

/**
 * The bookmarklet's source. String.raw so the regex backslashes and the \u
 * escapes reach the browser untouched — in an ordinary template literal `\s`
 * silently becomes `s`. Nothing in here may contain a backtick or `${`.
 *
 * Deliberately plain, old-style JavaScript: it runs on someone else's page.
 */
const BOOKMARKLET_SOURCE = String.raw`(async function () {
  var QAV = "__QAV__", FILTER = "__FILTER__";
  // ONE banner and ONE hide-timer per page, shared by every run of the
  // bookmark and by the listeners an earlier run left behind - otherwise a
  // second click stacks a second banner over the first.
  var box = window.__qavBox || document.getElementById("qav-bridge") || document.createElement("div");
  window.__qavBox = box;
  box.id = "qav-bridge";
  box.style.cssText = "position:fixed;z-index:2147483647;top:14px;right:14px;max-width:340px;background:#4338ca;color:#fff;padding:10px 14px;border-radius:10px;font:14px/1.35 -apple-system,Segoe UI,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.25)";
  var say = function (m) {
    if (window.__qavGone) { clearTimeout(window.__qavGone); window.__qavGone = null; }
    if (!box.isConnected) document.body.appendChild(box);
    box.textContent = "QAV \u2192 " + m;
  };
  var later = function (ms) {
    if (window.__qavGone) clearTimeout(window.__qavGone);
    window.__qavGone = setTimeout(function () { box.remove(); window.__qavGone = null; }, ms);
  };
  // Resolved from a message task, not inside the timer: chained timers count
  // as nested, and Chrome throttles deeply nested timers in a tab hidden for
  // five minutes to one wake-up a minute - which the Stock Doctor tab is, while
  // he works in the QAV tab and asks it for a company's history.
  var wait = function (ms) {
    return new Promise(function (r) {
      setTimeout(function () {
        var c = new MessageChannel();
        c.port1.onmessage = function () { c.port1.close(); r(); };
        c.port2.postMessage(0);
      }, ms);
    });
  };
  if (location.hostname !== "www.stockdoctor.com.au") { alert("Open Stock Doctor first, then click this bookmark."); return; }
  // A financials page, read the way the Phase 2 scrape reads it
  // (tools/sd_scrape_harness.js). The page renders client-side into blocks of
  // three tables - labels, a one-row period header, values - with t=0 the
  // ratios and t=6 the balance sheet. The label table has MORE rows than the
  // value table, so value row = label row - the difference. PE periods are the
  // 8 columns before "Current"; the balance sheet has no Current: its last 8.
  var num = function (s) {
    s = String(s == null ? "" : s).replace(/[,$%\s]/g, "");
    if (!s || s === "-" || s === "--" || /^n\/?a$/i.test(s)) return null;
    var neg = /^\(.*\)$/.test(s);
    if (neg) s = s.slice(1, -1);
    var v = parseFloat(s);
    return isFinite(v) ? (neg ? -v : v) : null;
  };
  var readFinancials = function (d, final) {
    var T = d ? d.querySelectorAll("table") : [];
    if (T.length < 9) return null;
    var grid = function (t) { return Array.prototype.map.call(t.rows, function (r) { return Array.prototype.map.call(r.cells, function (c) { return (c.innerText || "").trim(); }); }); };
    var block = function (ti) { return { L: grid(T[ti]), H: grid(T[ti + 1]), V: grid(T[ti + 2]) }; };
    var rowFor = function (b, re) {
      for (var i = 0; i < b.L.length; i++) if (re.test(b.L[i][0] || "")) return b.V[i - (b.L.length - b.V.length)] || null;
      return null;
    };
    var R = block(0), B = block(6), rh = R.H[0] || [], bh = B.H[0] || [], ci = -1;
    for (var k = 0; k < rh.length; k++) if (/^Current$/i.test(rh[k])) { ci = k; break; }
    if (ci < 0 && !final) return null;
    var peRow = rowFor(R, /^PE$/), eqRow = rowFor(B, /^Equity$/), out = { pe: [], eq: [], peCurrent: null };
    // A value row as wide as its header, or the columns are misaligned and
    // the figures would land on the wrong periods: then that row is not read.
    if (peRow && peRow.length !== rh.length) peRow = null;
    if (eqRow && eqRow.length !== bh.length) eqRow = null;
    if (ci >= 0 && peRow) { for (var i = Math.max(0, ci - 8); i < ci; i++) out.pe.push([rh[i], num(peRow[i])]); out.peCurrent = num(peRow[ci]); }
    if (eqRow) for (var j = Math.max(0, bh.length - 8); j < bh.length; j++) out.eq.push([bh[j], num(eqRow[j])]);
    return out;
  };
  // Read once the page has settled: at least four seconds in, and the same
  // answer twice a second apart - a half-rendered page must not be sent.
  var settle = async function (getDoc, maxMs) {
    var t0 = Date.now(), prev = "", r = null;
    while (Date.now() - t0 < maxMs) {
      await wait(1000);
      try { r = readFinancials(getDoc(), false); } catch (e) { r = null; }
      var s = r ? JSON.stringify(r) : "";
      if (s && s === prev && Date.now() - t0 >= 4000) return r;
      prev = s;
    }
    try { return readFinancials(getDoc(), true); } catch (e) { return null; }
  };
  // Each read gets its own id: the receiver stores a read once however many
  // times it is repeated, and still takes a second read of the same figures.
  var historyMessage = function (code, r, signedOut) {
    var id = Date.now() + "-" + Math.random().toString(36).slice(2, 8);
    if (signedOut) return { type: "qav-history", id: id, code: code, error: "Stock Doctor has signed you out. Sign in on Stock Doctor, then press Read history again." };
    return r && (r.pe.length || r.eq.length)
      ? { type: "qav-history", id: id, code: code, pe: r.pe, eq: r.eq, peCurrent: r.peCurrent }
      : { type: "qav-history", id: id, code: code, error: "Stock Doctor's financials page for " + code + " did not finish loading, or has no PE or Equity rows. If Stock Doctor is slow or down, try again later; if it has signed you out, sign in first." };
  };
  // HISTORY MODE: this tab was opened by the QAV popup's "Read history" button.
  var cm = /^\/Company\/([A-Za-z0-9]{2,6})/i.exec(location.pathname);
  if (cm && window.opener) {
    var hc = cm[1].toUpperCase();
    if (!/page=financials/i.test(location.search)) { say("opening the financials page \u2014 click the bookmark again there"); location.href = "/Company/" + hc + "?page=financials"; return; }
    say("reading " + hc + "\u2019s PE and equity history\u2026");
    var hr = await settle(function () { return document; }, 25000);
    var hmsg = historyMessage(hc, hr, false), acked = false;
    var onHistAck = function (e) {
      if (e.origin === QAV && e.data && e.data.type === "qav-history-ack" && e.data.code === hc) acked = true;
    };
    window.addEventListener("message", onHistAck);
    for (var n = 0; n < 25 && !acked; n++) { try { window.opener.postMessage(hmsg, QAV); } catch (e) {} await wait(400); }
    window.removeEventListener("message", onHistAck);
    if (!acked) { say("the QAV tab did not answer \u2014 open this page from the QAV lookup\u2019s Read history button, and keep that QAV tab open"); return; }
    say(hmsg.error ? hmsg.error : hc + "\u2019s history is in QAV \u2713 \u2014 you can close this tab");
    later(8000);
    return;
  }
  if (!/^\/StockFilter/i.test(location.pathname)) { say("opening the Stock Filter \u2014 click the bookmark again there"); location.href = "/StockFilter"; return; }
  var w = window.open(QAV + "/", "qavScorecard");
  if (!w) { say("pop-up blocked \u2014 allow pop-ups for stockdoctor.com.au, then click again"); return; }
  try {
    say("loading \u201c" + FILTER + "\u201d\u2026");
    var li = Array.prototype.slice.call(document.querySelectorAll("li[id]")).filter(function (l) { return l.textContent.replace(/\s+/g, " ").trim() === FILTER; })[0];
    if (!li) throw new Error("saved filter \u201c" + FILTER + "\u201d not found");
    (li.querySelector("a") || li).click();
    // READY means the criteria have arrived, not just the filter's id. The id
    // lands in the view-model about 1.5s BEFORE its 30 criteria do (measured:
    // id at 0.7s with ONE placeholder criterion and a request still in flight,
    // all 30 at 2.2s). Exporting in that gap posts the placeholder filter and
    // Stock Doctor answers with a header and no rows. So: this filter's id AND
    // the page's own ajax counter at zero, on two samples running.
    // setGicsSelectedNodes() must NOT be called during the wait - mid-load it
    // empties the sector selection, which also yields no rows.
    var quiet = 0;
    for (var i = 0; i < 120 && quiet < 2; i++) {
      await wait(250);
      var ok = false;
      try {
        var probe = jQuery.parseJSON(ko.toJSON(filtersViewModel.MainFilterGroup));
        ok = String(probe.FilterId) === String(li.id) && jQuery.active === 0;
      } catch (e) {}
      quiet = ok ? quiet + 1 : 0;
    }
    if (quiet < 2) throw new Error("the filter did not finish loading");
    say("exporting\u2026");
    var q = function (s) { return document.querySelector(s) || {}; };
    var post = async function (body) {
      var res = await fetch("/StockFilter/CsvExport", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString(), credentials: "same-origin" });
      var t = new TextDecoder("windows-1252").decode(await res.arrayBuffer());
      var at = t.indexOf("Code,Name");
      if (!res.ok || at < 0) throw new Error("Stock Doctor did not return a CSV \u2014 are you still signed in?");
      return { text: t, rows: t.slice(at).split(/\r?\n/).filter(function (l) { return l.trim(); }).length - 1 };
    };
    var text = "", n = 0, model = null, body = null;
    // An export with no rows is retried rather than sent: it means the page
    // was still settling, and an empty CSV is never what was asked for.
    for (var attempt = 0; attempt < 5 && n === 0; attempt++) {
      if (attempt) await wait(1000);
      setGicsSelectedNodes();
      model = jQuery.parseJSON(ko.toJSON(filtersViewModel.MainFilterGroup));
      if (validateCriteriaList(model) === false) throw new Error("Stock Doctor rejected the filter's criteria");
      body = new URLSearchParams();
      body.set("csvModel", JSON.stringify(model));
      body.set("csvPage", "1");
      body.set("csvSortField", "Code");
      body.set("csvIsDesc", "false");
      body.set("csvSortFieldId", "");
      body.set("csvSelectedGicsIds", q(".selectedSectors").value || "");
      body.set("csvIncludeUnknownGics", String(!!q("#includeUnknownGics").checked));
      body.set("csvIncludePortfolioStocks", String(!!q("#includeStocksInPort").checked));
      var got = await post(body);
      text = got.text; n = got.rows;
    }
    if (n === 0) throw new Error("Stock Doctor returned the filter with no stocks in it");
    // THE WHOLE MARKET, for the lookup popup only: the same filter with every
    // condition set to Stock Doctor's own "Any" - the same columns, nothing
    // screened out. Built here each time, so nothing is saved to the account.
    // If it fails, the checklist still goes.
    var market = "", mRows = 0, mErr = "";
    try {
      say("exporting the whole market\u2026");
      var all = JSON.parse(JSON.stringify(model));
      if (all.SubGroups && all.SubGroups.length) throw new Error("the filter has sub-groups");
      for (var a = 0; a < all.FilterItems.length; a++) all.FilterItems[a].Operand = "Any";
      // Four dividend columns for the ETF page's income check, added to this
      // export only (16 Dec 2026): DPS, special DPS and DPS growth over 1 and
      // 2 years. Taken from Stock Doctor's own criteria catalogue on this
      // page, so a criterion it renames is simply left out, never guessed.
      try {
        var cat = {};
        (window.defaultFilterItemObjects || []).forEach(function (g) {
          (g.GroupFilterItems || []).forEach(function (it) { cat[it.Id] = it; });
        });
        var have = {};
        all.FilterItems.forEach(function (it) { have[it.Id] = true; });
        [318, 336, 310, 313].forEach(function (id) {
          var it = cat[id];
          if (!it || have[id]) return;
          all.FilterItems.push({ Id: it.Id, Name: it.Name, DisplayName: it.DisplayName, Type: it.Type, Operand: "Any",
            Values: null, EnumValues: it.EnumValues, IsEnum: it.IsEnum, IsPercentage: it.IsPercentage });
        });
      } catch (cerr) { /* the export goes without them */ }
      body.set("csvModel", JSON.stringify(all));
      body.set("csvIncludeUnknownGics", "true");
      var mg = await post(body);
      if (mg.rows <= n) throw new Error("it came back no bigger than the checklist");
      market = mg.text; mRows = mg.rows;
    } catch (merr) { mErr = merr && merr.message ? merr.message : String(merr); }
    var name = FILTER + " " + new Date().toLocaleDateString("en-CA") + ".csv";
    say("sending " + n + " stocks" + (mRows ? " and the whole market (" + mRows + ")" : "") + "\u2026");
    var done = false;
    var onAck = function (e) {
      if (e.origin === QAV && e.data && e.data.type === "qav-csv-ack") {
        if (done) return;
        done = true;
        if (e.data.error) { say("QAV could not read it: " + e.data.error); return; }
        var warn = mErr ? "whole market not sent: " + mErr : e.data.marketError ? "whole market: " + e.data.marketError : "";
        say(e.data.rows + " stocks loaded \u2713" +
          (e.data.marketRows ? " \u00b7 whole market " + e.data.marketRows + " \u2713" : "") +
          (warn ? " (" + warn + ")" : ""));
        later(warn ? 20000 : 8000);
      }
    };
    window.addEventListener("message", onAck);
    var msg = { type: "qav-csv", name: name, csv: text };
    if (market) msg.market = market;
    for (var j = 0; j < 90 && !done; j++) {
      try { w.postMessage(msg, QAV); } catch (e) {}
      await wait(400);
    }
    window.removeEventListener("message", onAck);
    if (!done) say("the QAV tab did not answer \u2014 is it still open?");
    // STAY LISTENING, so the QAV tab this opened can ask for one company's
    // history, or every fund's distributions, without another click. Installed
    // once per page load; requests are served one at a time, in one queue.
    window.__qavQueue = window.__qavQueue || Promise.resolve();
    var enqueue = function (fn) { window.__qavQueue = window.__qavQueue.then(fn).catch(function () {}); };
    // FUND DISTRIBUTIONS: each code's table from the request Stock Doctor's own
    // dividend page makes. The last four years only; the page keeps three.
    // Stock Doctor allows only so many requests in ten minutes and then answers
    // every one with a "Too many requests" page for a while — longer after a
    // repeat. So the QAV page asks for 40 at a time, this reads at most 50
    // whatever it is asked, two at a time, and it stops at the first such page
    // rather than going on into the limit.
    var readDist = async function (src, rid, dcodes) {
      var data = {}, missing = [], failed = [], gone = false, slow = false, retry = "", k = 0, done = 0, total = dcodes.length;
      var cut = new Date(); cut.setFullYear(cut.getFullYear() - 4);
      var cutIso = cut.toISOString().slice(0, 10);
      var tell = function () { try { src.postMessage({ type: "qav-distributions-progress", id: rid, done: done, total: total }, QAV); } catch (x) {} };
      var one = async function (c) {
        try {
          var res = await fetch("/Dividends/Details/" + c, { credentials: "same-origin" });
          var t = await res.text();
          if (/Too many requests/i.test(t) && !/Ex Date/i.test(t)) {
            slow = true;
            var rm = /again after\s+([0-9\/]+\s+[0-9:]+\s*[ap]m)/i.exec(t);
            if (rm) retry = rm[1];
            return;
          }
          if (!/\/Dividends\/Details\//i.test(res.url) || /type=.?password/i.test(t)) { gone = true; return; }
          if (!res.ok) { failed.push(c); return; }
          var doc = new DOMParser().parseFromString(t, "text/html");
          var heads = Array.prototype.filter.call(doc.querySelectorAll("table"), function (x) { return x.rows.length > 0 && /Ex Date/i.test(x.rows[0].textContent); });
          if (!heads.length) { missing.push(c); return; }
          var tb = heads.filter(function (x) { return x.rows.length > 1; })[0], rows = [];
          for (var i = 1; tb && i < tb.rows.length; i++) {
            var cs = Array.prototype.map.call(tb.rows[i].cells, function (x) { return (x.textContent || "").trim(); });
            var dm = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(cs[2] || ""), v = parseFloat(String(cs[4] || "").replace(/,/g, ""));
            if (!dm || !isFinite(v)) continue;
            var iso = dm[3] + "-" + dm[2] + "-" + dm[1];
            if (iso >= cutIso) rows.push([iso, v, cs[1] || ""]);
          }
          data[c] = rows;
        } catch (x) { failed.push(c); }
      };
      var worker = async function () {
        while (k < total && !gone && !slow) {
          var c = dcodes[k++];
          await one(c);
          if (slow) break;
          done++;
          if (done % 20 === 0) { say("reading fund distributions… " + done + "/" + total); tell(); }
        }
      };
      say("reading fund distributions… 0/" + total);
      tell();
      await Promise.all([worker(), worker()]);
      try { src.postMessage({ type: "qav-distributions", id: rid, total: total, data: data, missing: missing, failed: failed, signedOut: gone, throttled: slow, retryAfter: retry }, QAV); } catch (x) {}
      say(gone ? "Stock Doctor has signed you out — sign in, then press Refresh on the QAV ETF page"
        : slow ? "Stock Doctor’s ten-minute request limit reached after " + Object.keys(data).length + " funds — QAV reads the rest later"
        : "distributions for " + Object.keys(data).length + " funds sent to QAV ✓");
      later(8000);
    };
    if (!window.__qavDistListener) {
      window.__qavDistListener = true;
      window.addEventListener("message", function (e) {
        if (e.origin !== QAV || !e.data || !e.source || e.data.type !== "qav-distributions-request" || !Array.isArray(e.data.codes)) return;
        var src = e.source, rid = String(e.data.id || "").slice(0, 64);
        var dcodes = e.data.codes.map(String).filter(function (c) { return /^[A-Z0-9]{2,6}$/.test(c); }).slice(0, 50);
        enqueue(function () { return readDist(src, rid, dcodes); });
      });
    }
    if (!window.__qavHistoryListener) {
      window.__qavHistoryListener = true;
      window.addEventListener("message", function (e) {
        if (e.origin !== QAV || !e.data || !e.source) return;
        var src = e.source;
        if (e.data.type === "qav-bridge-ping") { try { src.postMessage({ type: "qav-bridge-pong" }, QAV); } catch (x) {} return; }
        if (e.data.type !== "qav-history-request" || !/^[A-Z0-9]{2,6}$/.test(String(e.data.code))) return;
        var code = String(e.data.code);
        enqueue(async function () {
          say("reading " + code + "\u2019s PE and equity history\u2026");
          var f = document.createElement("iframe");
          f.style.cssText = "position:fixed;left:-3000px;top:0;width:1400px;height:900px";
          f.src = "/Company/" + code + "?page=financials";
          document.body.appendChild(f);
          var r = null;
          try { r = await settle(function () { return f.contentDocument; }, 30000); } catch (x) { r = null; }
          // Nothing read: was the frame sent to a sign-in page? An expired
          // session shows one in place of the company - say so, rather than
          // "did not finish loading", which reads as worth retrying.
          // Only what can be SEEN counts: a Stock Doctor page that is not the
          // company, or a password field. A frame still blank, or one the
          // browser will not let us read (an error page when the site is down),
          // keeps the "did not finish loading" answer.
          var out = false;
          if (!r) {
            try {
              var fl = f.contentWindow.location, fd = f.contentDocument;
              out = (/^https?:$/.test(fl.protocol) && !/^\/Company\//i.test(fl.pathname)) ||
                !!(fd && fd.querySelector("input[type=password]"));
            } catch (x) { out = false; }
          }
          f.remove();
          var hm = historyMessage(code, r, out);
          try { src.postMessage(hm, QAV); } catch (x) {}
          say(hm.error ? hm.error : code + "\u2019s history sent to QAV \u2713");
          later(6000);
        });
      });
    }
  } catch (err) {
    say("failed: " + (err && err.message ? err.message : err));
  }
})();`;

/**
 * The `javascript:` URL to drag to the bookmarks bar.
 *
 * `qavOrigin` is where the CSV is sent — pass `window.location.origin`, so a
 * preview deployment hands out a bookmarklet that targets itself.
 */
export function bookmarkletHref(qavOrigin: string, filterName: string = SD_FILTER_NAME): string {
  const code = BOOKMARKLET_SOURCE
    .replace("__QAV__", qavOrigin.replace(/\/+$/, ""))
    .replace("__FILTER__", filterName.replace(/["\\]/g, ""))
    // The comments are for whoever maintains this, not for the bookmark: drop
    // every whole-line comment and the indentation. Newlines are kept, so no
    // statement depends on a semicolon that is not there.
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("//"))
    .join("\n");
  return "javascript:" + encodeURIComponent(code);
}
