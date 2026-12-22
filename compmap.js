/* Rent comp map: one deal's comps on an interactive map, opened from the map picture on the proforma's COMPS tab.

     /compmap?f=<Drive id of the deal's "3. Comps" folder>

   Reads two files from that folder, with the viewer's OWN read-only Drive access:
     1. newest "* Map KML*.kml" (else any .kml)-> pins, categories, order (required)
     2. newest "*rent comps results*.json"  -> website, vacancy, average rent, score (optional)
   Nothing about a deal is stored in this public repo or sent anywhere. Everything read from Drive is written to the
   page as text, never as HTML. Standalone: shares no code with the tracker. */
'use strict';
const API = 'https://www.googleapis.com';
const CLIENT_ID = '434286194253-gjfctl5vkdgvfk5vve9r272o7mr2n82q.apps.googleusercontent.com';   // SHIR applets, Internal
const SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const TOK = 'compmap_token_v1', BASE = 'compmap_base_v1';
const CATS = {
  subject:      { label: 'Subject',      color: '#1d4fbf' },
  direct:       { label: 'Direct',       color: '#3b7be0' },
  aspirational: { label: 'Aspirational', color: '#1e8e4e' },
  inferior:     { label: 'Inferior',     color: '#d13b32' },
};
const $ = id => document.getElementById(id);
const folderId = new URLSearchParams(location.search).get('f') || '';

function el(tag, props, ...kids) {
  const e = Object.assign(document.createElement(tag), props || {});
  kids.forEach(k => k != null && e.append(k));
  return e;
}
function gate(msg, button) {
  $('app').hidden = true; $('gate').hidden = false;
  $('msg').textContent = msg;
  $('go').hidden = !button;
  if (button) $('go').textContent = button;
}

// ------------------------------------------------------------------ sign-in
function token() {
  try { const t = JSON.parse(localStorage.getItem(TOK)); return t && t.exp > Date.now() ? t.tok : null; }
  catch (e) { return null; }
}
let gis = null, pick = false;
function loadGis() {
  return gis || (gis = new Promise((ok, no) => {
    const s = el('script', { src: 'https://accounts.google.com/gsi/client', onload: ok,
      onerror: () => { gis = null; no(new Error('Google sign-in could not load.')); } });
    document.head.append(s);
  }));
}
/* The popup must open from the click itself, so the library is loaded before the button is shown. */
function signIn() {
  const c = google.accounts.oauth2.initTokenClient({
    client_id: CLIENT_ID, scope: SCOPE,
    callback: r => {
      if (!r || !r.access_token) return gate('Google sign-in did not finish. Try again.', 'Open map with Google');
      localStorage.setItem(TOK, JSON.stringify({ tok: r.access_token, exp: Date.now() + (Number(r.expires_in || 3600) - 60) * 1000 }));
      start();
    },
    error_callback: e => gate(e && e.type === 'popup_failed_to_open'
      ? 'The browser blocked the Google sign-in window. Allow pop-ups for this site, then try again.'
      : 'Google sign-in was closed before it finished.', 'Open map with Google'),
  });
  c.requestAccessToken({ prompt: pick ? 'select_account' : '' });
}
async function askSignIn(msg, button) {
  gate('Loading…');
  try { await loadGis(); gate(msg, button || 'Open map with Google'); }
  catch (e) { gate(e.message + ' Check the connection and reload the page.'); }
}

// -------------------------------------------------------------------- Drive
async function drive(path) {
  const r = await fetch(API + '/drive/v3/' + path, { headers: { Authorization: 'Bearer ' + token() } });
  if (!r.ok) { const e = new Error('Google Drive returned error ' + r.status + '.'); e.status = r.status; throw e; }
  return r;
}
const ALL = 'supportsAllDrives=true';
async function findFiles() {
  await drive('files/' + folderId + '?fields=id&' + ALL);                      // 404 = wrong account or bad link
  const q = `'${folderId}' in parents and trashed=false and (name contains 'KML' or name contains 'results')`;
  const r = await drive('files?q=' + encodeURIComponent(q) + '&fields=files(id,name,modifiedTime)&orderBy=modifiedTime desc'
    + '&pageSize=200&includeItemsFromAllDrives=true&' + ALL);
  const files = (await r.json()).files || [];
  return { kml: files.find(f => /map kml.*\.kml$/i.test(f.name)) || files.find(f => /\.kml$/i.test(f.name)),   // older deals: "- Comp Map.kml"
           results: files.find(f => /rent comps results.*\.json$/i.test(f.name)) };
}
const media = async id => (await drive('files/' + id + '?alt=media&' + ALL)).text();

