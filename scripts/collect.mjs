// Chimie du jour : collecteur tout-en-un. Lancé toutes les 30 minutes par GitHub Actions.
// Pour ajouter une source, copiez une ligne de la liste SOURCES (un flux RSS par ligne).
import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir, access } from "node:fs/promises";

const SOURCES = [
  {"id": "sciencedaily", "name": "ScienceDaily · Chimie", "short": "SD", "scope": "monde", "lang": "en", "url": "https://www.sciencedaily.com/rss/matter_energy/chemistry.xml"},
  {"id": "physorg", "name": "Phys.org · Chimie", "short": "PO", "scope": "monde", "lang": "en", "url": "https://phys.org/rss-feed/chemistry-news/"},
  {"id": "natchem", "name": "Nature Chemistry", "short": "NC", "scope": "monde", "lang": "en", "url": "https://www.nature.com/nchem.rss"},
  {"id": "chemworld", "name": "Chemistry World", "short": "CW", "scope": "monde", "lang": "en", "url": "https://www.chemistryworld.com/409.rss"},
  {"id": "futura", "name": "Futura Sciences", "short": "FS", "scope": "francophone", "lang": "fr", "url": "https://www.futura-sciences.com/rss/actualites.xml", "filter": "chimi|molecul|catalys|polym|materiau|atome|hydrogene|plastique|batterie|nanomat|cristal|nobel de chimie"},
  {"id": "cnrs", "name": "CNRS Le journal", "short": "CNRS", "scope": "francophone", "lang": "fr", "url": "https://lejournal.cnrs.fr/rss", "filter": "chimi|molecul|catalys|polym|materiau|nanomat|atome|batterie|hydrogene"},
  {"id": "investir-cm", "name": "Investir au Cameroun", "short": "IAC", "scope": "cameroun", "lang": "fr", "url": "https://www.investiraucameroun.com/feed", "filter": "chimi|petrochim|engrais|plastique|pesticide|raffinerie|pharmac"}
];

// Cœur du collecteur : lecture des flux RSS/Atom, filtrage, détection des nouveautés.
// Aucune dépendance externe. Les appels réseau sont injectés pour pouvoir tester hors ligne.

const ENT = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", hellip: "…", ndash: "–", mdash: "—",
  eacute: "é", egrave: "è", agrave: "à", ecirc: "ê", ccedil: "ç"
};

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(code); } catch { return m; }
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

function cleanText(raw = "") {
  let s = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  s = decodeEntities(s);
  s = s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ");
  s = s.replace(/<[^>]*>/g, " ");
  s = decodeEntities(s);
  return s.replace(/\s+/g, " ").trim();
}

function norm(s) {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

function tag(block, name) {
  const n = name.replace(":", "\\:");
  const m = new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, "i").exec(block);
  return m ? m[1] : "";
}

