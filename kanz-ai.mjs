// Kanz AI Link server. Zero dependencies, Node 18+.
// Gives any AI tool real access to the whole Kanz store (Kanz catalog + the F-Droid style repos the app reads).
// Protocols on one private link: MCP (Streamable HTTP), REST + OpenAPI, and a plain text/markdown page.
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const PORT = +process.env.PORT || 8787;
const SECRET = process.env.KANZ_AI_SECRET || '';          // required in production (signs links)
const SITE = process.env.KANZ_SITE || 'https://ibra8y3-web.github.io/kanz/';
const TTL = (+process.env.KANZ_TTL_MIN || 30) * 60e3;
const REVOKED = new Set((process.env.KANZ_REVOKED || '').split(',').filter(Boolean));
const UA = { 'user-agent': 'kanz-ai-link/1.0' };

// Same repositories the Kanz app reads (MainActivity.BASES).
const REPOS = [
  ['fdroid', 'F-Droid', 'https://f-droid.org/repo/'],
  ['izzy', 'IzzyOnDroid', 'https://apt.izzysoft.de/fdroid/repo/'],
  ['fdroid-archive', 'F-Droid Archive', 'https://f-droid.org/archive/'],
  ['guardian', 'Guardian Project', 'https://guardianproject.info/fdroid/repo/'],
  ['calyx', 'Calyx', 'https://calyxos.gitlab.io/calyx-fdroid-repo/fdroid/repo/'],
  ['microg', 'microG', 'https://repo.microg.org/fdroid/repo/'],
  ['molly', 'Molly', 'https://molly.im/fdroid/foss/fdroid/repo/'],
  ['bitwarden', 'Bitwarden', 'https://mobileapp.bitwarden.com/fdroid/repo/'],
  ['kde', 'KDE stable', 'https://cdn.kde.org/android/stable-releases/fdroid/repo/'],
  ['kde-nightly', 'KDE nightly', 'https://cdn.kde.org/android/nightly/fdroid/repo/'],
];

// ---------- data ----------
async function getBuf(url) {
  const r = await fetch(url, { headers: { ...UA, 'accept-encoding': 'gzip' } });
  if (!r.ok) throw new Error(url + ' -> HTTP ' + r.status);
  return Buffer.from(await r.arrayBuffer());
}
const loc = (o) => (o == null ? '' : typeof o === 'string' ? o : o['en-US'] || o.en || o[Object.keys(o)[0]] || '');
let store = null, loading = null, loadedAt = 0, loadErrors = {};