// ------------------------------------------------------------------ parsing
const tags = (n, t) => Array.from(n.getElementsByTagNameNS('*', t));
const text = (n, t) => { const e = tags(n, t)[0]; return e ? e.textContent.trim() : ''; };
/* The KML shapes on Drive differ (style ids, "(Direct)", "SUBJECT:", symbols); same rules as the tracker's map.js. */
function category(style, name) {
  const s = style.replace(/^#/, '').toLowerCase(), n = name.toLowerCase();
  for (const [p, c] of [['subj', 'subject'], ['asp', 'aspirational'], ['inf', 'inferior'], ['dir', 'direct']])
    if (s.startsWith(p)) return c;
  if (/\(subject\)|^subject\s*[:–-]|^s\s*[–-]\s|⭐/.test(n)) return 'subject';
  if (/\(aspirational\)|▲/.test(n)) return 'aspirational';
  if (/\(inferior\)|▼/.test(n)) return 'inferior';
  return 'direct';
}
const cleanName = s => s.replace(/^[⭐★●▲▼◯•\uFE0F]+\s*/u, '').replace(/^subject\s*[:–-]\s*/i, '').replace(/^s\s*[–-]\s+/i, '')
  .replace(/^\d+\s*[.)]\s+/, '').replace(/\s*\((subject|direct|aspirational|inferior)\)\s*$/i, '').trim();
const key = s => String(s || '').toLowerCase().replace(/&/g, 'and').replace(/\b(the|apartments?|apts?|homes)\b/g, '').replace(/[^a-z0-9]/g, '');
function parseKml(xml) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (tags(doc, 'parsererror').length) throw new Error('The Map KML file could not be read.');
  const pins = [], noPoint = [];
  tags(doc, 'Placemark').forEach(p => {
    const raw = text(p, 'name'), pt = tags(p, 'Point')[0];
    const [lon, lat] = (pt ? text(pt, 'coordinates') : '').split(/\s+/)[0].split(',').map(v => v === '' ? NaN : Number(v));
    const pin = { name: cleanName(raw), cat: category(text(p, 'styleUrl'), raw), lat, lon, facts: {} };
    // "<b>Year Built:</b> 1981<br/>" lines -> { 'year built': '1981' }. Parsed as an inert document, text only.
    const html = text(p, 'description').replace(/<br\s*\/?>/gi, '\n');
    (new DOMParser().parseFromString(html, 'text/html').body.textContent || '').split('\n').forEach(l => {
      const m = /^\s*([^:]{2,30}):\s*(.+?)\s*$/.exec(l); if (m) pin.facts[m[1].toLowerCase()] = m[2];
    });
    (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? pins : noPoint).push(pin);
  });
  return { pins, noPoint };
}
function addResults(pins, d) {
  const missing = [];
  (d.comps || []).forEach(c => {
    const pin = pins.find(p => p.cat !== 'subject' && key(p.name) === key(c.name));
    if (!pin) return missing.push(c.name);
    const v = k => { const f = (c.fields || {})[k]; return f && typeof f === 'object' ? f.value : null; };
    const mix = (Array.isArray(v('unit_mix')) ? v('unit_mix') : []).filter(u => Number(u.rent) > 0);
    const wt = mix.length && mix.every(u => Number(u.count) > 0);
    const n = mix.reduce((a, u) => a + (wt ? Number(u.count) : 1), 0);
    if (n) pin.avgRent = mix.reduce((a, u) => a + Number(u.rent) * (wt ? Number(u.count) : 1), 0) / n;
    pin.year = v('year_built'); pin.units = v('total_units'); pin.miles = v('distance_miles');
    pin.vacancy = v('vacancy_pct'); pin.address = v('full_address');
    pin.website = v('website'); pin.apartments = v('apartments_url');
    pin.score = c.score && c.score.value;
  });
  return missing;
}