function atomLink(block) {
  const attrs = [...block.matchAll(/<link\b([^>]*?)\/?>/gi)].map((m) => m[1]);
  const pick =
    attrs.find((a) => /rel=["']alternate["']/i.test(a)) ??
    attrs.find((a) => !/rel=/i.test(a)) ??
    attrs[0];
  const h = pick && /href=["']([^"']+)["']/i.exec(pick);
  return h ? decodeEntities(h[1]) : "";
}

function truncate(s, n) {
  if (s.length <= n) return s;
  const cut = s.slice(0, n);
  return cut.slice(0, cut.lastIndexOf(" ") > n * 0.6 ? cut.lastIndexOf(" ") : n).replace(/[\s,;:.]+$/, "") + "…";
}

// Lit RSS 2.0, RSS 1.0 (RDF) et Atom. Retourne [{title, url, summary, date, categories}].
function parseFeed(xml) {
  const out = [];
  const re = /<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi;
  let m;
  while ((m = re.exec(xml))) {
    const b = m[2];
    const title = cleanText(tag(b, "title"));
    let url = cleanText(tag(b, "link"));
    if (!/^https?:\/\//i.test(url)) {
      url = atomLink(b);
    }
    if (!/^https?:\/\//i.test(url)) {
      const g = cleanText(tag(b, "guid"));
      url = /^https?:\/\//i.test(g) ? g : "";
    }
    if (!title || !url) continue;
    const date = cleanText(tag(b, "pubDate") || tag(b, "dc:date") || tag(b, "published") || tag(b, "updated") || tag(b, "date"));
    const summary = truncate(
      cleanText(tag(b, "description") || tag(b, "summary") || tag(b, "content:encoded") || tag(b, "content")),
      300
    );
    const categories = [
      ...[...b.matchAll(/<(?:category|dc:subject)(?:\s[^>]*)?>([\s\S]*?)<\/(?:category|dc:subject)>/gi)].map((c) => cleanText(c[1])),
      ...[...b.matchAll(/<category\b[^>]*term=["']([^"']+)["']/gi)].map((c) => decodeEntities(c[1]))
    ];
    out.push({ title, url, summary, date, categories });
  }
  return out;
}

function toIso(raw, now) {
  const t = Date.parse(raw);
  if (Number.isNaN(t) || t > now.getTime() + 3600e3) return now.toISOString();
  return new Date(t).toISOString();
}

function makeId(url) {
  return createHash("sha1").update(url).digest("hex").slice(0, 16);
}

function signature(data) {
  return JSON.stringify([
    (data.items || []).map((i) => i.id),
    (data.sources || []).map((s) => [s.id, s.ok, s.count, s.error ?? null]),
    !!data.meta?.bootstrapped
  ]);
}

async function run({
  sources, data, fetchText, notify, now = new Date(), appUrl = "", sendTest = false,
  maxPerRun = 6, maxAgeDays = 3, keepDays = 45, log = () => {}
}) {
  const prev = data && Array.isArray(data.items) ? data : { items: [], sources: [], meta: {} };
  const wasBootstrapped = !!prev.meta?.bootstrapped;
  const known = new Map();
  for (const it of prev.items) if (!it.seed) known.set(it.id, it);

  const status = [];
  const found = [];
  for (const s of sources) {
    const st = { id: s.id, name: s.name, scope: s.scope, lang: s.lang, ok: false, count: 0 };
    try {
      const xml = await fetchText(s.url);
      let items = parseFeed(xml);
      if (!items.length) throw new Error("flux vide ou illisible");
      if (s.filter) {
        const re = new RegExp(s.filter, "i");
        items = items.filter((it) => re.test(norm(`${it.title} ${it.summary} ${it.categories.join(" ")}`)));
      }
      items = items.slice(0, 40);
      st.ok = true;
      st.count = items.length;
      for (const it of items) {
        found.push({
          id: makeId(it.url), title: it.title, summary: it.summary, url: it.url,
          sourceId: s.id, source: s.name, short: s.short, scope: s.scope, lang: s.lang,
          date: toIso(it.date, now)
        });
      }
    } catch (e) {
      st.error = String(e?.message || e).slice(0, 120);
      log(`⚠ ${s.name} : ${st.error}`);
    }
    status.push(st);
  }

  const seenNow = new Set();
  const fresh = [];
  for (const it of found) {
    if (seenNow.has(it.id)) continue;
    seenNow.add(it.id);
    if (!known.has(it.id)) fresh.push({ ...it, firstSeen: now.toISOString() });
  }

  const cutoff = now.getTime() - keepDays * 86400e3;
  const items = [...known.values(), ...fresh]
    .filter((i) => Date.parse(i.date) >= cutoff)
    .sort((a, b) => (a.date < b.date ? 1 : -1))
    .slice(0, 400);

  const bootstrapped = wasBootstrapped || status.some((s) => s.ok);
  const next = { updated: prev.updated ?? now.toISOString(), meta: { bootstrapped }, sources: status, items };
  const changed = signature(next) !== signature(prev);
  if (changed) next.updated = now.toISOString();

  let toNotify = [];
  if (wasBootstrapped) {
    toNotify = fresh
      .filter((i) => now.getTime() - Date.parse(i.date) < maxAgeDays * 86400e3)
      .sort((a, b) => (a.date < b.date ? 1 : -1));
  }

  const sent = [];
  const send = async (msg) => {
    try { await notify(msg); sent.push(msg); } catch (e) { log(`⚠ notification : ${e?.message || e}`); }
  };
  if (sendTest) {
    await send({
      title: "Chimie du jour : test réussi",
      message: "Les notifications fonctionnent. Vous serez prévenu à chaque nouvelle actualité de chimie.",
      click: appUrl
    });
  }
  if (toNotify.length > maxPerRun) {
    await send({
      title: `Chimie : ${toNotify.length} nouvelles actualités`,
      message: toNotify.slice(0, 3).map((i) => `• ${i.title}`).join("\n") + "\n…",
      click: appUrl
    });
  } else {
    for (const i of toNotify) await send({ title: `Chimie · ${i.source}`, message: i.title, click: i.url });
  }

  return { data: next, changed, notified: sent.length, fresh: fresh.length };
}

// ---------- Exécution ----------
const ICONS = {
  "icon-180.png": "iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAIAAACyr5FlAAALZ0lEQVR4Aeyda3BVVxXHb+7NveGSJ48QXhYoCZ0pzrQwNo0tEAs14SU0SFoINjy0LwXsOHQkM06Hj37QTzp+sDrWijOO9KEzVbRjrI7tjDQdIVhAY6CWZnjlhgB5QhLSPxxycgn3hnvO2Y91zl6d3dN9Hnut//qvX0PuTk4bzl29gQc7kNKBcIj/YgfSOMBwpDGGL4dCDAdTkNYBhiOtNXyD4WAG0jrAcKS1hm8wHC4YMGUJw2FKp13UyXC4MM2UJQyHKZ12USfD4cI0U5YwHKZ02kWdDIcL00xZwnCY0mkXdQqFw0V+XkLYAYaDcHN0S2M4dHeAcH6Gg3BzdEtjOHR3gHB+hoNwc3RLYzh0d4BwfoZDd3MI52c4CDdHtzSGQ3cHCOdnOAg3R7c0hkN3BwjnZzgIN0e3NIZDdwcI52c4CDdHtzS6cOh2hvPzu7LMQHoH+CtHem+MvxNAOFZ9sfzwL185+fqvlY3mX/0MSYPHUgDhWL/s0YLciSpblRePI6nKjGpyBRCO4eFhNd4lZ9GSNFmAjHkA4ZBhk5kxAwjHT3/39rmLHSrb2XahHUlVZkyXS+z1AMJxuKX10Wd3z9+4pa09IdasO6MhBRJVfvNFJL3zrt+vBBAOv7eEjn6Gg04vyClhOMi1hI4ghoNOL8gpCTIclS98G98t2qO3v9+7/QhiB8QEKbzHJBshyHCQNd0vwgyBwy/toKWT4aDVD1JqGA5S7aAlhuGg1Q9SahgOUu2gJYbhoNUPUmoYDlLtoCWG4aDVD0pq+LfPSXWDmBj+ykGsIZTkMByUukFMC8NBrCGU5DAclLpBTAvDQawhlOQwHJS6QUwLw+G8IcasYDiMabXzQhkO554Zs4LhMKbVzgtlOJx7ZswKhsOYVjsvlOFw7pkxKxgOY1rtvFCRcDjPzitIO8BwkG6PXnEMh17/SWdnOEi3R684hkOv/6SzMxyk26NXHMOh13/S2RkOze2hnJ7hoNwdzdoYDs0NoJzeIDjCYQHFCglCGYhkbQL8Sg5Hdr7hS0snxGLe5SEIQnmP44sIRsARi0b31D0lqh8IhYCiolGOYwQczz2xtmTyJFFtQCgEFBWNcpzgwzG5oOC5J74itgcIiLBiYxKMRhYOYV69VPdUPCdHWLibgRAQYW9Og3wIOBxls2dtXL5MRgMRFsFlRKYTM+Bw7Htmm6QPnwiL4HQaKUNJkOGoXPxgxcL7ZbhmxURwpLDmgTwGFo5wOOvl7U/L7hlSIJHsLLriBxaOzY+vmDtjumxbkQKJZGfRFT+YcOTF49/ZXKvGUyRCOjW5FGcJJhwv1Kwrys9TYyUSIZ2aXHfLIvh+AOGYNqlo+9qVgn0aNxzSIem4j/jyZgDhaNi6JUfEz9gy7yfSIWnmz/vlyaDBsXDe3HVLHlHvPpIitfq8UjMGDY5939gm1a9xgmtMPY4qL7cCBceqiocX31fmxQ4va5EaArxEoLY2OHBkRyJ76zfr9RcCIEOvBoHZgwPHttXVs6cVC7TGRSgIgAwXC2kuCQgchXm5O2tr0lqs8AZkQIzChBJTBQSO3U9uyJ84UaJPGYeGDIjJ+HHSDwYBjjnTS56urqJjM8RAEh09rpUEAY6GrXWRCKFCIAaSXLeEzkJCnrozZdGC0i8/9AV3a+WtgiQIkxdfTWTfw0F264mssMzB8jccNZVLPn/vvMyrVfkkhEGeyozCc/kYjlg0+tKWTcIdERgQ8iBSYECloUJ+/h8APrt+TYm4V5Vk+A55ECkjspqYfv3KMbmg4PmadWo88pIFIiHVSwSNa/0Kx566J+OiX1WS0QaIhFQZkRXE9CUcZbNn1S6vVOCOkBSQCsFCQikO4ks49j0j61UlGe6Hw2EIlhFZdkz/wVG56IEKma8qyXAcgiFbRmSpMX0GRzic9fKOeqmOSAoO2RAvKbiksD6DY9OK5XPlv6o0vtfu7kI2xLtbq2uVn+CYEIu9uOmrupzynhfiUYL3OMoi+AmOnRtrphQWKrNGeCKIRwnCw8oL6Bs4pk0q2qH2VSUZpqMEFCIjsoyYvoFjb73qV5Vk2J0Ti6EQGZFlxPQHHAvnzV2/dPRVpTcSzT9se9dH47ftR+zmoRCUY59SnvgDjuTfjTjZl3in878tfe0+Go2XWiDb5iC5HPsiwYkP4FhZUb446VWl1xPNBH28q6Rk2SgHRd11ifYHBMIhpZbsSKShvs4O3dR1+lR/h32qZjI1mhsNRTzmgmyIt4OgKJRmn9KcUIdj6+qq2SOvKg1cH3orcVSlj+Hh0K5Zy3bPXPbde1YszJ3hMTXEowQrCIpCadac7JE0HIV5ubtqN9jeNV76X8dgr32qYDJ/4tTi7FwkimVFyvPuwcTLgHiUYEdAaSjQPiU4IQ3Hrtqa/JFXlfqGBg52Hlfs4MWB3uGRlOcGroxM3f8TJaAQaz1KQ4HWnOaRLhyziqfWr6y2XTvYeaL/+qB9qmaCf9cPtB/5d8/Zv18++d7lU96TogQUYsdBgSjTPqU2oQvH97Z/LRK5JS8x0NN4qUWLdx/1nj2QOILsXUNXhQhAKJRjhUKBKNOaEzzecp+askULSqvKH7JV4Vu5weHr9qnHSUksvzxvDkZxVNF/VC5ZMApBOfYVlIli7VNSE6JwJG8TYfvow+5PRbm2vGjBt2YsWTvlfoydM5eW53v9NtOFMJSDom4uvHFILvbGOZm/KcJRc/urSsnbRx59i4bCSwvvtYNkhUIrihbYpyonyUWRff2JHByx219VwsbRKXG7XlNieZEQkBjFIB6OTsjKHj3PeBYLZ8/MKYy6ffEHRaE0OxvN15/IwbFtTXXJyKtK2DJK/uPZttL1pH9o7OedodDw8G20ZBT7scKyhs89/vz0RxrmVC1J+lKU0eKRh1AaCrTOUDIKt+Z0jrTgiITDX1+72nanUfSu1+Wh3rarl+z4mLT2tl91+AkZ388+VlRqfQXKDmVVFd1XGJmAUE4HPiejQHvVjjWrsrKcc2qvlzChBQd+HDW16NbvevVJ2PXCjtarF5qae870Dg9cGbr6Qffp3yQOO3W1OHvsZ5xpsbFXMox5sPM4yrQeLp5UVP3w6Ac066LeIy04qitG3TkoZ9fr2vXBNxLN3z/9lx+0/fXtjmNDzj8htw92j+nZuWtdY65keDpmTyy5/AwjSH2MFhwPlpVa1WKbqFHTrpclYJzj+Wtdh7o+sR/A5qmX/TGUiWKtaA+UzrcmRI604MiN3/rD+63EUWwWEfHoThl/uHj8tfNNf+78zy/Of4Du3vlA5ldQJr4ztZ7PjcetCZEjLTi6em780BUbRNgmImJQOhmt/Yn3r3z8sYiP2SgWJSORVT4mRAYtOP506EP4krxBhFMThlXyO4eaSBVLC44fH3jzvdYT2CAi5ZECMSj5by0f/eTN3yvIlXkKWnB09/Xt2f/zzNUH6cm9+19F+aQqogUHrOk+K+B3ahDHd6P7PLnCycHR19Hzzx+9+/9/tLafOHfxVCLw48KxMygWJaNwakCTgwMGdZ+50vrHY82vHfrXK+8Hfhzd34RiUTIK9zpEr6cIh+gaOZ5LBxgOl8aZsIzhMKHLLmtkOFwaZ8IyhsOELruskeFwaZwJyxgOE7rsskYj4HDpjfHLGA7jEUhvAMOR3hvj7zAcxiOQ3gCGI703xt9hOIxHIL0BDEd6b4y/w3AYj0AaA3CZ4YAJPFI7wHCk9oWvwgGGAybwSO0Aw5HaF74KBxgOmMAjtQMMR2pf+CocYDhgAo/UDjAcqX1Jf9WgOwyHQc12WirD4dQxg55nOAxqttNSGQ6njhn0PMNhULOdlspwOHXMoOcZDoOa7bRUcXA4zczPk3eA4SDfIn0CGQ593pPPzHCQb5E+gQyHPu/JZ2Y4yLdIn8DPAAAA///sDrjTAAAABklEQVQDAG9fqyDEWqBcAAAAAElFTkSuQmCC",
  "icon-192.png": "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"
};
const DATA_PATH = "docs/data/news.json";
const topic = process.env.NTFY_TOPIC?.trim();
const server = (process.env.NTFY_SERVER?.trim() || "https://ntfy.sh").replace(/\/$/, "");

async function fetchText(url) {
  const res = await fetch(url, {
    headers: {
      "user-agent": "ChimieDuJour/1.0 (lecteur RSS personnel)",
      accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*"
    },
    redirect: "follow",
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function notify({ title, message, click }) {
  if (!topic) { console.log("Pas de NTFY_TOPIC : notification ignorée →", title); return; }
  const body = { topic, title, message, tags: ["test_tube"], priority: 3 };
  if (click) body.click = click;
  const res = await fetch(`${server}/`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
}

await mkdir("docs/data", { recursive: true });
await mkdir("docs/icons", { recursive: true });
for (const [name, b64] of Object.entries(ICONS)) {
  const p = `docs/icons/${name}`;
  try { await access(p); } catch { await writeFile(p, Buffer.from(b64, "base64")); }
}

let data = null;
try { data = JSON.parse(await readFile(DATA_PATH, "utf8")); } catch { /* première exécution */ }

const result = await run({
  sources: SOURCES, data, fetchText, notify,
  appUrl: process.env.APP_URL || "",
  sendTest: process.env.TEST_NOTIF === "true",
  log: (m) => console.log(m)
});

if (result.changed) {
  await writeFile(DATA_PATH, JSON.stringify(result.data, null, 1) + "\n");
  console.log("news.json mis à jour");
} else {
  console.log("Rien de nouveau");
}
const ok = result.data.sources.filter((s) => s.ok).length;
console.log(`${ok}/${result.data.sources.length} sources lues, ${result.fresh} nouveauté(s), ${result.notified} notification(s)`);
if (ok === 0) { console.error("Aucune source n'a répondu."); process.exit(1); }