async function loadKanz() {
  const b = await getBuf(SITE + 'catalog.json.gz');
  const j = JSON.parse(zlib.gunzipSync(b).toString('utf8'));
  const apps = j.apps.map((a) => ({
    key: 'kanz:' + a.id, id: a.id, source: 'kanz', name: a.n, summary: a.d || '', license: a.l || '',
    category: a.c || '', stars: a.s || 0, web: a.u || '', author: a.o || '', added: a.add || '',
    icon: a.ic ? SITE + 'icons/' + encodeURIComponent(a.id.replace('/', '_')) + '.png' : '',
    page: SITE + 'a/' + a.id.replace('/', '_') + '.html',
    versions: (a.v || []).map((v) => ({ version: v[0], date: v[1], file: v[2], size: v[3], sha256: v[4], url: v[5] })),
    // the Kanz app does not list entries that are duplicates of another app, archived upstream, or have no release
    hidden: !!a.dup || a.arch === 1 || !(a.v && a.v.length),
  }));
  return { apps, meta: { rev: j.rev, gen: j.gen, count: j.count } };
}
// Streams index-v2.json and yields one package at a time (index is >100 MB: never parse it whole).
async function* streamPackages(url) {
  const r = await fetch(url, { headers: { ...UA, 'accept-encoding': 'gzip' } });
  if (!r.ok) throw new Error(url + ' -> HTTP ' + r.status);
  const dec = new TextDecoder(); let depth = 0, inStr = false, esc = false, inPk = false, key = '', keyBuf = '', capturing = false, cap = [], capStart = -1, lastStr = '', strBuf = '', expectKey = true;
  let curKey = '', pend = '';
  for await (const chunk of r.body) {
    const t = pend + dec.decode(chunk, { stream: true }); pend = '';
    let segStart = capturing ? 0 : -1;
    for (let i = 0; i < t.length; i++) {
      const c = t.charCodeAt(i);
      if (inStr) { if (esc) esc = false; else if (c === 92) esc = true; else if (c === 34) { inStr = false; lastStr = strBuf; strBuf = ''; } else if (!capturing && depth <= 2) strBuf += t[i]; continue; }
      if (c === 34) { inStr = true; strBuf = ''; continue; }
      if (c === 123 || c === 91) { depth++; if (depth === 2 && lastStr === 'packages') inPk = true; else if (inPk && depth === 3 && c === 123) { capturing = true; curKey = lastStr; segStart = i; } }
      else if (c === 125 || c === 93) {
        if (capturing && depth === 3) { cap.push(t.slice(segStart < 0 ? 0 : segStart, i + 1)); const txt = cap.join(''); cap = []; capturing = false; segStart = -1; yield [curKey, JSON.parse(txt)]; }
        depth--; if (inPk && depth === 1) inPk = false;
      }
    }
    if (capturing) { cap.push(t.slice(segStart < 0 ? 0 : segStart)); }
  }
}
async function loadRepo([sid, label, base]) {
  const out = [];
  for await (const [pkg, p] of streamPackages(base + 'index-v2.json')) {
    const m = p.metadata || {};
    const vs = Object.values(p.versions || {}).map((v) => ({
      version: v.manifest?.versionName || '', code: v.manifest?.versionCode || 0,
      date: v.added ? new Date(v.added).toISOString().slice(0, 10) : '',
      file: (v.file?.name || '').replace(/^\//, ''), size: v.file?.size || 0, sha256: v.file?.sha256 || '',
      url: v.file?.name ? base + v.file.name.replace(/^\//, '') : '',
      minSdk: v.manifest?.usesSdk?.minSdkVersion, targetSdk: v.manifest?.usesSdk?.targetSdkVersion,
      permissions: (v.manifest?.usesPermission || []).map((x) => x.name.replace('android.permission.', '')),
      abis: v.manifest?.nativecode || undefined,
    })).sort((a, b) => b.code - a.code);
    out.push({
      key: sid + ':' + pkg, id: pkg, source: sid, sourceName: label, name: loc(m.name) || pkg,
      summary: loc(m.summary), description: loc(m.description).slice(0, 2500), license: m.license || '',
      category: (m.categories || []).join(', '), categories: m.categories || [],
      web: m.webSite || '', sourceCode: m.sourceCode || '', issues: m.issueTracker || '',
      added: m.added ? new Date(m.added).toISOString().slice(0, 10) : '',
      updated: m.lastUpdated ? new Date(m.lastUpdated).toISOString().slice(0, 10) : '',
      antiFeatures: Object.keys(Object.assign({}, ...(Object.values(p.versions || {}).slice(0, 1).map((v) => v.antiFeatures || {})))),
      icon: (() => { const ic = loc(m.icon); const n = ic && typeof ic === 'object' ? ic.name : ic; return n ? base.replace(/\/repo\/$/, '/repo').replace(/\/$/, '') + '/' + String(n).replace(/^\//, '') : ''; })(),
      page: sid === 'fdroid' ? 'https://f-droid.org/packages/' + pkg + '/' : '',
      versions: vs.slice(0, 12).map((v, i) => (i ? { ...v, permissions: undefined, abis: undefined } : v)),
    });
  }
  return out;
}
// The Kanz app ships a built-in index (assets/catalog.tsv in the kanz-app repo, column 1 = package id, column 20 = repo number)
// and adds the valid Kanz catalog entries on top. We read that same file live so our total is computed the way the app computes it.
const APP_INDEX = process.env.KANZ_APP_INDEX || 'https://raw.githubusercontent.com/ibra8y3-web/kanz-app/main/app/assets/catalog.tsv';
async function loadAppIndex() {
  try {
    const t = (await getBuf(APP_INDEX)).toString('utf8'); const ids = new Set(), byRepo = {}; let n = 0;
    for (const l of t.split('\n')) { const f = l.split('\t'); if (f.length < 21) continue; n++; ids.add(f[0]); const sid = (REPOS[+f[19]] || ['other'])[0]; byRepo[sid] = (byRepo[sid] || 0) + 1; }
    return { ids, n, byRepo };
  } catch (e) { return null; }
}
const LATE = new Set(['fdroid-archive']); // the biggest, oldest index: loaded after the store is already usable
async function load() {
  const errs = {}, all = [], meta = { repos: {} };
  const [k, baked] = await Promise.all([loadKanz(), loadAppIndex()]); all.push(...k.apps); meta.kanz = k.meta; meta.repos.kanz = k.apps.length; meta.baked = baked;
  for (const r of REPOS) { // sequential: keeps peak memory low (one big index at a time)
    if (LATE.has(r[0])) continue;
    try { const a = await loadRepo(r); all.push(...a); meta.repos[r[0]] = a.length; globalThis.gc?.(); } catch (e) { errs[r[0]] = String(e.message || e); }
  }
  return finish(all, meta, errs);
}
async function loadLate(S) { // adds the late repos to a ready store, then swaps in the full store
  const all = S.all.slice(), meta = { ...S.meta, repos: { ...S.meta.repos } }, errs = {};
  for (const r of REPOS) {
    if (!LATE.has(r[0])) continue;
    try { const a = await loadRepo(r); all.push(...a); meta.repos[r[0]] = a.length; globalThis.gc?.(); } catch (e) { errs[r[0]] = String(e.message || e); }
  }
  const full = finish(all, meta, errs, true); store = full; loadedAt = Date.now(); return full;
}
function finish(all, meta, errs, late) {
  if (!late) for (const r of REPOS) if (LATE.has(r[0])) errs[r[0]] = 'still loading, ready in about a minute';
  const byKey = new Map(all.map((a) => [a.key, a]));
  const byId = new Map();
  for (const a of all) { (byId.get(a.id) || byId.set(a.id, []).get(a.id)).push(a); }
  const PR = ['fdroid', 'izzy', 'kanz', 'guardian', 'calyx', 'microg', 'molly', 'bitwarden', 'kde', 'kde-nightly', 'fdroid-archive'];
  for (const l of byId.values()) l.sort((p, q) => PR.indexOf(p.source) - PR.indexOf(q.source));
  for (const a of all) a._t = (a.name + ' ' + a.id + ' ' + a.summary + ' ' + a.category + ' ' + (a.author || '')).toLowerCase();
  loadErrors = errs;
  return { all, byKey, byId, meta, at: Date.now() };
}
function startLoad() {
  if (loading) return;
  loading = load().then((s) => { store = s; loadedAt = Date.now(); loading = null; loadLate(s).catch((e) => console.error('late load failed', e.message)); return s; }, (e) => { loading = null; throw e; });
  loading.catch(() => {});
}
async function data() { // never makes a caller wait for a refresh: old data is served while the new data loads
  if (store && Date.now() - loadedAt >= TTL) startLoad();
  if (store) return store;
  startLoad();
  throw Object.assign(new Error('The Kanz data is still loading after a restart (about 30 to 60 seconds). Please retry this same link in 30 seconds.'), { loading: true });
}

// ---------- tools ----------
// What counts as "in the store" (same as the Kanz app): Kanz catalog entries that are not hidden, every live repo except the F-Droid Archive,
// plus the archive-only apps the app itself lists (they are in its built-in index). Everything else in the archive is old versions.
const inStore = (S, x) => x.source === 'kanz' ? !x.hidden : x.source !== 'fdroid-archive' || !!(S.meta.baked && S.meta.baked.ids.has(x.id));
const vis = (S, a) => (x) => a.include_archive === true || a.include_archive === 'true' || inStore(S, x);
const INC = ['boolean', 'default false: apps that exist only as old versions in the F-Droid Archive are left out; true includes them'];
const tok = (s) => (s || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((x) => x.length > 1);
const brief = (a) => ({ id: a.id, source: a.source, name: a.name, summary: a.summary, category: a.category, license: a.license,
  latest_version: a.versions[0]?.version || null, added: a.added || null, stars: a.stars ?? undefined, page: a.page || undefined, web: a.web || undefined });
function pick(S, id, source) {
  const c = S.byId.get(id) || S.byKey.get(id) || [];
  const list = Array.isArray(c) ? c : [c];
  if (source) return list.find((a) => a.source === source) || null;
  return list[0] || null;
}
function score(a, q, qt) {
  let s = 0; const n = a.name.toLowerCase();
  if (n === q) s += 100; else if (n.startsWith(q)) s += 60; else if (n.includes(q)) s += 40;
  if (a.id.toLowerCase().includes(q)) s += 25;
  for (const t of qt) { if (n.includes(t)) s += 12; else if (a._t.includes(t)) s += 5; }
  if (s) s += Math.min(5, Math.log10((a.stars || 0) + 1));
  return s;
}
const T = {
  store_info: {
    d: 'Live facts about the Kanz store: app counts per source, catalog revision, Kanz app version and download, supported sources.',
    p: {}, f: async (S) => {
      const app = await (await fetch(SITE + 'app.json', { headers: UA })).json().catch(() => null);
      const kv = S.all.filter((x) => x.source === 'kanz'), kOk = kv.filter((x) => !x.hidden).length, b = S.meta.baked;
      const live = { ...S.meta.repos }; const arch = live['fdroid-archive']; delete live['fdroid-archive'];
      return { name: 'Kanz (كنز)', site: SITE, apps_total: b ? b.n + kOk : null,
        total_explained: b ? 'Counted live the way the Kanz app counts: the app built-in index (' + b.n + ' apps, read now from the kanz-app repo file ' + APP_INDEX + ') plus the Kanz catalog entries that are shown (' + kOk + ' of ' + kv.length + '; the rest are duplicates, archived upstream, or have no release). The built-in index already includes ' + (b.byRepo['fdroid-archive'] || 0) + ' apps that now exist only in the F-Droid Archive.'
          : 'The app built-in index could not be read right now, so no app-style total is given. See live_sources.',
        in_app: b ? { built_in_index: b.n, built_in_by_source: b.byRepo, kanz_catalog_shown: kOk, kanz_catalog_hidden: kv.length - kOk } : null,
        live_sources: live, live_sources_note: 'Packages in each repo right now (newer than the app built-in index, so these can be higher than in_app).',
        fdroid_archive: { packages: arch ?? null, note: 'Old versions, not counted. Search/list/browse skip it by default; pass include_archive=true to include it.' },
        kanz_catalog: S.meta.kanz, kanz_app: app && { ...app, download: SITE + app.file }, sources_unavailable_now: loadErrors, loaded_at: new Date(S.at).toISOString(),
        rule: 'Open-source / free apps only. Every version has a SHA-256.' };
    } },
  overview: {
    d: 'One-call summary for tools that can only open a URL: store facts, top categories, newest apps and how to call the other tools.',
    p: {}, f: async (S) => {
      const info = await T.store_info.f(S, {}); const cats = await T.list_categories.f(S, {}); const nw = await T.browse.f(S, { limit: 10 });
      return { ...info, top_categories: cats.slice(0, 12), newest_updated: nw.results, next: 'Use /api/search_apps?q=<text>, /api/get_app?id=<id>, /api/get_download?id=<id>' };
    } },
  search_apps: {
    d: 'Search every app in the store (Kanz catalog + F-Droid + IzzyOnDroid + other repos). Ranked by name/id/summary match.',
    p: { query: ['string', 'search text', 1], source: ['string', 'optional: kanz, fdroid, izzy, fdroid-archive, guardian, calyx, microg, molly, bitwarden, kde, kde-nightly'], category: ['string', 'optional category filter (substring)'], license: ['string', 'optional license filter (substring)'], limit: ['integer', 'default 20, max 200'], offset: ['integer', 'default 0'], include_archive: INC },
    f: async (S, a) => {
      const q = String(a.query || '').toLowerCase().trim(), qt = tok(q); if (!q) throw new Error('query is required');
      let r = S.all.filter(vis(S, { ...a, include_archive: a.include_archive || a.source === 'fdroid-archive' })).filter((x) => (!a.source || x.source === a.source) && (!a.category || x.category.toLowerCase().includes(String(a.category).toLowerCase())) && (!a.license || x.license.toLowerCase().includes(String(a.license).toLowerCase())))
        .map((x) => [score(x, q, qt), x]).filter((x) => x[0] > 0).sort((p, q2) => q2[0] - p[0]);
      const lim = Math.min(200, Math.max(1, +a.limit || 20)), off = Math.max(0, +a.offset || 0);
      const seen = new Set(); r = r.filter((x) => (seen.has(x[1].id) ? false : seen.add(x[1].id)));
      return { total: r.length, offset: off, results: r.slice(off, off + lim).map((x) => { const l = S.byId.get(x[1].id); return { ...brief(l[0]), sources: l.map((y) => y.source) }; }) };
    } },
  get_app: {
    d: 'Full details of one app: description, license, links, categories, anti-features, latest versions with SHA-256 and download URLs.',
    p: { id: ['string', 'package id (F-Droid) or owner/repo (Kanz catalog)', 1], source: ['string', 'optional source if the id exists in several'] },
    f: async (S, a) => {
      const x = pick(S, a.id, a.source); if (!x) throw new Error('app not found: ' + a.id);
      const others = (S.byId.get(x.id) || []).filter((y) => y !== x).map((y) => y.source);
      const { _t, versions, ...rest } = x; return { ...rest, also_in_sources: others, versions_count: versions.length, latest: versions[0] || null };
    } },
  list_versions: {
    d: 'Versions/releases of an app with date, size, SHA-256, download URL (and min SDK/permissions for F-Droid style repos).',
    p: { id: ['string', 'app id', 1], source: ['string', 'optional source'], limit: ['integer', 'default 20'] },
    f: async (S, a) => { const x = pick(S, a.id, a.source); if (!x) throw new Error('app not found: ' + a.id); return { id: x.id, source: x.source, versions: x.versions.slice(0, Math.max(1, +a.limit || 20)) }; } },
  get_download: {
    d: 'Download source for an app version: direct URL, file name, size and SHA-256 to verify. Defaults to latest.',
    p: { id: ['string', 'app id', 1], version: ['string', 'optional version name'], source: ['string', 'optional source'] },
    f: async (S, a) => {
      const x = pick(S, a.id, a.source); if (!x) throw new Error('app not found: ' + a.id);
      const v = a.version ? x.versions.find((y) => y.version === a.version) : x.versions[0];
      if (!v) throw new Error('version not found'); return { id: x.id, source: x.source, ...v, verify: 'sha256sum the downloaded file and compare with sha256' };
    } },
  list_categories: {
    d: 'All categories with app counts, optionally for one source.', p: { source: ['string', 'optional source'], include_archive: INC },
    f: async (S, a) => { const m = {}; for (const x of S.all.filter(vis(S, a))) { if (a.source && x.source !== a.source) continue; for (const c of (x.categories || [x.category]).filter(Boolean)) m[c] = (m[c] || 0) + 1; }
      return Object.entries(m).sort((p, q) => q[1] - p[1]).map(([name, count]) => ({ name, count })); } },
  browse: {
    d: 'Browse apps by category, source or license, newest first (or most starred).',
    p: { category: ['string', 'category (substring)'], source: ['string', 'source'], license: ['string', 'license'], sort: ['string', 'newest (default) or stars'], limit: ['integer', 'default 30'], offset: ['integer', 'default 0'], include_archive: INC },
    f: async (S, a) => { const r = S.all.filter(vis(S, a)).filter((x) => (!a.source || x.source === a.source) && (!a.category || x.category.toLowerCase().includes(String(a.category).toLowerCase())) && (!a.license || x.license.toLowerCase().includes(String(a.license).toLowerCase())));
      r.sort(a.sort === 'stars' ? (p, q) => (q.stars || 0) - (p.stars || 0) : (p, q) => (q.updated || q.added || '').localeCompare(p.updated || p.added || ''));
      const lim = Math.min(200, Math.max(1, +a.limit || 30)), off = Math.max(0, +a.offset || 0); return { total: r.length, offset: off, results: r.slice(off, off + lim).map(brief) }; } },
  discover_new: {
    d: 'Newly added or recently updated apps (discover new tools).', p: { days: ['integer', 'default 14'], source: ['string', 'optional source'], limit: ['integer', 'default 30'], include_archive: INC },
    f: async (S, a) => { const cut = new Date(Date.now() - (+a.days || 14) * 864e5).toISOString().slice(0, 10);
      const r = S.all.filter(vis(S, a)).filter((x) => (!a.source || x.source === a.source) && (x.added || '') >= cut).sort((p, q) => q.added.localeCompare(p.added));
      return { since: cut, total: r.length, results: r.slice(0, Math.min(200, +a.limit || 30)).map(brief) }; } },
  find_alternatives: {
    d: 'Apps similar to a given app (same category + shared keywords in name/summary), ranked.', p: { id: ['string', 'app id', 1], source: ['string', 'optional source'], limit: ['integer', 'default 10'], include_archive: INC },
    f: async (S, a) => { const x = pick(S, a.id, a.source); if (!x) throw new Error('app not found: ' + a.id);
      const kt = new Set(tok(x.name + ' ' + x.summary).filter((t) => t.length > 3)); const cats = new Set(x.categories || (x.category ? [x.category] : []));
      const r = [], vf = vis(S, a); for (const y of S.all) { if (y.id === x.id || !vf(y)) continue; let s = 0; for (const c of (y.categories || (y.category ? [y.category] : []))) if (cats.has(c)) s += 3;
        if (!s) continue; for (const t of tok(y.name + ' ' + y.summary)) if (kt.has(t)) s += 2; if (s > 5) r.push([s, y]); }
      r.sort((p, q) => q[0] - p[0]); return { for: brief(x), alternatives: r.slice(0, Math.min(50, +a.limit || 10)).map(([s, y]) => ({ ...brief(y), match_score: s })) }; } },
  compare_apps: {
    d: 'Side-by-side comparison of 2 to 6 apps: license, category, latest version, size, permissions, anti-features, sources.', p: { ids: ['array', 'list of app ids (2 to 6)', 1] },
    f: async (S, a) => { const ids = [].concat(a.ids || []).slice(0, 6); if (ids.length < 2) throw new Error('give at least 2 ids');
      return ids.map((id) => { const x = pick(S, id); if (!x) return { id, error: 'not found' }; const v = x.versions[0] || {};
        return { id: x.id, name: x.name, source: x.source, summary: x.summary, license: x.license, category: x.category, latest_version: v.version, latest_date: v.date, size_bytes: v.size, sha256: v.sha256,
          min_sdk: v.minSdk, permissions_count: v.permissions?.length, permissions: v.permissions, anti_features: x.antiFeatures, stars: x.stars, source_code: x.sourceCode || x.web, versions_count: x.versions.length }; }); } },
  submission_info: {
    d: 'How developers submit an app to Kanz, and the current public submission issues (status of requests).', p: { limit: ['integer', 'default 20'] },
    f: async (S, a) => { const r = await fetch('https://api.github.com/repos/ibra8y3-web/kanz/issues?state=all&labels=submit-app&per_page=' + Math.min(50, +a.limit || 20), { headers: { ...UA, accept: 'application/vnd.github+json' } });
      const j = r.ok ? await r.json() : [];
      return { submit_url: 'https://github.com/ibra8y3-web/kanz/issues/new?template=submit-app.yml', rules: 'GitHub/GitLab/Codeberg or F-Droid page; open license; real APK release; ownership via matching GitHub account or KANZ-VERIFY.txt; no private repos; max 5 open requests per developer.',
        requests: j.map((i) => ({ number: i.number, title: i.title, state: i.state, labels: i.labels.map((l) => l.name), url: i.html_url, updated: i.updated_at })), github_status: r.status }; } },
};

// ---------- link tokens ----------
const b64 = (b) => Buffer.from(b).toString('base64url');
const sign = (id) => b64(crypto.createHmac('sha256', SECRET).update(id).digest()).slice(0, 22);
export function makeToken() { const id = b64(crypto.randomBytes(12)); return id + '.' + sign(id); }
function valid(t) {
  if (!SECRET) return false; const [id, sg] = String(t).split('.'); if (!id || !sg || REVOKED.has(id)) return false;
  const e = Buffer.from(sign(id)), g = Buffer.from(sg); return e.length === g.length && crypto.timingSafeEqual(e, g);
}

// ---------- protocols ----------
const schema = (p) => ({ type: 'object', properties: Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v[0] === 'array' ? { type: 'array', items: { type: 'string' }, description: v[1] } : { type: v[0], description: v[1] }])), required: Object.entries(p).filter(([, v]) => v[2]).map(([k]) => k) });
async function run(name, args) {
  const S = await data(); const t = T[name]; if (!t) throw new Error('unknown tool ' + name);
  args = { ...(args || {}) };
  if (args.query == null) args.query = args.q ?? args.search ?? args.name; // friendly aliases for GET-only tools
  if (args.id == null) args.id = args.app ?? args.package ?? args.pkg;
  if (typeof args.ids === 'string') args.ids = args.ids.split(',').map((x) => x.trim()).filter(Boolean);
  return t.f(S, args);
}

async function mcp(msg) {
  const id = msg.id;
  const ok = (result) => ({ jsonrpc: '2.0', id, result }), err = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (msg.method === 'initialize') return ok({ protocolVersion: ['2025-06-18', '2025-03-26', '2024-11-05'].includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'kanz-store', title: 'Kanz (كنز) app store', version: '1.0.0' },
    instructions: 'Real access to the Kanz open-source Android app store. Start with store_info, then search_apps / get_app / get_download.' });
  if (msg.method === 'ping') return ok({});
  if (msg.method === 'tools/list') return ok({ tools: Object.entries(T).map(([name, t]) => ({ name, description: t.d, inputSchema: schema(t.p), annotations: { readOnlyHint: true, openWorldHint: true } })) });
  if (msg.method === 'tools/call') {
    try { const r = await run(msg.params?.name, msg.params?.arguments); return ok({ content: [{ type: 'text', text: JSON.stringify(r, null, 1) }], structuredContent: Array.isArray(r) ? { items: r } : r, isError: false }); }
    catch (e) { return ok({ content: [{ type: 'text', text: 'Error: ' + e.message }], isError: true }); }
  }
  if (msg.method === 'resources/list') return ok({ resources: [] });
  if (msg.method === 'prompts/list') return ok({ prompts: [] });
  if (id === undefined) return null; // notifications
  return err(-32601, 'method not found');
}
function openapi(base) {
  const paths = {};
  for (const [n, t] of Object.entries(T)) paths['/api/' + n] = { post: { operationId: n, summary: t.d, requestBody: { content: { 'application/json': { schema: schema(t.p) } } }, responses: { 200: { description: 'JSON result' } } } };
  return { openapi: '3.1.0', info: { title: 'Kanz store', version: '1.0.0', description: 'Real access to the Kanz open-source Android app store.' }, servers: [{ url: base }], paths };
}
function page(base) {
  const e = (path) => `${base}${path}`;
  return `# Kanz store (كنز): AI access

This private link opens the real Kanz store: the Kanz catalog plus F-Droid, IzzyOnDroid and the other repos the app uses. Live data, read-only, JSON answers.
The store total is counted live the same way the Kanz app counts it (see total_explained in store_info). The F-Droid Archive (old versions) is not counted and is skipped by search, browse and lists unless you pass include_archive=true.

## If you can only open URLs (GET fetch / browse tools): use these links, they return JSON
- Overview (start here): ${e('/api/overview')}
- Store facts and counts: ${e('/api/store_info')}
- Search: ${e('/api/search_apps?q=newpipe&limit=5')}  (change q; optional source=fdroid|izzy|kanz, category=, license=, limit=, offset=)
- One app: ${e('/api/get_app?id=org.schabi.newpipe')}
- Versions: ${e('/api/list_versions?id=org.schabi.newpipe&limit=10')}
- Download URL + SHA-256: ${e('/api/get_download?id=org.schabi.newpipe')}
- Categories: ${e('/api/list_categories')}
- Browse a category: ${e('/api/browse?category=Multimedia&limit=10')}
- Newly added: ${e('/api/discover_new?days=14&limit=10')}
- Alternatives to an app: ${e('/api/find_alternatives?id=org.schabi.newpipe&limit=10')}
- Compare apps: ${e('/api/compare_apps?ids=org.schabi.newpipe,org.videolan.vlc')}
- Developer submissions: ${e('/api/submission_info')}
Every tool is at ${e('/api/<tool>')} with its arguments as query parameters (GET) or a JSON body (POST). The first request after a long idle can take up to a minute while the server wakes up.

## If your tool supports connectors
- GPT Actions or any OpenAPI client: import this schema URL: ${e('/openapi.json')}
- MCP clients (Streamable HTTP): server URL ${e('/mcp')}

## Tools
${Object.entries(T).map(([n, t]) => `- ${n}: ${t.d} Args: ${Object.keys(t.p).join(', ') || 'none'}`).join('\n')}
`;
}

const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type + '; charset=utf-8', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'cache-control': 'no-store' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
const sendLoading = (res, message) => { res.setHeader('retry-after', '30'); return send(res, 503, { status: 'loading', retry_after_seconds: 30, message }); };
const readBody = (req) => new Promise((ok, no) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => ok(Buffer.concat(c).toString())); req.on('error', no); });