// ------------------------------------------------------------------ drawing
const has = v => v != null && v !== '';
const num = v => has(v) && Number.isFinite(Number(v)) ? Number(v) : null;
function icon(p, n) {
  const c = CATS[p.cat].color, sub = p.cat === 'subject', w = sub ? 36 : 30, h = sub ? 46 : 39;
  return L.divIcon({ className: 'pin', iconSize: [w, h], iconAnchor: [w / 2, h], popupAnchor: [0, -h + 6], tooltipAnchor: [w / 2, -h / 2],
    html: `<svg width="${w}" height="${h}" viewBox="0 0 30 39" aria-hidden="true"><path d="M15 38C15 38 29 24 29 14.5A14 14 0 1 0 1 14.5C1 24 15 38 15 38Z" fill="${c}" stroke="#fff" stroke-width="1.5"/>`
      + (sub ? '<path d="M15 5.5l2.7 5.8 6.3.8-4.6 4.4 1.2 6.3L15 19.7l-5.6 3.1 1.2-6.3L6 12.1l6.3-.8z" fill="#fff"/>'
             : `<text x="15" y="19.5" text-anchor="middle" font-family="system-ui,sans-serif" font-size="14" font-weight="700" fill="#fff">${n}</text>`) + '</svg>' });
}
function link(label, url) {
  try { const u = new URL(url); if (/^https?:$/.test(u.protocol)) return el('a', { href: u.href, target: '_blank', rel: 'noopener noreferrer', textContent: label }); }
  catch (e) { /* not a link */ }
  return null;
}
function popup(p) {
  const f = p.facts, dl = el('dl');
  const add = (k, v) => has(v) && dl.append(el('dt', { textContent: k }), el('dd', { textContent: v }));
  const miles = num(p.miles), vac = num(p.vacancy), score = num(p.score);
  add('Year built', p.year || f['year built']);
  add('Units', has(p.units) ? Number(p.units).toLocaleString('en-US') : f.units);
  add('Distance', miles != null ? miles.toFixed(2) + ' mi' : f.distance);
  add('Average rent', p.avgRent ? '$' + Math.round(p.avgRent).toLocaleString('en-US') : null);
  add('Rent range', f['rent range']);
  add('Unit size', f['sf range'] ? f['sf range'] + ' SF' : null);
  add('Average $/SF', f['avg $/sf']);
  add('Vacancy', vac != null ? (vac <= 1 ? vac * 100 : vac).toFixed(1) + '%' : null);
  add('Comp score', score != null ? score.toFixed(1) : null);
  const addr = p.address || f.address || '', at = p.lat + ',' + p.lon;
  return el('div', { className: 'pop' }, el('h2', { textContent: p.name }),
    el('p', { textContent: CATS[p.cat].label + (addr ? ' · ' + addr : '') }), dl,
    el('nav', {}, link('Website', p.website), link('Apartments.com', p.apartments),
      link('Google Maps', 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(p.name + (addr ? ', ' + addr : ' ' + at))),
      link('Street View', 'https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=' + at)));
}
let map = null;
function draw(data, files) {
  $('gate').hidden = true; $('app').hidden = false;
  const { pins, noPoint, missing } = data, subj = pins.find(p => p.cat === 'subject');
  const name = subj ? subj.name : files.kml.name.replace(/[\s_-]*((rent\s*)?comps?\s*)?map( kml)?.*$/i, '');
  document.title = name + ' - Rent comp map';
  $('title').textContent = name;
  const comps = pins.filter(p => p !== subj).length;
  $('sub').textContent = comps + ' rent comp' + (comps === 1 ? '' : 's') + ' · map data from '
    + new Date(files.kml.modifiedTime).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  $('folder').href = 'https://drive.google.com/drive/folders/' + folderId;
  const lost = [...new Set([...noPoint.map(p => p.name), ...missing])];
  $('notice').hidden = !lost.length;
  $('notice').textContent = 'Not on the map: ' + lost.join(', ') + '. Re-run the comp map step to add ' + (lost.length === 1 ? 'it.' : 'them.');

  // Controls sit where pop-ups do not open; on a wide screen pop-ups also pan clear of them.
  const phone = matchMedia('(max-width:760px)').matches, corner = phone ? 'bottomright' : 'topright';
  if (map) map.remove();
  map = L.map('map', { zoomControl: false });
  L.control.zoom({ position: corner }).addTo(map);
  L.control.scale({ metric: false }).addTo(map);
  const esri = 'https://server.arcgisonline.com/ArcGIS/rest/services/';
  const bases = {
    Map: L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }),
    Satellite: L.layerGroup([
      L.tileLayer(esri + 'World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Imagery &copy; Esri, Maxar, Earthstar Geographics' }),
      L.tileLayer(esri + 'Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 }),
      L.tileLayer(esri + 'Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 })]),
  };
  (bases[localStorage.getItem(BASE)] || bases.Map).addTo(map);
  L.control.layers(bases, null, { collapsed: false, position: corner }).addTo(map);
  map.on('baselayerchange', e => localStorage.setItem(BASE, e.name));

  $('list').replaceChildren();
  let n = 0;
  pins.forEach(p => {
    const no = p === subj ? '' : ++n;
    const m = L.marker([p.lat, p.lon], { icon: icon(p, no), alt: p.name, zIndexOffset: p === subj ? 1000 : 0 }).addTo(map)
      .bindPopup(() => popup(p), { maxWidth: phone ? 270 : 300, minWidth: 220, autoPanPaddingTopLeft: [10, 10], autoPanPaddingBottomRight: [phone ? 10 : 115, 10] }).bindTooltip(el('span', { textContent: p.name }), { direction: 'right' });
    const holder = el('span'); holder.innerHTML = icon(p, no).options.html;      // our own markup, no Drive text in it
    holder.firstChild.setAttribute('width', 24); holder.firstChild.setAttribute('height', 31);
    const mi = num(p.miles), meta = [CATS[p.cat].label, mi != null ? mi.toFixed(2) + ' mi' : p.facts.distance,
      p.avgRent ? '$' + Math.round(p.avgRent).toLocaleString('en-US') + ' avg' : null].filter(Boolean).join(' · ');
    const b = el('button', { type: 'button', onclick: () => m.openPopup() }, holder,
      el('span', {}, el('strong', { textContent: p.name }), el('small', { textContent: meta })));
    m.on('popupopen', () => b.setAttribute('aria-current', 'true')).on('popupclose', () => b.removeAttribute('aria-current'));
    $('list').append(el('li', {}, b));
  });
  map.fitBounds(L.latLngBounds(pins.map(p => [p.lat, p.lon])), { padding: [50, 50], maxZoom: 16 });
}

// --------------------------------------------------------------------- run
async function start() {
  if (!/^[\w-]{10,80}$/.test(folderId)) return gate('This link is missing its deal folder. Open the map from the picture on the COMPS tab.');
  if (!token()) return askSignIn('Sign in with your company Google account to open this deal\'s map.');
  gate('Loading the comp map…');
  try {
    const files = await findFiles();
    if (!files.kml) return gate('This deal\'s 3. Comps folder has no Map KML file yet. Run the comp map step of the Rent Comps skill, then reload.');
    const [kml, res] = await Promise.all([media(files.kml.id), files.results ? media(files.results.id).then(JSON.parse).catch(() => null) : null]);
    const data = parseKml(kml);
    if (!data.pins.length) return gate('The Map KML file has no map positions in it. Re-run the comp map step of the Rent Comps skill.');
    data.missing = res ? addResults(data.pins, res) : [];
    draw(data, files);
  } catch (e) {
    if (e.status === 401) { localStorage.removeItem(TOK); return askSignIn('Your Google session expired. Sign in again to open the map.'); }
    if (e.status === 404 || e.status === 403) {
      localStorage.removeItem(TOK); pick = true;
      return askSignIn('This Google account cannot open the deal\'s 3. Comps folder. Use your company account, or ask for access to the folder.', 'Use another account');
    }
    gate((e.message || 'The map could not load.') + ' Reload the page to try again.');
  }
}
$('go').onclick = signIn;
start();
