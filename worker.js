// Serves the site normally, and saves page views to Workers KV.
// Bots are not saved at all. Every other view is saved and labeled so real readers stand out.
// Hosting views that never engage delete themselves after an hour; everything else is kept 90 days.
//   visitor          a real browser that engaged with the page (stayed visible 3s, or scrolled, clicked, tapped, typed)
//   no-engagement    looked like a browser on a normal network, but never engaged (mostly disguised crawlers)
//   hosting-network  looked like a browser on a VPN, relay, cloud or big-company network, and never engaged
//   (bot)            crawlers, link previews, scripts, anything that doesn't look like a browser: served, never saved
//
// How "visitor" gets earned: every page gets a tiny script added on the way out. When the reader
// engages, the script sends this view's key back to /__engaged, and the entry is relabeled "visitor".
//
// Reading time: the same script counts how long the tab is actually on screen and how far down the
// reader scrolled. Each time the tab is hidden or closed it sends both to /__time, and they are saved
// on the same entry as readSeconds and scrollPercent (the highest values reported win).

const BOTS = /bot|crawl|spider|slurp|preview|facebookexternalhit|curl|wget|python|headless|monitor|scan|check|http-client|axios|fetch\//i;

// Whole words only, so "tor" no longer matches names like "Victoria".
const HOSTING = /\b(amazon|google llc|google cloud|microsoft|oracle|digitalocean|linode|ovh|hetzner|m247|vultr|contabo|choopa|datacamp|leaseweb|psychz|cogent|hurricane electric|internap|rackspace|packet|equinix|servercentral|colocrossing|1337 services|custodian|custodiandc|subnet digital|hostroyale|netcup|web2objects|constant company|vpn|collyer quay|techoff|fine group|sundance international|techties|code200|tzulo|palo alto networks|tor|private internet|nord|surfshark|mullvad|cyberghost|cloudflare|akamai|fastly|datacenter|data center|hosting|server|servers|cloud|vps)\b/i;

const ENGAGED_PATH = "/__engaged";
const TIME_PATH = "/__time";
const KEEP_FOR = 60 * 60 * 24 * 90; // 90 days
const KEEP_HOSTING_FOR = 60 * 60; // 1 hour: long enough for a real reader on a VPN to engage and become "visitor"

// How long an entry stays in KV, based on its label.
function keepFor(kind) {
  return kind === "hosting-network" ? KEEP_HOSTING_FOR : KEEP_FOR;
}