export const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') return send(res, 204, '');
    const u = new URL(req.url, 'http://x'); const host = req.headers['x-forwarded-host'] || req.headers.host; const proto = req.headers['x-forwarded-proto'] || 'http';
    if (u.pathname === '/healthz') return send(res, 200, { ok: true, loaded: !!store });
    if (u.pathname === '/ai/new' && req.method === 'POST') { if (!SECRET) return send(res, 500, { error: 'server has no secret' }); const t = makeToken(); return send(res, 200, { token: t, url: `${proto}://${host}/ai/${t}/` }); }
    const m = u.pathname.match(/^\/ai\/([^/]+)(\/.*)?$/);
    if (!m) return send(res, 404, { error: 'not found' });
    if (!valid(m[1])) return send(res, 403, { error: 'invalid link' });
    const base = `${proto}://${host}/ai/${m[1]}`, rest = m[2] || '/';
    if (rest === '/' || rest === '/llms.txt') { if (!store) startLoad(); return send(res, 200, (store ? '' : '> STATUS: the server just woke up and is loading the app data (about 30 to 60 seconds). The links below answer "loading, retry in 30 seconds" until it is ready. Retry the same link after 30 seconds.\n\n') + page(base), 'text/plain'); }
    if (rest === '/openapi.json') return send(res, 200, openapi(base));
    if (rest === '/mcp') {
      if (req.method === 'GET') return send(res, 405, { error: 'use POST (Streamable HTTP)' });
      const body = JSON.parse((await readBody(req)) || 'null');
      if (Array.isArray(body)) { const r = (await Promise.all(body.map(mcp))).filter(Boolean); return r.length ? send(res, 200, r) : send(res, 202, ''); }
      const r = await mcp(body || {}); return r ? send(res, 200, r) : send(res, 202, '');
    }
    if (rest === '/api' || rest === '/api/') return send(res, 200, Object.fromEntries(Object.entries(T).map(([n, t]) => [`${base}/api/${n}`, t.d])));
    const t = rest.match(/^\/api\/([a-z_]+)$/);
    if (t && T[t[1]]) {
      let args = Object.fromEntries(u.searchParams); if (req.method === 'POST') args = { ...args, ...JSON.parse((await readBody(req)) || '{}') };
      try { return send(res, 200, await run(t[1], args)); } catch (e) { if (e.loading) return sendLoading(res, e.message); return send(res, 400, { error: e.message }); }
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) { return send(res, 500, { error: String(e.message || e) }); }
});
if (process.argv[1] && import.meta.url === new URL('file://' + process.argv[1]).href) {
  server.listen(PORT, () => console.log('kanz-ai on ' + PORT)); data().catch(() => {}); loading && loading.then(() => console.log('data loaded (core)'), (e) => console.error('load failed', e.message));
}