// "2026-10-17 11:25" in Denver time, so keys sort by time and read at a glance.
function denverTime(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Denver",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(date).map((p) => [p.type, p.value])
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

// First-pass label from the page request alone. Only "bot" is final here;
// the other two get upgraded to "visitor" if the engagement signal comes back.
function classify(request) {
  const ua = request.headers.get("user-agent") || "";
  const org = (request.cf || {}).asOrganization || "";
  const looksLikeBrowser = /mozilla.*(chrome|safari|firefox|edg)/i.test(ua) && !BOTS.test(ua);
  const hasBrowserHeaders = Boolean(request.headers.get("accept-language") && request.headers.get("sec-fetch-site"));
  if (!looksLikeBrowser || !hasBrowserHeaders) return "bot";
  if (HOSTING.test(org)) return "hosting-network";
  return "no-engagement";
}

function buildKey(time, kind, visit, id) {
  return [
    `${denverTime(time)} MT`,
    kind,
    `${visit.city}, ${visit.region}, ${visit.country}`,
    visit.org,
    visit.page,
    id,
  ].join(" | ").slice(0, 500);
}

// The script added to every non-bot page.
// Engagement fires once: after 3 seconds of the tab actually being on screen, or on the first scroll,
// click, tap or keypress.
// Reading time: counts only the time the tab is visible, tracks the furthest point scrolled to, and
// reports both whenever the tab is hidden or closed (only if something changed since the last report).
function engagementScript(key) {
  // JSON.stringify makes it a safe JS string; escaping "<" stops a "</script>" in a city or org name breaking out.
  const k = JSON.stringify(key).replace(/</g, "\\u003c");
  return `<script>
(function(){
  var key=${k},sent=false,timer=null;
  function send(){if(sent)return;sent=true;navigator.sendBeacon("${ENGAGED_PATH}",key);}
  var shownAt=null,shownMs=0,maxScroll=0,lastReport="";
  function scrolled(){
    var d=document.documentElement,b=document.body;
    var h=Math.max(d.scrollHeight,b?b.scrollHeight:0);
    var p=h>0?Math.round((window.scrollY+window.innerHeight)/h*100):100;
    maxScroll=Math.max(maxScroll,Math.min(100,Math.max(0,p)));
  }
  function report(){
    if(shownAt!==null){shownMs+=Date.now()-shownAt;shownAt=null;}
    if(shownMs===0)return; // never on screen (background tab): nothing to report
    scrolled(); // measured now, after images have loaded, not when the script first ran
    var body=JSON.stringify({key:key,s:Math.round(shownMs/1000),p:maxScroll,e:sent});
    if(body!==lastReport){lastReport=body;navigator.sendBeacon("${TIME_PATH}",body);}
  }
  function watch(){
    if(document.visibilityState==="visible"){
      if(!timer)timer=setTimeout(send,3000);
      if(shownAt===null)shownAt=Date.now();
    }else{
      if(timer){clearTimeout(timer);timer=null;}
      report();
    }
  }
  document.addEventListener("visibilitychange",watch);watch();
  addEventListener("pagehide",report);
  addEventListener("scroll",scrolled,{passive:true});
  ["scroll","pointerdown","keydown","touchstart"].forEach(function(e){
    addEventListener(e,send,{once:true,passive:true});
  });
})();
</script>`;
}

// Save reading time on the visit's entry. The browser only knows the key it was given, but if the
// reader engaged, markEngaged renames that entry to the "visitor" version of the same key.
// The browser says whether it already sent the engagement signal (e: true):
//   e true   write only to the "visitor" entry. If the rename is still in progress (both signals sent
//            a moment apart, e.g. a click that also leaves the page), wait for it and retry, so the
//            old entry is never written to mid-rename and never brought back after it's deleted.
//   e false  no rename has been requested, so write to the original entry. If the reader engages
//            later, markEngaged copies these numbers over to the "visitor" entry.
// Only ever raises the numbers, never lowers them. Each step is logged to Workers Logs ("[time] ...").
// Known limits (most lose or understate that view's reading time; only the last can leave a duplicate entry):
//   - the rename never lands within 10s (markEngaged failed or was slow): logged as "[time] not found"
//   - a hosting view first engaged over an hour after loading (e.g. a tab opened in the background) has
//     already expired, so that view is lost
//   - keys over 500 characters (never seen on this site) won't match after a rename
//   - two reports for the same view landing at the same instant: the later write wins, which is
//     normally the newer report with the higher numbers
//   - a tab hidden in its first 3 seconds and engaged again within a split second can race the rename
async function saveReadTime(body, env) {
  try {
    const data = JSON.parse(body);
    const key = String(data.key || "").slice(0, 500);
    const seconds = Math.min(86400, Math.max(0, Math.round(Number(data.s) || 0)));
    const scroll = Math.min(100, Math.max(0, Math.round(Number(data.p) || 0)));
    const engaged = data.e === true;
    const parts = key.split(" | ");
    if (parts.length < 6) { console.log("[time] bad key, ignored", key); return; }
    const visitorKey = [parts[0], "visitor", ...parts.slice(2)].join(" | ");

    const candidates = engaged ? [visitorKey] : [...new Set([key, visitorKey])];
    // First look 3s after the report arrives (the rename itself starts at 1.5s): KV briefly remembers "key not found" answers, so
    // looking before the rename has landed could hide it from the retries. Checks at 3, 6 and 10s.
    const waits = engaged ? [3000, 3000, 4000] : [0];
    for (const wait of waits) {
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      for (const k of candidates) {
        const saved = await env.VISITS.get(k);
        if (!saved) continue;
        const visit = JSON.parse(saved);
        const readSeconds = Math.max(visit.readSeconds || 0, seconds);
        const scrollPercent = Math.max(visit.scrollPercent || 0, scroll);
        if (readSeconds === visit.readSeconds && scrollPercent === visit.scrollPercent) {
          console.log("[time] no change", k);
          return;
        }
        const updated = { ...visit, readSeconds, scrollPercent, readReportedAt: new Date().toISOString() };
        await env.VISITS.put(k, JSON.stringify(updated), { expirationTtl: keepFor(visit.kind) });
        console.log("[time] saved", readSeconds + "s", scrollPercent + "%", k);
        return;
      }
    }
    console.log("[time] not found, left as is", key); // unknown key, or the rename never landed
  } catch (err) {
    console.log("[time] error", String(err));
  }
}

// Relabel one saved view as "visitor". The key itself is the proof: it has a random
// ending and only the browser that loaded that page ever saw it.
// Each step is logged to Workers Logs ("[engaged] ...") so a lost or skipped upgrade can be traced.
async function markEngaged(key, env) {
  try {
    console.log("[engaged] received", key);
    // Give the first save time to land: a missed upgrade on a hosting view would lose it after an hour.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const saved = key && (await env.VISITS.get(key));
    if (!saved) { console.log("[engaged] not found, left as is", key); return; } // unknown key, or KV hasn't caught up yet
    const visit = JSON.parse(saved);
    if (visit.kind !== "no-engagement" && visit.kind !== "hosting-network") { // bots and repeats stay put
      console.log("[engaged] skipped, already", visit.kind, key);
      return;
    }

    const network = visit.kind === "hosting-network" ? "hosting" : "normal";
    const updated = { ...visit, kind: "visitor", network, engagedAt: new Date().toISOString() };
    const newKey = buildKey(new Date(visit.time), "visitor", visit, key.split(" | ").pop());
    await env.VISITS.put(newKey, JSON.stringify(updated), { expirationTtl: KEEP_FOR });
    console.log("[engaged] wrote", newKey);
    await env.VISITS.delete(key);
    console.log("[engaged] deleted old", key);
  } catch (err) {
    console.log("[engaged] error", String(err), key);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === ENGAGED_PATH) {
      // Read the key now: the request body can't be read after the reply has gone out.
      if (request.method === "POST" && env.VISITS) {
        const key = (await request.text()).slice(0, 500);
        ctx.waitUntil(markEngaged(key, env));
      }
      return new Response(null, { status: 204 });
    }

    if (url.pathname === TIME_PATH) {
      // Same as above: read the body before replying.
      if (request.method === "POST" && env.VISITS) {
        const body = (await request.text()).slice(0, 1000);
        ctx.waitUntil(saveReadTime(body, env));
      }
      return new Response(null, { status: 204 });
    }

    // For page loads, ask for the full page instead of "has it changed?".
    // A browser's cached copy would carry an old key, so every load needs a fresh one.
    let assetRequest = request;
    if ((request.headers.get("accept") || "").includes("text/html")) {
      const headers = new Headers(request.headers);
      headers.delete("if-none-match");
      headers.delete("if-modified-since");
      assetRequest = new Request(request, { headers });
    }

    const response = await env.ASSETS.fetch(assetRequest);
    const type = response.headers.get("content-type") || "";
    const isPage = request.method === "GET" && response.status === 200 && type.includes("text/html");
    if (!isPage || !env.VISITS) return response;

    const kind = classify(request);
    if (kind === "bot") return response; // bots get the page but are not saved

    const cf = request.cf || {};
    const now = new Date();
    const visit = {
      time: now.toISOString(),
      kind,
      page: url.pathname,
      city: cf.city || "unknown",
      region: cf.region || "unknown",
      country: cf.country || "unknown",
      org: cf.asOrganization || "unknown",
      referrer: request.headers.get("referer") || "direct",
      userAgent: (request.headers.get("user-agent") || "none").slice(0, 300),
    };
    // Readable key, e.g. "2026-10-17 11:25 MT | visitor | Phoenix, Arizona, US | Comcast Cable | / | 1a2b3c4d"
    const key = buildKey(now, kind, visit, crypto.randomUUID().slice(0, 8));
    ctx.waitUntil(
      env.VISITS.put(key, JSON.stringify(visit), { expirationTtl: keepFor(kind) })
        .then(() => console.log("[saved]", key))
        .catch((err) => console.log("[save error]", String(err), key))
    );

    // Pages with a key in them must never be cached, or two loads would share one key.
    const page = new Response(response.body, response);
    page.headers.set("cache-control", "no-store");
    page.headers.delete("etag");
    page.headers.delete("last-modified");
    return new HTMLRewriter()
      .on("body", { element(el) { el.append(engagementScript(key), { html: true }); } })
      .transform(page);
  },
};
