/* ============================================================================
   Rent Comps Tracker — drive.js
   Google OAuth (GIS), Drive I/O, deal-folder linking, Drive-authoritative
   sync, the org-wide manifest, and shared-secret resolution.

   Drive is the source of truth; localStorage is a transient cache. Edits
   auto-push on a ~2s debounce; a 60s tick is a backstop plus the presence
   heartbeat. There is no manual Save — only "Re-sync from Drive" recovery.
   ========================================================================= */

'use strict';

// OAuth client is shared with the other SHIR applets (same Cloud project,
// consent screen = Internal, which covers all four company domains).
// NOTE: this origin must be added to the client's Authorized JavaScript
// origins before sign-in will work from rent-comps-tracker.pages.dev.
const GOOGLE_CLIENT_ID = '434286194253-gjfctl5vkdgvfk5vve9r272o7mr2n82q.apps.googleusercontent.com';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';

// This applet's OWN Drive folder (APPLETS/Rent Comps Tracker) doubles as the
// org sync folder — separate database from Capex Builder by construction.
const SYNC_FOLDER_ID   = '1BNTmunNrE-firtH-EbTa14VyOAhTeqN0';
const MANIFEST_FILENAME = 'rent_comps_manifest.json';
const CONFIG_FILENAME   = 'rent_comps_config.json';

const SYNC_INTERVAL_MS    = 60_000;
const HEARTBEAT_STALE_MS  = 2.5 * 60_000;
const AUTO_PUSH_DEBOUNCE_MS = 2_000;

// Per-deal dated backups of the property JSON, kept alongside the live file
// inside the deal's "3. Comps" folder. The live `rent_comps.json` is overwritten
// on every push, so without these the only history is Drive's own file versions.
const BACKUP_FOLDER = 'Backups';
const BACKUP_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;  // at most one write per 6 h
const BACKUP_KEEP = 40;                             // prune oldest beyond this

// Defence-in-depth mirror of the Workspace domains.
const ALLOWED_EMAIL_DOMAINS = [
  'shircapital.com',
  'pghnexus.com',
  'signaturenexus.com',
  'avasconstruction.com',
];

const DEAL_PIPELINE_FOLDERS = [
  { name: '0_Under Contract',                   id: '1IrPlaRICRzdqN7SmG_ShDkSnCP0g7tHL' },
  { name: '1_PIPELINE (MAIN)',                  id: '104S0wT09iDs3EWnZoWQrf7IWaw6zqsbd' },
  { name: '4_Brokered Pipeline',                id: '1_t3k60rmSWJY3aXYAMIgn6SjFRE1tg-R' },
  { name: '4_ExStay Conv (Brokered) Pipeline',  id: '1_IiLYMEtGMptdzS50hFXRFz9nK5JB7f9' },
  { name: '4_PROSPECTS (OFF Mkt)',              id: '1xCcCTPP2qLhUapPiQT1h2TQxnLL3nAdH' },
];

let CURRENT_USER = null;
let TOKEN_CLIENT = null;
let MANIFEST_CACHE = null;
let SYNC_INTERVAL_ID = null;
let HOME_INDEX_LOADING = false;
let _autoPushTimer = null;
let SHARED_CONFIG_CACHE = null;   // null = not fetched yet

try {
  const cached = localStorage.getItem(CURRENT_USER_KEY);
  if (cached) CURRENT_USER = JSON.parse(cached);
} catch (e) { /* ignore */ }

// ------------------------------------------------------------------- tokens
function getDriveToken() {
  const tok = localStorage.getItem(DRIVE_TOKEN_KEY);
  const exp = Number(localStorage.getItem(DRIVE_TOKEN_EXP_KEY) || 0);
  return tok && exp > Date.now() ? tok : null;
}
function setDriveToken(tok, expiresInSec) {
  localStorage.setItem(DRIVE_TOKEN_KEY, tok);
  localStorage.setItem(DRIVE_TOKEN_EXP_KEY, String(Date.now() + (expiresInSec - 60) * 1000));
}
function clearDriveToken() {
  localStorage.removeItem(DRIVE_TOKEN_KEY);
  localStorage.removeItem(DRIVE_TOKEN_EXP_KEY);
}
function driveConnected() { return !!getDriveToken(); }

function isAllowedEmail(email) {
  if (!email || email.indexOf('@') < 0) return false;
  return ALLOWED_EMAIL_DOMAINS.includes(email.split('@').pop().trim().toLowerCase());
}

function updateDriveStatus() {
  const s = $('#drive-status');
  if (!s) return;
  if (CURRENT_USER && driveConnected()) {
    s.textContent = 'Connected — ' + CURRENT_USER.email;
  } else if (driveConnected()) {
    s.textContent = 'Connected';
  } else {
    s.textContent = 'Not connected';
  }
  const b = $('#btn-drive-connect');
  if (b) b.textContent = driveConnected() ? 'Reconnect Google Drive' : 'Connect Google Drive';
}

function loadGis() {
  if (window.google && window.google.accounts && window.google.accounts.oauth2) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = resolve;
    s.onerror = () => reject(new Error('Could not load Google sign-in'));
    document.head.appendChild(s);
  });
}

async function ensureTokenClient() {
  await loadGis();
  if (TOKEN_CLIENT) return TOKEN_CLIENT;
  TOKEN_CLIENT = google.accounts.oauth2.initTokenClient({
    client_id: GOOGLE_CLIENT_ID,
    scope: DRIVE_SCOPE,
    callback: () => {},   // replaced per-request
  });
  return TOKEN_CLIENT;
}

/**
 * Ask GIS for an access token.
 *
 * ⚠️ GIS opens a popup, and a popup not triggered by a user gesture is blocked
 * by the browser. When that happens GIS logs "Failed to open popup window" and
 * — unless `error_callback` is wired — invokes NOTHING, so a bare promise here
 * would never settle. `boot()` awaits this, so an unsettled promise silently
 * skipped deep-link opening, reconcileFromDrive and startAutoSync on every load
 * with an expired token. Hence both the error_callback and the hard timeout.
 */
const TOKEN_REQUEST_TIMEOUT_MS = 30_000;

function requestToken(prompt) {
  return new Promise(async (resolve, reject) => {
    let settled = false;
    const done = (fn, arg) => { if (!settled) { settled = true; clearTimeout(timer); fn(arg); } };
    const timer = setTimeout(
      () => done(reject, new Error('Google sign-in did not respond (popup blocked?)')),
      TOKEN_REQUEST_TIMEOUT_MS
    );
    try {
      const client = await ensureTokenClient();
      client.callback = (resp) => {
        if (resp && resp.access_token) {
          setDriveToken(resp.access_token, Number(resp.expires_in || 3600));
          done(resolve, resp.access_token);
        } else {
          done(reject, new Error((resp && resp.error) || 'Authorization failed'));
        }
      };
      client.error_callback = (err) => {
        done(reject, new Error((err && (err.type || err.message)) || 'Sign-in was cancelled'));
      };
      client.requestAccessToken({ prompt: prompt || '' });
    } catch (e) { done(reject, e); }
  });
}

async function revokeDriveAccess() {
  const tok = localStorage.getItem(DRIVE_TOKEN_KEY);
  clearDriveToken();
  CURRENT_USER = null;
  localStorage.removeItem(CURRENT_USER_KEY);
  try {
    if (tok && window.google && google.accounts && google.accounts.oauth2) {
      google.accounts.oauth2.revoke(tok, () => {});
    }
  } catch (e) { /* best effort */ }
}

async function fetchCurrentUser() {
  const r = await driveFetch('/drive/v3/about?fields=user');
  const u = (r && r.user) || {};
  if (!isAllowedEmail(u.emailAddress)) {
    await revokeDriveAccess();
    const err = new Error('This app is limited to SHIR Capital accounts.');
    err.code = 'ACCESS_DENIED';
    throw err;
  }
  CURRENT_USER = { email: u.emailAddress, name: u.displayName, photoLink: u.photoLink };
  localStorage.setItem(CURRENT_USER_KEY, JSON.stringify(CURRENT_USER));
  return CURRENT_USER;
}

async function driveConnect(opts) {
  try {
    await requestToken(driveConnected() ? '' : 'consent');
    await fetchCurrentUser();
    localStorage.setItem(DRIVE_EVER_CONNECTED_KEY, '1');
    updateDriveStatus();
    SHARED_CONFIG_CACHE = null;
    if (!(opts && opts.quiet)) toast('Drive connected — ' + CURRENT_USER.email);
    if (typeof refreshHomeIndex === 'function') refreshHomeIndex();
    return true;
  } catch (e) {
    if (e && e.code === 'ACCESS_DENIED') {
      updateDriveStatus();
      alert(e.message);
    } else if (!(opts && opts.quiet)) {
      toast('Drive connect failed: ' + (e.message || e));
    }
    return false;
  }
}

/** Silent refresh on load if the user has connected before. */
async function driveSilentResume() {
  if (driveConnected()) { updateDriveStatus(); return true; }
  if (!localStorage.getItem(DRIVE_EVER_CONNECTED_KEY)) return false;
  try {
    await requestToken('');
    await fetchCurrentUser();
    updateDriveStatus();
    return true;
  } catch (e) {
    updateDriveStatus();
    return false;
  }
}

// ---------------------------------------------------------------- Drive I/O
async function driveRaw(path, init) {
  const tok = getDriveToken();
  if (!tok) throw new Error('Google Drive is not connected');
  const opts = Object.assign({}, init || {});
  opts.headers = Object.assign({ Authorization: 'Bearer ' + tok }, opts.headers || {});
  const res = await fetch('https://www.googleapis.com' + path, opts);
  if (res.status === 401) {
    clearDriveToken();
    throw new Error('Drive session expired — reconnect from the ☰ menu');
  }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).error.message; } catch (e) { detail = res.statusText; }
    throw new Error('Drive ' + res.status + ': ' + detail);
  }
  return res;
}

async function driveFetch(path, init) {
  const res = await driveRaw(path, init);
  const txt = await res.text();
  return txt ? JSON.parse(txt) : null;
}

const Q = encodeURIComponent;

/** List children matching a Drive query, paginated. */
async function driveList(q, fields) {
  const all = [];
  let pageToken = '';
  const f = fields || 'id,name,mimeType,modifiedTime,size';
  do {
    const path = '/drive/v3/files?q=' + Q(q)
      + '&fields=' + Q('nextPageToken,files(' + f + ')')
      + '&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true'
      + (pageToken ? '&pageToken=' + Q(pageToken) : '');
    const r = await driveFetch(path);
    (r.files || []).forEach(x => all.push(x));
    pageToken = r.nextPageToken || '';
  } while (pageToken);
  return all;
}

function listSubfolders(parentId) {
  return driveList(`'${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`, 'id,name');
}
function listFiles(parentId) {
  return driveList(`'${parentId}' in parents and trashed=false`, 'id,name,mimeType,modifiedTime,size');
}

/** Find a subfolder by name under parent, creating it if absent. */
/* Two concurrent callers (e.g. the auto-push debounce and a backup, right after
   linkDealFolder) can both list-then-create the same subfolder and leave a
   duplicate on Drive. Memoize the in-flight promise per parent+name so
   concurrent ensures share one create. */
const ENSURE_INFLIGHT = new Map();

async function driveEnsureSubfolder(parentId, name) {
  const key = parentId + '/' + name;
  if (ENSURE_INFLIGHT.has(key)) return ENSURE_INFLIGHT.get(key);
  const job = (async () => {
    const safe = name.replace(/'/g, "\\'");
    const hits = await driveList(
      `'${parentId}' in parents and name='${safe}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
      'id,name'
    );
    if (hits.length) return hits[0].id;
    const created = await driveFetch('/drive/v3/files?fields=id&supportsAllDrives=true', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        mimeType: 'application/vnd.google-apps.folder',
        parents: [parentId],
      }),
    });
    return created.id;
  })();
  ENSURE_INFLIGHT.set(key, job);
  try {
    return await job;
  } finally {
    ENSURE_INFLIGHT.delete(key);
  }
}

/**
 * Find a subfolder by name under parent WITHOUT creating it. Returns '' when
 * absent. driveEnsureSubfolder's read-only twin: a bulk pass over every deal
 * folder (⤓ Update All) must never leave a trail of empty "3. Comps /
 * Rent Comps Tracker" folders in deals that have never used this app.
 */
async function driveFindSubfolder(parentId, name) {
  const safe = String(name).replace(/'/g, "\\'");
  const hits = await driveList(
    `'${parentId}' in parents and name='${safe}' and mimeType='application/vnd.google-apps.folder' and trashed=false`,
    'id,name'
  );
  return hits.length ? hits[0].id : '';
}

async function driveGetMeta(fileId, fields) {
  return driveFetch('/drive/v3/files/' + fileId
    + '?fields=' + Q(fields || 'id,name,modifiedTime,size')
    + '&supportsAllDrives=true');
}

async function driveDownloadText(fileId) {
  const res = await driveRaw('/drive/v3/files/' + fileId + '?alt=media&supportsAllDrives=true');
  return res.text();
}
async function driveDownloadBuffer(fileId) {
  const res = await driveRaw('/drive/v3/files/' + fileId + '?alt=media&supportsAllDrives=true');
  return res.arrayBuffer();
}

/** Multipart create-or-update. Returns {id, modifiedTime}. */
async function driveUpload(parentId, name, mimeType, body, existingFileId) {
  const boundary = 'rcb' + Math.random().toString(36).slice(2);
  const meta = existingFileId ? { name } : { name, parents: [parentId] };
  const head = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`
    + JSON.stringify(meta)
    + `\r\n--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`;
  const tail = `\r\n--${boundary}--`;

  let payload;
  if (typeof body === 'string') {
    payload = new Blob([head, body, tail], { type: 'multipart/related; boundary=' + boundary });
  } else {
    payload = new Blob([head, body, tail], { type: 'multipart/related; boundary=' + boundary });
  }

  const path = '/upload/drive/v3/files' + (existingFileId ? '/' + existingFileId : '')
    + '?uploadType=multipart&fields=id,modifiedTime&supportsAllDrives=true';
  return driveFetch(path, {
    method: existingFileId ? 'PATCH' : 'POST',
    headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
    body: payload,
  });
}

function driveUploadJson(parentId, name, obj, existingFileId) {
  return driveUpload(parentId, name, 'application/json', JSON.stringify(obj, null, 2), existingFileId);
}
function driveUploadBinary(parentId, name, arrayBuffer, mimeType, existingFileId) {
  return driveUpload(parentId, name, mimeType || 'application/octet-stream',
    new Blob([arrayBuffer]), existingFileId);
}

// -------------------------------------------------- shared org-wide secrets
async function loadSharedConfig(force) {
  if (SHARED_CONFIG_CACHE && !force) return SHARED_CONFIG_CACHE;
  if (!driveConnected()) return {};
  try {
    const hits = await driveList(
      `'${SYNC_FOLDER_ID}' in parents and name='${CONFIG_FILENAME}' and trashed=false`, 'id,name');
    if (!hits.length) { SHARED_CONFIG_CACHE = {}; return SHARED_CONFIG_CACHE; }
    SHARED_CONFIG_CACHE = JSON.parse(await driveDownloadText(hits[0].id)) || {};
    SHARED_CONFIG_CACHE._fileId = hits[0].id;
  } catch (e) {
    console.warn('shared config load failed', e);
    SHARED_CONFIG_CACHE = {};
  }
  return SHARED_CONFIG_CACHE;
}

async function saveSharedConfigKey(key, value) {
  const cfg = await loadSharedConfig(true);
  const fileId = cfg._fileId;
  const out = Object.assign({}, cfg);
  delete out._fileId;
  out[key] = value;
  const r = await driveUploadJson(SYNC_FOLDER_ID, CONFIG_FILENAME, out, fileId);
  SHARED_CONFIG_CACHE = Object.assign(out, { _fileId: r.id });
  return r;
}

function getHelloDataKey() { return localStorage.getItem(HELLODATA_KEY_STORAGE) || ''; }
async function resolveHelloDataKey() {
  const personal = getHelloDataKey();
  if (personal) return personal;
  const cfg = await loadSharedConfig();
  return cfg.hellodata_api_key || '';
}

// ------------------------------------------------- deal-folder link + paths
/**
 * Search the 5 deal pipelines for a folder matching `name`.
 * Scores exact 100 / startsWith 85 / contains 70 / token-overlap <=60, with a
 * small boost when the city/state prefix also matches.
 */
async function findDealFolderCandidates(name, city, state) {
  const want = normalizeName(name);
  const wantTokens = want.split(' ').filter(Boolean);
  const cityTok = normalizeName(city);
  const stTok = normalizeName(state);
  const out = [];

  for (const pipe of DEAL_PIPELINE_FOLDERS) {
    let folders;
    try { folders = await listSubfolders(pipe.id); }
    catch (e) { console.warn('pipeline read failed', pipe.name, e); continue; }
    folders.forEach(f => {
      const got = normalizeName(f.name);
      let score = 0;
      if (got === want) score = 100;
      else if (got.startsWith(want) || want.startsWith(got)) score = 85;
      else if (got.includes(want) || want.includes(got)) score = 70;
      else {
        const gotTokens = got.split(' ').filter(Boolean);
        const hits = wantTokens.filter(t => t.length > 2 && gotTokens.includes(t)).length;
        if (hits) score = Math.min(60, Math.round((hits / Math.max(1, wantTokens.length)) * 60));
      }
      if (!score) return;
      if (cityTok && got.includes(cityTok)) score += 4;
      if (stTok && got.includes(' ' + stTok + ' ')) score += 2;
      out.push({ id: f.id, name: f.name, pipelineName: pipe.name, score });
    });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

function extractFolderId(input) {
  const s = String(input || '').trim();
  const m = s.match(/[-\w]{25,}/);
  return m ? m[0] : '';
}

/** Ensure <deal>/3. Comps/Rent Comps Tracker exists; cache both ids. */
async function ensureTrackerFolder(p) {
  if (!p.drive.folderId) throw new Error('No deal folder linked');
  if (!p.drive.compsFolderId) {
    p.drive.compsFolderId = await driveEnsureSubfolder(p.drive.folderId, COMPS_FOLDER);
  }
  if (!p.drive.trackerFolderId) {
    p.drive.trackerFolderId = await driveEnsureSubfolder(p.drive.compsFolderId, TRACKER_FOLDER);
  }
  return p.drive.trackerFolderId;
}

/* ------------------------------------------- one subject per deal folder
   (2026-11-25, part 10) Lila at Oakgate ended up as TWO subjects for ONE deal
   folder: a second subject could be linked to a folder another subject already
   used, and the two then overwrote each other's rent_comps.json. Every link
   path (folder search, link by URL, the silent auto-link, New Subject's
   search) goes through linkDealFolder, so the check lives there: if another
   subject already owns the folder, nothing is linked and the user is offered
   that subject instead. Nothing is ever merged automatically. */

/** Another subject that already uses this deal folder, or null. Looks at the
    org index (dealFolderId), this device's own subjects, and the folder's
    3. Comps / Rent Comps Tracker / rent_comps.json (its `id`). Find-only. */
async function findSubjectForFolder(p, folderId) {
  if (!folderId) return null;
  const selfId = p && p.id;
  const m = driveConnected() ? await fetchManifest(true) : null;
  const rows = (m && m.data && Array.isArray(m.data.properties)) ? m.data.properties : [];
  const row = rows.find(r => r && r.id && r.id !== selfId && r.dealFolderId === folderId);
  if (row) return { id: row.id, name: row.name || row.id, lastEditor: row.lastEditor || '',
    lastModified: row.lastModified || '', archived: !!row.archived, entry: row,
    local: STORE.properties[row.id] || null, how: 'index' };
  const loc = Object.values(STORE.properties || {}).find(x => x && x.id !== selfId
    && x.drive && x.drive.folderId === folderId);
  if (loc) return { id: loc.id, name: loc.name || loc.id, lastEditor: loc.lastEditor || '',
    lastModified: loc.updated || '', archived: !!loc.archived, entry: null, local: loc, how: 'device' };
  if (!driveConnected()) return null;
  try {
    const comps = await driveFindSubfolder(folderId, COMPS_FOLDER);
    if (!comps) return null;
    const tracker = await driveFindSubfolder(comps, TRACKER_FOLDER);
    if (!tracker) return null;
    const hits = await driveList(
      `'${tracker}' in parents and name='${STATE_FILENAME}' and trashed=false`, 'id,name,modifiedTime');
    if (!hits.length) return null;
    const d = JSON.parse(await driveDownloadText(hits[0].id));
    if (!d || !d.id || d.id === selfId) return null;
    return { id: d.id, name: d.name || d.id, lastEditor: d.lastEditor || '', lastModified: d.updated || '',
      archived: !!d.archived, local: STORE.properties[d.id] || null, how: 'file',
      entry: { id: d.id, name: d.name, dealFolderId: folderId, trackerFileId: hits[0].id } };
  } catch (e) {
    console.warn('findSubjectForFolder', e);
    return null;
  }
}

/** A subject with nothing in it worth keeping: never on Drive, no comps in any
    version, no unit mix, no leases. Only such a subject is dropped when the
    user opens the existing one instead. */
function subjectIsBlank(p) {
  if (!p) return true;
  if (p.drive && (p.drive.fileId || p.drive.lastPushed)) return false;
  if ((p.subjectUnitMix || []).length || (p.subjectLeases || []).length || (p.comps || []).length) return false;
  if (typeof versionsOf === 'function' && versionsOf(p.id).some(v => (v.comps || []).length)) return false;
  return true;
}

function describeDupSubject(dup) {
  return '"' + dup.name + '"'
    + (dup.archived ? ' (archived)' : '')
    + (dup.lastEditor ? ', last edited by ' + dup.lastEditor : '')
    + (dup.lastModified ? ' ' + relTime(dup.lastModified) : '');
}

/** Open the subject that already owns the folder; drop `p` if it is blank. */
async function openExistingSubject(p, dup) {
  const dropIt = p && STORE.properties[p.id] && subjectIsBlank(p);
  if (dropIt) {
    // Same order as the drawer's "Delete from this device": stop anything that
    // could re-upsert the index row BEFORE removing it.
    cancelAutoPush();
    stopAutoSync();
    if (typeof releaseVersionHeartbeat === 'function' && typeof CURRENT_VERSION !== 'undefined'
        && CURRENT_VERSION && CURRENT_VERSION.propertyId === p.id) releaseVersionHeartbeat(CURRENT_VERSION);
    delete STORE.properties[p.id];
    if (typeof dropLocalVersionsFor === 'function') dropLocalVersionsFor(p.id);
    if (STATE && STATE.id === p.id) STATE = null;
    saveStore();
    await removeManifestEntry(p.id);
  }
  hideSyncBar('dupsubject-conflict');
  const local = STORE.properties[dup.id];
  if (local) openProperty(local.id);
  else if (dup.entry) await openRemoteProperty(dup.entry);
  else toast('Could not find that subject');
  if (!STATE) { showHome(); setHash('#/'); return; }   // the open failed (it toasted why)
  if (STATE.id !== dup.id) return;
  toast(dropIt ? 'Opened the existing subject — the empty new one was removed from this device'
    : 'Opened the existing subject');
}

let DUP_SUBJECT_OFFER = null;   // { p, dup } behind the sync bar's "Open the existing subject"

/** Show the duplicate as a sync bar whose action opens the existing subject. */
function showDupSubjectBar(p, dup, why) {
  DUP_SUBJECT_OFFER = { p, dup };
  /* Shown over a conflict bar on purpose: two subjects on one folder is the
     cause of that conflict, and its "keep this device's version" would
     overwrite the other subject's file. The reason ends in "conflict" so the
     co-editor bar (syncTick) never covers it. */
  showSyncBar('⚠️ <b>' + esc(why) + '</b> ' + esc(describeDupSubject(dup))
    + ' already uses this deal folder. Two subjects on one folder overwrite each other\'s rent_comps.json.', {
    reason: 'dupsubject-conflict',
    actions: [
      { key: 'opendup', cls: 'primary', label: '↗ Open the existing subject',
        title: 'Opens the subject that already owns this folder' + (subjectIsBlank(p) ? '; this empty one is removed from this device' : '') },
    ],
  });
}

/**
 * Called by linkDealFolder before it links. Returns true when the link may go
 * ahead. When another subject owns the folder: interactive -> ask, and on OK
 * open that subject; silent (auto-link) -> a sync bar with the same offer.
 */
async function guardDealFolderLink(p, folderId, opts) {
  let dup = null;
  try { dup = await findSubjectForFolder(p, folderId); } catch (e) { dup = null; }
  if (!dup) return true;
  if (opts && opts.silent) { showDupSubjectBar(p, dup, 'Not linked:'); return false; }
  const blank = subjectIsBlank(p);
  const ok = confirm('This deal folder already belongs to another subject:\n\n'
    + describeDupSubject(dup) + '\n\n'
    + 'Two subjects on one folder overwrite each other\'s rent_comps.json, so this one was NOT linked.\n\n'
    + 'OK = open the existing subject'
    + (blank ? ' (this empty new subject is removed from this device)' : ' (this subject has data, so it stays on this device, unlinked)')
    + '\nCancel = stay here, unlinked');
  if (ok) await openExistingSubject(p, dup);
  return false;
}

/** On open: a linked subject whose folder another subject also claims. Uses
    the index (cheap, already fetched); pullFromDrive also checks the file's id. */
async function checkDuplicateSubjectOnOpen() {
  const p = STATE;
  if (!p || !p.drive.folderId || !driveConnected()) return;
  const m = await fetchManifest();
  if (!m || STATE !== p) return;
  const row = (m.data.properties || []).find(r => r && r.id && r.id !== p.id && r.dealFolderId === p.drive.folderId);
  if (!row) return;
  showDupSubjectBar(p, { id: row.id, name: row.name || row.id, lastEditor: row.lastEditor || '',
    lastModified: row.lastModified || '', archived: !!row.archived, entry: row,
    local: STORE.properties[row.id] || null, how: 'index' }, 'Duplicate subject:');
}

/* ------------------------------------- duplicate push block (part 10c)
   Owner, 2026-11-25: a subject flagged as a duplicate must not save over the
   other subject's file. Two subjects on one deal folder share exactly one
   file, 3. Comps / Rent Comps Tracker / rent_comps.json (version files carry
   their own propertyId and never collide). That file names its owner in its
   `id`. So before pushToDrive writes it: if the index has ANOTHER subject on
   this folder, or this subject was already seen as a duplicate (pullFromDrive),
   read the file's id; when it is another subject's, nothing is written and the
   duplicate bar says so. The subject that owns the file saves as usual; when
   the file does not exist yet, the first to write it owns it. Comps and market
   rents still save (their own version files); only the shared subject data
   (subject, unit mix, leases, family) waits on this device. */
const DUP_SUSPECT = new Set();            // subject ids seen as a duplicate this session
let DUP_OWNER_CACHE = null;               // { fileId, modifiedTime, ownerId, name, lastEditor, updated, archived }

/** The other subject that owns this folder's shared file, or null when `p` may write it. */
async function sharedFileOwnedByOther(p) {
  if (!p || !p.drive.folderId || !p.drive.fileId) return null;
  const m = MANIFEST_CACHE || await fetchManifest();
  const rows = (m && m.data && Array.isArray(m.data.properties)) ? m.data.properties : [];
  const others = rows.filter(r => r && r.id && r.id !== p.id && r.dealFolderId === p.drive.folderId);
  if (!others.length && !DUP_SUSPECT.has(p.id)) return null;
  let meta;
  try { meta = await driveGetMeta(p.drive.fileId, 'id,modifiedTime,trashed'); }
  catch (e) { return null; }              // gone: the write creates it again (first writer owns it)
  if (meta.trashed) return null;
  let c = DUP_OWNER_CACHE;
  if (!c || c.fileId !== p.drive.fileId || c.modifiedTime !== meta.modifiedTime) {
    const d = JSON.parse(await driveDownloadText(p.drive.fileId)) || {};
    c = DUP_OWNER_CACHE = { fileId: p.drive.fileId, modifiedTime: meta.modifiedTime, ownerId: d.id || '',
      name: d.name || d.id || '', lastEditor: d.lastEditor || '', updated: d.updated || '', archived: !!d.archived };
  }
  if (!c.ownerId || c.ownerId === p.id) return null;
  DUP_SUSPECT.add(p.id);
  const row = rows.find(r => r.id === c.ownerId);
  return { id: c.ownerId, name: (row && row.name) || c.name, lastEditor: (row && row.lastEditor) || c.lastEditor,
    lastModified: (row && row.lastModified) || c.updated, archived: row ? !!row.archived : c.archived,
    local: STORE.properties[c.ownerId] || null, how: 'file',
    entry: row || { id: c.ownerId, name: c.name, dealFolderId: p.drive.folderId, trackerFileId: p.drive.fileId } };
}

async function linkDealFolder(p, folderId, folderName, pipelineName, opts) {
  if (!(opts && opts.allowDuplicate) && !(await guardDealFolderLink(p, folderId, opts))) return null;
  p.drive.folderId = folderId;
  p.drive.folderName = folderName || '';
  p.drive.pipelineName = pipelineName || '';
  p.drive.compsFolderId = '';
  p.drive.trackerFolderId = '';
  p.drive.fileId = '';
  if (!folderName) {
    try {
      const meta = await driveGetMeta(folderId, 'id,name');
      p.drive.folderName = meta.name;
    } catch (e) { /* leave blank */ }
  }
  saveState();
  await ensureTrackerFolder(p);
  saveState();
  return p.drive.folderName;
}

// ------------------------------------------------------------- push / pull
/** The FULL record (shared + the open version's comps): backups and exports.
    The shared Drive file is sharedPayload() (versions.js). */
function serializeProperty(p) {
  const out = JSON.parse(JSON.stringify(p));
  out._app = 'rent-comps-tracker';
  out._schemaVersion = STORE_VERSION;
  return out;
}

let PUSH_IN_FLIGHT = false;

async function pushToDrive(opts) {
  const silent = !!(opts && opts.silent);
  if (!STATE) return false;
  // A deleted property must never be resurrected by a late push, even if this
  // call was already queued when the delete happened.
  if (!STORE.properties[STATE.id]) return false;
  if (!driveConnected()) { if (!silent) toast('Connect Google Drive first'); return false; }
  if (!STATE.drive.folderId) { if (!silent) toast('Link a Drive deal folder first'); return false; }
  if (PUSH_IN_FLIGHT) return false;

  PUSH_IN_FLIGHT = true;
  try {
    const folder = await ensureTrackerFolder(STATE);

    /* Versions (2026-11-24): the open version's file goes FIRST — the shared
       file is written without the comps, so they must already be on Drive. A
       subject still in the pre-versions shape is split here (migrateLegacyVersion);
       until that succeeds the shared file is not touched. */
    const V = (typeof CURRENT_VERSION !== 'undefined' && CURRENT_VERSION && CURRENT_VERSION.propertyId === STATE.id) ? CURRENT_VERSION : null;
    let versionOk = true, versionWrote = false;
    if (V) {
      if (V._legacySplit) versionOk = await migrateLegacyVersion(STATE, CURRENT_VERSION);
      else if (versionIsDirty(V) || (!silent && !V.provisional && !V._stub)) {
        const vr = await pushVersionToDrive(V, { silent });
        if (vr === 'conflict') {
          versionOk = false;
          showSyncBar('⚠️ <b>Drive has a newer copy of version “' + esc(V.label) + '”</b>, and this device has unsynced edits to it. One of the two has to win.', {
            reason: 'vconflict',
            actions: [
              { key: 'vpull', cls: 'primary', label: '↓ Take the Drive version', title: "Loads Drive's copy of this version (this device's copy goes to Backups first)" },
              { key: 'vpush', cls: 'danger', label: '↑ Keep this device’s version', title: 'Overwrites the newer Drive copy of this version' },
            ],
          });
        } else if (vr === false) versionOk = false;
        else if (vr === true) versionWrote = true;
      }
    }
    const sharedDirty = !STATE.drive.fileId || !STATE.drive.lastPushed
      || String(STATE.updated || '') > String(STATE.drive.lastPushed) || !!STATE.drive.sharedNeedsRewrite || !silent;
    if (!sharedDirty || (V && V._legacySplit)) {
      if (versionWrote) { saveStore(); await upsertManifestEntry(STATE); }
      if (!silent && versionOk) toast('Saved to Drive');
      updateSyncStatus();
      return versionOk;
    }

    // Locate the remote file if we do not have its id cached.
    if (!STATE.drive.fileId) {
      const hits = await driveList(
        `'${folder}' in parents and name='${STATE_FILENAME}' and trashed=false`, 'id,name,modifiedTime');
      if (hits.length) STATE.drive.fileId = hits[0].id;
    }

    // Never auto-clobber a newer remote copy on a silent push.
    if (silent && STATE.drive.fileId) {
      try {
        const meta = await driveGetMeta(STATE.drive.fileId, 'id,modifiedTime');
        const known = STATE.drive.remoteModifiedTime;
        if (known && meta.modifiedTime > known) {
          console.warn('silent push skipped — remote is newer');
          return false;
        }
      } catch (e) { /* fall through and write */ }
    }

    /* Part 10c: never write another subject's shared file (see sharedFileOwnedByOther). */
    const owner = await sharedFileOwnedByOther(STATE);
    if (owner) {
      showDupSubjectBar(STATE, owner, 'Not saved to Drive:');
      if (versionWrote) await upsertManifestEntry(STATE);
      if (!silent) toast('Not saved: this deal folder\'s file belongs to "' + owner.name + '"'
        + (versionOk && V ? ' (the comps of version "' + V.label + '" did save)' : ''), 6000);
      updateSyncStatus();
      return false;
    }

    const r = await driveUploadJson(folder, STATE_FILENAME,
      typeof sharedPayload === 'function' ? sharedPayload(STATE) : serializeProperty(STATE), STATE.drive.fileId);
    STATE.drive.fileId = r.id;
    STATE.drive.sharedNeedsRewrite = false;
    STATE.drive.lastPushed = nowISO();
    STATE.drive.remoteModifiedTime = r.modifiedTime || nowISO();
    saveStore();
    await upsertManifestEntry(STATE);
    // Dated backup, throttled. Never allowed to fail the save.
    try { await writeBackup(STATE, { force: !silent && !!(opts && opts.forceBackup) }); }
    catch (e) { console.warn('backup skipped', e); }
    if (!silent) toast(versionOk ? 'Saved to Drive' : 'Subject saved to Drive; the version did not save — see the bar above');
    updateSyncStatus();
    return versionOk;
  } catch (e) {
    console.error('pushToDrive', e);
    if (!silent) toast('Save failed: ' + (e.message || e));
    return false;
  } finally {
    PUSH_IN_FLIGHT = false;
  }
}

/**
 * Write a dated backup of the property JSON into
 *   <deal>/3. Comps/Rent Comps Tracker/Backups/rent_comps_<slug>_<YYYY-MM-DD>.json
 *
 * One file per calendar day per property: repeat pushes on the same day update
 * that day's file rather than piling up hundreds of copies (auto-push fires on a
 * 2 s debounce, so anything per-push would be unusable). Writes are additionally
 * throttled to BACKUP_MIN_INTERVAL_MS so a long editing session does not
 * re-upload constantly, and the folder is pruned to BACKUP_KEEP newest files.
 *
 * Returns true if a file was written. Callers must treat failure as non-fatal —
 * a backup problem must never stop the live save from succeeding.
 */
async function writeBackup(p, opts) {
  const force = !!(opts && opts.force);
  if (!p || !driveConnected() || !p.drive.folderId) return false;

  const today = todayISO();
  const last = p.drive.lastBackupAt;
  if (!force && last) {
    const sameDay = String(last).slice(0, 10) === today;
    const fresh = (Date.now() - new Date(last).getTime()) < BACKUP_MIN_INTERVAL_MS;
    if (sameDay && fresh) return false;
  }

  await ensureTrackerFolder(p);
  const folder = await driveEnsureSubfolder(p.drive.trackerFolderId, BACKUP_FOLDER);
  p.drive.backupFolderId = folder;

  /* One per VERSION per day (2026-11-24): the backup is the full record, so it
     carries the open version's comps and is named for it. */
  const vl = (typeof CURRENT_VERSION !== 'undefined' && CURRENT_VERSION && CURRENT_VERSION.propertyId === p.id)
    ? '_' + String(CURRENT_VERSION.label || '').replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '') : '';
  const name = `rent_comps_${propertySlug(p)}${vl}_${today}.json`;
  const safe = name.replace(/'/g, "\\'");
  const hits = await driveList(
    `'${folder}' in parents and name='${safe}' and trashed=false`, 'id,name');
  await driveUploadJson(folder, name, serializeProperty(p), hits.length ? hits[0].id : undefined);

  p.drive.lastBackupAt = nowISO();
  saveStore();

  await pruneBackups(folder);
  return true;
}

/** Keep the newest BACKUP_KEEP dated backups; trash the rest. */
async function pruneBackups(folderId) {
  try {
    const files = await driveList(
      `'${folderId}' in parents and trashed=false`, 'id,name,modifiedTime');
    if (files.length <= BACKUP_KEEP) return;
    // Newest first by Drive's own time: with one file per version per day the
    // names no longer sort chronologically.
    files.sort((a, b) => String(b.modifiedTime || '').localeCompare(String(a.modifiedTime || '')));
    for (const f of files.slice(BACKUP_KEEP)) {
      await driveRaw('/drive/v3/files/' + f.id + '?supportsAllDrives=true', { method: 'DELETE' });
    }
  } catch (e) {
    console.warn('pruneBackups', e);
  }
}

function scheduleAutoPush() {
  if (!STATE || !STATE.drive.folderId || !driveConnected()) return;
  clearTimeout(_autoPushTimer);
  _autoPushTimer = setTimeout(() => { pushToDrive({ silent: true }); }, AUTO_PUSH_DEBOUNCE_MS);
}

/**
 * Drop any pending debounced push.
 *
 * Must be called before deleting a property. Otherwise an in-flight
 * `scheduleAutoPush` timer fires during `removeManifestEntry`'s awaits and
 * re-upserts the entry it just removed — the property reappears on the home
 * screen as a remote `☁` card seconds after being deleted. Caught by the live
 * sync test on 2026-08-03.
 */
function cancelAutoPush() {
  clearTimeout(_autoPushTimer);
  _autoPushTimer = null;
}

function deviceIsDirty() {
  if (!STATE) return false;
  if (typeof CURRENT_VERSION !== 'undefined' && CURRENT_VERSION && CURRENT_VERSION.propertyId === STATE.id
      && (CURRENT_VERSION._legacySplit || versionIsDirty(CURRENT_VERSION))) return true;
  const pushed = STATE.drive.lastPushed;
  if (!pushed) return true;
  return String(STATE.updated || '') > String(pushed);
}

async function pullFromDrive(opts) {
  const silent = !!(opts && opts.silent);
  if (!STATE) return false;
  if (!driveConnected()) { if (!silent) toast('Connect Google Drive first'); return false; }
  if (!STATE.drive.folderId) { if (!silent) toast('No Drive deal folder linked'); return false; }

  /* `confirmed` is for callers that have already asked, with a better question
     than this one can ask. The sync bar's "Take the Drive version" explains that
     a dated backup is written first; prompting again here would just be a second
     dialog saying less. Everything else still gets the guard. */
  if (!silent && !(opts && opts.confirmed) && deviceIsDirty()) {
    const ok = confirm('This device has edits that have not reached Drive yet.\n\n'
      + 'Re-syncing will REPLACE them with the Drive copy. Continue?');
    if (!ok) return false;
  }

  try {
    const folder = await ensureTrackerFolder(STATE);
    let fileId = STATE.drive.fileId;
    if (!fileId) {
      const hits = await driveList(
        `'${folder}' in parents and name='${STATE_FILENAME}' and trashed=false`, 'id,name,modifiedTime');
      if (!hits.length) { if (!silent) toast('Nothing on Drive for this property yet'); return false; }
      fileId = hits[0].id;
    }
    const txt = await driveDownloadText(fileId);
    const remote = JSON.parse(txt);
    const meta = await driveGetMeta(fileId, 'id,modifiedTime');
    /* Part 10: the folder's shared file belongs to a DIFFERENT subject id —
       how a duplicate subject shows up on a device that is already linked.
       Flag it; the pull itself still goes ahead as before (no auto-merge). */
    if (remote && remote.id && remote.id !== STATE.id) {
      DUP_SUSPECT.add(STATE.id);
      const other = { id: remote.id, name: remote.name || remote.id, lastEditor: remote.lastEditor || '',
        lastModified: remote.updated || '', archived: !!remote.archived, local: STORE.properties[remote.id] || null,
        how: 'file', entry: { id: remote.id, name: remote.name, dealFolderId: STATE.drive.folderId, trackerFileId: fileId } };
      setTimeout(() => { if (STATE) showDupSubjectBar(STATE, other, 'Duplicate subject:'); }, 0);
    }

    // Keep our local id + Drive pointers; adopt everything else.
    const localId = STATE.id;
    const keepDrive = Object.assign({}, STATE.drive, {
      fileId,
      lastPulled: nowISO(),
      remoteModifiedTime: meta.modifiedTime,
      lastPushed: meta.modifiedTime,
    });
    const merged = hydrateProperty(Object.assign({}, remote, { id: localId, drive: keepDrive }));
    /* Versions: the shared file carries no comps — keep the open version's. */
    if (typeof CURRENT_VERSION !== 'undefined' && CURRENT_VERSION && CURRENT_VERSION.propertyId === localId) {
      if (STATE && STATE._versioned) merged._versioned = 1;
      composeVersion(merged, CURRENT_VERSION);
    }
    STORE.properties[localId] = merged;
    STATE = merged;
    saveStore();
    if (!silent) toast('Re-synced from Drive');
    if (typeof renderCurrentPhase === 'function') renderCurrentPhase();
    updateSyncStatus();
    return true;
  } catch (e) {
    console.error('pullFromDrive', e);
    if (!silent) toast('Re-sync failed: ' + (e.message || e));
    return false;
  }
}

/**
 * On open: if the device has no unsynced edits and Drive holds a newer copy,
 * adopt Drive silently. Drive wins.
 */
async function reconcileFromDrive() {
  if (!STATE || !driveConnected() || !STATE.drive.folderId) return;
  try {
    let fileId = STATE.drive.fileId;
    if (!fileId) {
      const folder = await ensureTrackerFolder(STATE);
      const hits = await driveList(
        `'${folder}' in parents and name='${STATE_FILENAME}' and trashed=false`, 'id,name,modifiedTime');
      if (!hits.length) return;
      fileId = hits[0].id;
      STATE.drive.fileId = fileId;
    }
    const meta = await driveGetMeta(fileId, 'id,modifiedTime');
    const known = STATE.drive.remoteModifiedTime;
    const remoteIsNewer = !known || meta.modifiedTime > known;
    if (remoteIsNewer && !deviceIsDirty()) {
      await pullFromDrive({ silent: true });
      toast('Loaded the latest copy from Drive');
    } else if (remoteIsNewer && deviceIsDirty()) {
      /* A real fork: two devices edited the same subject. Both directions lose
         something, so the bar offers both and says which. */
      showSyncBar('⚠️ <b>Drive has a newer copy</b> of this property, and this device '
        + 'has unsynced edits. One of the two has to win.', {
        reason: 'conflict',
        actions: [
          { key: 'pull', cls: 'primary', label: '↓ Take the Drive version',
            title: "Backs up this device's copy to the Backups folder first, then loads Drive's" },
          { key: 'push', cls: 'danger', label: '↑ Keep this device’s version',
            title: "Overwrites the newer copy on Drive with what is on this device" },
        ],
      });
    }
  } catch (e) {
    console.warn('reconcileFromDrive', e);
  }
}

function updateSyncStatus() {
  const s = $('#sync-status');
  if (!s || !STATE) return;
  if (!STATE.drive.folderId) { s.textContent = 'No Drive folder linked.'; return; }
  s.textContent = 'Last saved to Drive ' + relTime(STATE.drive.lastPushed)
    + (deviceIsDirty() ? (DUP_SUSPECT.has(STATE.id) ? ' · subject edits NOT saved (duplicate subject)' : ' · unsynced edits pending') : '')
    + ' · last backup ' + relTime(STATE.drive.lastBackupAt);
}

/* ---------------------------------------------------------------- sync bar
   The bar used to end with "Use ☰ → Re-sync from Drive", which is the app
   telling you the answer and making you go find it. It is now the control:
   click it and it offers the ways out of whatever state it is reporting.

   `reason` is not decoration. syncTick() runs every SYNC_INTERVAL_MS and used to
   call hideSyncBar() unconditionally whenever nobody else was editing — which
   silently wiped the conflict bar about a minute after it appeared, warning and
   all. Now only the owner of a notice may clear it: syncTick clears 'coeditor',
   and a bare hideSyncBar() (leaving the property) still clears anything. */
let SYNC_BAR = null;        // { reason, msg, actions } | null
let SYNC_BAR_OPEN = false;  // are the action buttons showing?

function showSyncBar(html, opts) {
  const bar = $('#sync-bar');
  if (!bar) return;
  const o = opts || {};
  const reason = o.reason || 'info';
  /* Re-showing the SAME notice must not slam the menu shut under the user's
     cursor — syncTick re-asserts the co-editor bar every minute. */
  if (!SYNC_BAR || SYNC_BAR.reason !== reason) SYNC_BAR_OPEN = false;
  SYNC_BAR = { reason, msg: html, actions: o.actions || [] };
  renderSyncBar();
  bar.classList.remove('hidden');
}

function hideSyncBar(reason) {
  if (reason && SYNC_BAR && SYNC_BAR.reason !== reason) return;
  SYNC_BAR = null;
  SYNC_BAR_OPEN = false;
  const bar = $('#sync-bar');
  if (bar) { bar.innerHTML = ''; bar.classList.add('hidden'); }
}

function renderSyncBar() {
  const bar = $('#sync-bar');
  if (!bar || !SYNC_BAR) return;
  const acts = SYNC_BAR.actions;
  /* Built from the app's existing .btn / .btn-row classes rather than new ones:
     .btn-row already scrolls sideways on a narrow phone instead of wrapping. */
  const buttons = acts.length && SYNC_BAR_OPEN
    ? '<div class="btn-row" style="margin-top:6px">'
      + acts.map(a => '<button type="button" class="btn small' + (a.cls ? ' ' + a.cls : '')
          + '" data-syncact="' + esc(a.key) + '"'
          + (a.title ? ' title="' + esc(a.title) + '"' : '') + '>' + a.label + '</button>').join('')
      + '<button type="button" class="btn small" data-syncact="dismiss"'
      + ' title="Hide this until the next check">Dismiss</button>'
      + '</div>'
    : '';
  const more = acts.length
    ? ' <span style="text-decoration:underline;cursor:pointer;white-space:nowrap">'
      + (SYNC_BAR_OPEN ? '▾ hide options' : '▸ how do I fix this?') + '</span>'
    : '';
  bar.innerHTML = SYNC_BAR.msg + more + buttons;
  bar.style.cursor = acts.length ? 'pointer' : '';
  bar.onclick = onSyncBarClick;
}

/** Anywhere on the bar toggles the options; a button runs its action. */
function onSyncBarClick(ev) {
  if (!SYNC_BAR) return;
  const btn = ev.target.closest('[data-syncact]');
  if (!btn) {
    if (!SYNC_BAR.actions.length) return;
    SYNC_BAR_OPEN = !SYNC_BAR_OPEN;
    renderSyncBar();
    return;
  }
  ev.stopPropagation();
  runSyncAction(btn.getAttribute('data-syncact'));
}

async function runSyncAction(key) {
  if (key === 'dismiss') { hideSyncBar(); return; }
  if (!STATE) { hideSyncBar(); return; }

  if (key === 'recheck') {
    toast('Checking Drive…');
    await syncTick();
    if (SYNC_BAR) toast('Still out of sync');
    return;
  }

  if (key === 'pull') {
    if (!confirm('Take the Drive version of "' + STATE.name + '"?\n\n'
      + "This device's unsynced edits are replaced. A dated backup of this "
      + 'device\'s copy is written to 3. Comps / Rent Comps Tracker / Backups '
      + 'first, so nothing is unrecoverable.')) return;
    /* Backup BEFORE the pull, because after it the local edits are gone.
       ⚠️ writeBackup keeps one file per calendar day, so if a backup already
       ran today this replaces today's file — still the safer order, and the
       only copy that matters here is the one about to be discarded. */
    try {
      await writeBackup(STATE, { force: true });
    } catch (e) {
      if (!confirm('The backup failed (' + (e.message || e) + ').\n\n'
        + "Take the Drive version anyway? This device's edits would be lost.")) return;
    }
    const okPull = await pullFromDrive({ confirmed: true });
    if (okPull) { hideSyncBar(); toast('Now on the Drive version'); }
    return;
  }

  if (key === 'opendup') {
    const o = DUP_SUBJECT_OFFER;
    if (!o) { hideSyncBar(); return; }
    const blank = subjectIsBlank(o.p);
    if (!confirm('Open ' + describeDupSubject(o.dup) + '?\n\n'
      + (blank ? 'This empty subject is removed from this device.'
        : 'This subject has data, so it stays on this device. Nothing is merged — copy across what you need, then remove the one you do not want.'))) return;
    DUP_SUBJECT_OFFER = null;
    await openExistingSubject(o.p, o.dup);
    return;
  }

  if (key === 'vpull' || key === 'vpush') {
    const V = typeof CURRENT_VERSION !== 'undefined' ? CURRENT_VERSION : null;
    if (!V) { hideSyncBar(); return; }
    if (key === 'vpull') {
      if (!confirm('Take the Drive copy of version "' + V.label + '"?\n\nThis device\'s unsynced edits to it are replaced (a dated backup is written first).')) return;
      try { await writeBackup(STATE, { force: true }); } catch (e) { if (!confirm('The backup failed. Take the Drive copy anyway?')) return; }
      if (await pullVersionFromDrive(V, { silent: true })) { hideSyncBar(); toast('Now on the Drive copy of "' + V.label + '"'); }
    } else {
      if (!confirm('Keep this device\'s copy of version "' + V.label + '"?\n\nThe NEWER copy on Drive is overwritten.')) return;
      if ((await pushVersionToDrive(V, { force: true })) === true) { hideSyncBar(); toast('Drive now has this device’s copy of "' + V.label + '"'); }
    }
    return;
  }

  if (key === 'push') {
    if (!confirm('Keep this device\'s version of "' + STATE.name + '"?\n\n'
      + 'The NEWER copy on Drive is overwritten — whoever made those edits loses '
      + 'them. Their work stays in the Backups folder only if it was backed up.')) return;
    /* Deliberately NOT silent: pushToDrive only refuses to clobber a newer
       remote on a silent push, and overwriting is exactly what was asked for. */
    const okPush = await pushToDrive();
    if (okPush) { hideSyncBar(); toast('Drive now has this device’s version'); }
    return;
  }
}

// ----------------------------------------------------------------- manifest
async function fetchManifest(force) {
  if (!driveConnected()) return null;
  if (MANIFEST_CACHE && !force) return MANIFEST_CACHE;
  try {
    let fileId = localStorage.getItem(MANIFEST_FILE_ID_KEY) || '';
    if (!fileId) {
      const hits = await driveList(
        `'${SYNC_FOLDER_ID}' in parents and name='${MANIFEST_FILENAME}' and trashed=false`, 'id,name');
      if (hits.length) {
        fileId = hits[0].id;
        localStorage.setItem(MANIFEST_FILE_ID_KEY, fileId);
      }
    }
    // `fetchedAt` drives the home header's "📋 Index · 2m ago" stamp, so it is
    // when THIS DEVICE last read the file — not data.updatedAt, which is when
    // someone last wrote it. The two answer different questions.
    if (!fileId) { MANIFEST_CACHE = { fileId: '', data: { properties: [] }, fetchedAt: nowISO() }; return MANIFEST_CACHE; }
    const data = JSON.parse(await driveDownloadText(fileId)) || {};
    if (!Array.isArray(data.properties)) data.properties = [];
    MANIFEST_CACHE = { fileId, data, fetchedAt: nowISO() };
    return MANIFEST_CACHE;
  } catch (e) {
    console.warn('fetchManifest', e);
    return MANIFEST_CACHE;
  }
}

/* ⚠️ Deliberately does NOT carry `archived`. Every sync tick upserts this entry,
   so including the local flag would let a device with a stale copy silently
   un-archive something a teammate archived minutes ago. Archiving goes through
   setManifestArchived(), which read-modify-writes just that one field. */
function manifestEntryFor(p) {
  const rents = marketRentTableSafe();
  return {
    id: p.id,
    name: p.name,
    slug: propertySlug(p),
    dealFolderId: p.drive.folderId || '',
    dealFolderName: p.drive.folderName || '',
    pipelineName: p.drive.pipelineName || '',
    trackerFileId: p.drive.fileId || '',
    /* Which proforma template this deal is on (2026-09-16). In the manifest so
       the home list and any org-wide reader can see it without opening the
       record; the record itself stays the source of truth. Pre-existing entries
       have no `family` and normFamily() reads absent as MF, which is what those
       deals were captured against. */
    family: familyOf(p),
    lastModified: p.updated,
    lastEditor: p.lastEditor || (CURRENT_USER && CURRENT_USER.email) || '',
    currentEditor: (CURRENT_USER && CURRENT_USER.email) || '',
    currentEditorHeartbeatAt: nowISO(),
    compCount: (p.comps || []).length,
    versionCount: typeof versionCountFor === 'function' ? Math.max(1, versionCountFor(p.id)) : 1,
    directCompCount: (p.comps || []).filter(c => c.category === 'direct').length,
    subjectUnitTypes: (p.subjectUnitMix || []).length,
    bucketsPriced: rents.filter(r => r.effective > 0).length,
  };
}

/** marketRentTable() needs STATE; guard so manifest writes never throw. */
function marketRentTableSafe() {
  try { return marketRentTable(); } catch (e) { return []; }
}

async function upsertManifestEntry(p) {
  if (!driveConnected()) return;
  try {
    const m = await fetchManifest(true);
    if (!m) return;
    const entry = manifestEntryFor(p);
    const list = m.data.properties;
    const i = list.findIndex(x => x.id === entry.id);
    if (i >= 0) list[i] = Object.assign({}, list[i], entry);
    else list.push(entry);
    if (typeof CURRENT_VERSION !== 'undefined' && CURRENT_VERSION && CURRENT_VERSION.propertyId === p.id
        && STATE && STATE.id === p.id) upsertVersionRowInto(m.data, CURRENT_VERSION, true);
    m.data.updatedAt = nowISO();
    const r = await driveUploadJson(SYNC_FOLDER_ID, MANIFEST_FILENAME, m.data, m.fileId || undefined);
    m.fileId = r.id;
    localStorage.setItem(MANIFEST_FILE_ID_KEY, r.id);
  } catch (e) {
    console.warn('upsertManifestEntry', e);
  }
}

async function removeManifestEntry(id) {
  if (!driveConnected()) return;
  try {
    const m = await fetchManifest(true);
    if (!m || !m.fileId) return;
    m.data.properties = m.data.properties.filter(x => x.id !== id);
    m.data.updatedAt = nowISO();
    await driveUploadJson(SYNC_FOLDER_ID, MANIFEST_FILENAME, m.data, m.fileId);
  } catch (e) {
    console.warn('removeManifestEntry', e);
  }
}

// ------------------------------------------------------------------ archive
/**
 * Propagate a subject's archived state to EVERY device by writing it into the
 * shared org manifest — the same channel the home index and editor presence use.
 * Read-modify-write against a fresh fetch, and upsert so the flag lands even for
 * a subject that has not been indexed yet. A folderless (local-only) subject has
 * nothing to propagate to; its local flag is the whole story.
 *
 * ⚠️ Writes unconditionally — deliberately no "the flag already matches, skip it"
 * short-circuit. Its caller has already stamped the new value onto MANIFEST_CACHE
 * so the header repaints instantly, and fetchManifest() falls back to that same
 * cache object when the network call fails. A same-value check would therefore
 * read our own optimistic write, conclude "already in sync", and drop the org-wide
 * update on the floor — silently, exactly when the network is the thing failing.
 * The cost of getting this wrong is a stale archive for the whole team; the cost of
 * always writing is one small JSON PUT.
 */
async function setManifestArchived(p, archived) {
  return setManifestArchivedMany([p], archived);
}
/**
 * The same, for several subjects in ONE read-modify-write (bulk archive,
 * 2026-11-19). Calling setManifestArchived once per subject would run N
 * concurrent fetch-then-PUTs against one file, and every write but the last
 * would be lost. `ps` may mix local records and bare index rows ({id, name}) —
 * a row already in the index needs only its id.
 */
/* Archive changes not yet in the shared index (2026-12-04). Before this, an
   archive made while Drive was disconnected returned here silently and stayed on
   the device for good (Crestwood + Villas del Tesoro, 2026-12-04). Each change is
   now queued in STORE.pendingArchive = { id: { archived, at, name } } FIRST, and
   cleared only once the index write lands; refreshHomeIndex() re-sends the queue
   (flushPendingArchives) every time Drive is connected. Until then this device
   shows the queued value (isEntryArchived). Returns true when the index has it. */
function pendingArchives() {
  if (!STORE.pendingArchive || typeof STORE.pendingArchive !== 'object') STORE.pendingArchive = {};
  return STORE.pendingArchive;
}
function pendingArchiveFor(id) {
  const q = STORE.pendingArchive;
  return (q && id && Object.prototype.hasOwnProperty.call(q, id)) ? q[id] : null;
}

async function setManifestArchivedMany(ps, archived) {
  ps = (ps || []).filter(p => p && p.id);
  if (!ps.length) return true;
  const q = pendingArchives(), at = nowISO();
  ps.forEach(p => { q[p.id] = { archived: !!archived, at, name: p.name || '' }; });
  saveStore();
  if (!driveConnected()) return false;        // the caller's toast says "on this device only"
  const hasFolder = ps.some(p => p.drive && p.drive.folderId);
  /* Clear only entries this call queued: a later opposite toggle re-queues with
     a new `at` and must stay queued until ITS write lands. */
  const clearMine = () => {
    let n = 0;
    ps.forEach(p => { const e = q[p.id]; if (e && e.at === at) { delete q[p.id]; n++; } });
    if (n) saveStore();
  };
  try {
    const m = await fetchManifest(true);
    if (!m || !m.data) throw new Error('index not readable');
    let changed = 0;
    ps.forEach(p => {
      const i = m.data.properties.findIndex(x => x.id === p.id);
      if (i >= 0) {
        m.data.properties[i].archived = !!archived; changed++;
      } else if (p.drive && p.drive.folderId) {
        m.data.properties.push(Object.assign(manifestEntryFor(p), { archived: !!archived })); changed++;
      }
    });
    if (!changed) { clearMine(); return true; }   // local-only, folderless: nothing to share
    m.data.updatedAt = nowISO();
    const r = await driveUploadJson(SYNC_FOLDER_ID, MANIFEST_FILENAME, m.data, m.fileId || undefined);
    m.fileId = r.id;
    localStorage.setItem(MANIFEST_FILE_ID_KEY, r.id);
    clearMine();
    renderHome();   // repaint against the confirmed org-index state
    return true;
  } catch (e) {
    console.warn('setManifestArchived', e);
    // Still queued: the next index refresh with Drive connected sends it again.
    if (hasFolder) toast((archived ? 'Archived' : 'Restored') + ' on this device only — the shared index did not update. It is sent again automatically when Drive is reachable.', 6000);
    return false;
  }
}

/** Re-send every queued archive change (see pendingArchives). Called by refreshHomeIndex(). */
let ARCHIVE_FLUSH_RUNNING = false;
async function flushPendingArchives() {
  const q = STORE.pendingArchive;
  if (ARCHIVE_FLUSH_RUNNING || !q || !driveConnected()) return;
  const ids = Object.keys(q);
  if (!ids.length) return;
  ARCHIVE_FLUSH_RUNNING = true;
  try {
    let sent = 0;
    for (const val of [true, false]) {
      const group = ids.filter(id => q[id] && !!q[id].archived === val)
        .map(id => STORE.properties[id] || { id, name: q[id].name || '' });
      if (group.length && await setManifestArchivedMany(group, val)) sent += group.length;
    }
    if (sent) toast('Shared ' + sent + ' archive change' + (sent === 1 ? '' : 's') + ' made while Drive was not connected', 4200);
  } finally {
    ARCHIVE_FLUSH_RUNNING = false;
  }
}

function setPropertyArchived(p, archived) {
  p.archived = !!archived;                     // local hint (drawer label / offline)
  if (STATE && STATE.id === p.id) saveState();
  else saveStore();
  // Reflect it in the cached index immediately so the header count is right on
  // this render, not one Drive round-trip later.
  if (MANIFEST_CACHE && MANIFEST_CACHE.data && Array.isArray(MANIFEST_CACHE.data.properties)) {
    const e = MANIFEST_CACHE.data.properties.find(x => x.id === p.id);
    if (e) e.archived = !!archived;
  }
  const offline = !driveConnected();
  setManifestArchived(p, archived);             // async → org-wide (queued until it lands)
  toast((archived ? `Archived “${p.name || 'subject'}”` : `Restored “${p.name || 'subject'}” to Live`)
    + (offline ? ' — on this device only until Drive is connected' : ''), offline ? 6000 : undefined);
}

/**
 * Bulk archive / restore from the home list. `items` = [{id, p, entry}] where p
 * is the local record (may be null for a subject only on Drive) and entry its
 * index row. Local flags and the cached index flip at once; the shared index
 * gets ONE write for the lot.
 */
function setPropertiesArchived(items, archived) {
  const targets = [];
  let touchedLocal = false;
  (items || []).forEach(({ id, p, entry }) => {
    if (!id) return;
    if (p) { p.archived = !!archived; touchedLocal = true; }
    if (MANIFEST_CACHE && MANIFEST_CACHE.data && Array.isArray(MANIFEST_CACHE.data.properties)) {
      const e = MANIFEST_CACHE.data.properties.find(x => x.id === id);
      if (e) e.archived = !!archived;
    }
    targets.push(p || entry || { id });
  });
  if (touchedLocal) {
    if (STATE && targets.some(t => t.id === STATE.id)) saveState(); else saveStore();
  }
  const offline = !driveConnected();
  setManifestArchivedMany(targets, archived);    // async → org-wide, one PUT (queued until it lands)
  const n = targets.length;
  toast((archived ? 'Archived ' : 'Restored ') + n + ' subject' + (n === 1 ? '' : 's') + (archived ? '' : ' to Live')
    + (offline ? ' — on this device only until Drive is connected' : ''), offline ? 6000 : undefined);
}

async function releaseEditorLock() {
  if (!STATE || !driveConnected()) return;
  try {
    const m = await fetchManifest(true);
    if (!m || !m.fileId) return;
    const e = m.data.properties.find(x => x.id === STATE.id);
    if (!e) return;
    if (e.currentEditor === ((CURRENT_USER && CURRENT_USER.email) || '')) {
      e.currentEditor = '';
      e.currentEditorHeartbeatAt = null;
      await driveUploadJson(SYNC_FOLDER_ID, MANIFEST_FILENAME, m.data, m.fileId);
    }
  } catch (e) { /* heartbeat goes stale on its own */ }
}

async function syncTick() {
  if (!STATE || !driveConnected()) return;
  try {
    if (deviceIsDirty()) await pushToDrive({ silent: true });

    const m = await fetchManifest(true);
    if (m) {
      const e = m.data.properties.find(x => x.id === STATE.id);
      const me = (CURRENT_USER && CURRENT_USER.email) || '';
      if (e && e.currentEditor && e.currentEditor !== me && e.currentEditorHeartbeatAt) {
        const age = Date.now() - new Date(e.currentEditorHeartbeatAt).getTime();
        if (age < HEARTBEAT_STALE_MS) {
          const sameV = typeof versionCoEditor === 'function' ? versionCoEditor(STATE.id) : null;
          const multi = typeof versionCountFor === 'function' && versionCountFor(STATE.id) > 1;
          /* Never cover a conflict bar (subject or version): its buttons are the way out of it. */
          if (!(SYNC_BAR && /conflict$/.test(SYNC_BAR.reason))) showSyncBar('⚠️ <b>' + esc(e.currentEditor) + '</b> is also editing this property '
            + '(active ' + esc(relTime(e.currentEditorHeartbeatAt)) + ')'
            + (multi && !sameV ? ' in another version — the subject is shared, the comps are not.'
              : ' — your edits may overwrite theirs.'), {
            reason: 'coeditor',
            actions: [
              { key: 'recheck', cls: 'primary', label: '↻ Check again',
                title: 'Re-read the shared index to see if they have stopped' },
              { key: 'pull', label: '↓ Take the Drive version',
                title: "Backs up this device's copy first, then loads whatever is on Drive now" },
            ],
          });
        /* ⚠️ Both of these clear ONLY 'coeditor'. Unqualified, they wiped the
           conflict bar reconcileFromDrive() had put up, roughly a minute after it
           appeared — warning and options gone, with the conflict still live. */
        } else { hideSyncBar('coeditor'); }
      } else { hideSyncBar('coeditor'); }
    }
    await upsertManifestEntry(STATE);
    updateSyncStatus();
  } catch (e) {
    console.warn('syncTick', e);
  }
}

function startAutoSync() {
  stopAutoSync();
  if (!driveConnected()) return;
  SYNC_INTERVAL_ID = setInterval(syncTick, SYNC_INTERVAL_MS);
}
function stopAutoSync() {
  if (SYNC_INTERVAL_ID) clearInterval(SYNC_INTERVAL_ID);
  SYNC_INTERVAL_ID = null;
}

window.addEventListener('beforeunload', () => {
  stopAutoSync();
  releaseEditorLock();
});

// ------------------------------------------------- "⤓ Update All" bulk pull
/*
 * 🔄 Refresh re-reads the org INDEX only — names, badge counts, who is editing.
 * This pulls each subject's actual saved `rent_comps.json` down to this device:
 * index-only (☁) subjects become local, and already-local ones adopt a
 * teammate's newer copy. It NEVER overwrites a subject with unsynced local edits
 * (reported as skipped) and never touches the one that is currently open.
 */
let HOME_PULL_ALL_RUNNING  = false;
let HOME_PULL_ALL_PROGRESS = null;    // {done, total} while running
let HOME_PULL_ALL_AT       = null;    // ISO time of the last completed pass
let HOME_PULL_ALL_IDS      = new Set(); // ids that actually changed in it
/* The subjects the last pass could NOT update, by name (owner, 2026-12-04: "show
   which properties are an issue rather than saying a number"). One entry each:
   { id, name, status, archived, local, editor }; status is nofolder | nofile |
   dirty | error. Shown on home (homePullIssuesHtml) until dismissed or the next pass. */
let HOME_PULL_ALL_ISSUES   = [];
const PULL_ISSUE_STATUSES  = ['nofolder', 'nofile', 'dirty', 'error'];
/** "A, B, C +2 more" — keeps the toast to one readable line. */
function pullIssueNames(list, max) {
  const names = list.map(x => x.name);
  return names.length > max ? names.slice(0, max).join(', ') + ' +' + (names.length - max) + ' more' : names.join(', ');
}

/**
 * Pull one merged home entry. Returns a status string:
 *   'added'  — was ☁ index-only, now on this device
 *   'updated'— local copy adopted a newer Drive copy
 *   'current'| 'dirty' (unsynced local edits, left alone) | 'open'
 *   'nofolder' | 'nofile' | 'error'
 */
async function pullOnePropertyFromDrive(entry) {
  const local = entry.local, remote = entry.remote;
  // Never yank the open subject out from under whoever is typing in it.
  if (local && STATE && STATE.id === local.id) return 'open';

  const folderId = (local && local.drive && local.drive.folderId) || (remote && remote.dealFolderId) || '';
  let trackerFolder = (local && local.drive && local.drive.trackerFolderId) || '';
  let fileId = (local && local.drive && local.drive.fileId) || (remote && remote.trackerFileId) || '';

  if (!fileId) {
    if (!folderId) return 'nofolder';
    if (!trackerFolder) {
      // Find-only, never create — see driveFindSubfolder.
      const comps = await driveFindSubfolder(folderId, COMPS_FOLDER);
      if (!comps) return 'nofile';
      trackerFolder = await driveFindSubfolder(comps, TRACKER_FOLDER);
      if (!trackerFolder) return 'nofile';
    }
    const hits = await driveList(
      `'${trackerFolder}' in parents and name='${STATE_FILENAME}' and trashed=false`, 'id,name,modifiedTime');
    if (!hits.length) return 'nofile';
    fileId = hits[0].id;
  }

  const meta = await driveGetMeta(fileId, 'id,modifiedTime');

  if (local) {
    if (trackerFolder) local.drive.trackerFolderId = trackerFolder;   // cache for next pass
    local.drive.fileId = fileId;
    const remoteNewer = meta.modifiedTime
      && (!local.drive.remoteModifiedTime || meta.modifiedTime > local.drive.remoteModifiedTime);
    if (!remoteNewer) return 'current';
    // deviceIsDirty() reads STATE; this entry is not STATE, so test it directly.
    const dirty = !local.drive.lastPushed || String(local.updated || '') > String(local.drive.lastPushed);
    if (dirty) return 'dirty';
  }

  const data = JSON.parse(await driveDownloadText(fileId));

  if (local) {
    // Same content swap as pullFromDrive, on a property object that is not STATE:
    // keep our local id + Drive pointers, adopt every content field.
    const keepId = local.id;
    const keepDrive = Object.assign({}, local.drive, {
      fileId,
      lastPulled: nowISO(),
      remoteModifiedTime: meta.modifiedTime,
      lastPushed: meta.modifiedTime,
    });
    STORE.properties[keepId] = hydrateProperty(
      Object.assign({}, data, { id: keepId, drive: keepDrive }));
    return 'updated';
  }

  // Index-only entry -> materialize it locally (same shape openRemoteProperty builds).
  const p = hydrateProperty(data);
  p.id = (remote && remote.id) || p.id || uid();
  p.drive.folderId = p.drive.folderId || folderId;
  if (trackerFolder) p.drive.trackerFolderId = trackerFolder;
  p.drive.fileId = fileId;
  p.drive.lastPulled = nowISO();
  p.drive.lastPushed = meta.modifiedTime;
  p.drive.remoteModifiedTime = meta.modifiedTime;
  STORE.properties[p.id] = p;
  return 'added';
}

async function pullAllFromDrive() {
  if (HOME_PULL_ALL_RUNNING) return;
  if (!driveConnected()) { driveConnect(); return; }

  await fetchManifest(true);                 // widest possible property set
  const entries = mergedHomeEntries();
  if (!entries.length) { toast('No subjects to update'); return; }

  HOME_PULL_ALL_RUNNING = true;
  HOME_PULL_ALL_IDS = new Set();
  HOME_PULL_ALL_ISSUES = [];
  HOME_PULL_ALL_PROGRESS = { done: 0, total: entries.length };
  renderHome();

  const tally = {};
  for (const e of entries) {
    let st;
    try { st = await pullOnePropertyFromDrive(e); }
    catch (err) { console.warn('pullAllFromDrive', err); st = 'error'; }
    tally[st] = (tally[st] || 0) + 1;
    if (st === 'added' || st === 'updated') {
      const id = (e.local && e.local.id) || (e.remote && e.remote.id);
      if (id) HOME_PULL_ALL_IDS.add(id);
    }
    if (PULL_ISSUE_STATUSES.indexOf(st) !== -1) {
      HOME_PULL_ALL_ISSUES.push({
        id: (e.local && e.local.id) || (e.remote && e.remote.id) || '',
        name: entryDisplayName(e),
        status: st,
        archived: isEntryArchived(e),
        local: !!e.local,
        editor: (e.remote && (e.remote.lastEditor || e.remote.currentEditor)) || '',
      });
    }
    HOME_PULL_ALL_PROGRESS.done++;
    paintPullAllProgress();                  // in-place label, no full re-render
  }

  saveStore();
  HOME_PULL_ALL_RUNNING = false;
  HOME_PULL_ALL_PROGRESS = null;
  HOME_PULL_ALL_AT = nowISO();
  renderHome();

  const bits = [];
  const n = k => tally[k] || 0;
  if (n('added'))   bits.push(n('added') + ' loaded');
  if (n('updated')) bits.push(n('updated') + ' updated');
  if (n('current')) bits.push(n('current') + ' already current');
  if (n('open'))    bits.push('1 open (skipped)');
  /* Name the problem subjects instead of counting them; the full list, with the
     reason and the fix for each, stays on the home screen (homePullIssuesHtml). */
  const of = (...sts) => HOME_PULL_ALL_ISSUES.filter(x => sts.indexOf(x.status) !== -1);
  const notOnDrive = of('nofolder', 'nofile'), dirty = of('dirty'), failed = of('error');
  if (notOnDrive.length) bits.push('Not on Drive yet: ' + pullIssueNames(notOnDrive, 3));
  if (dirty.length)      bits.push('Skipped (unsynced edits): ' + pullIssueNames(dirty, 3));
  if (failed.length)     bits.push('Failed: ' + pullIssueNames(failed, 3));
  toast(bits.length ? bits.join(' · ') : 'Nothing to update', HOME_PULL_ALL_ISSUES.length ? 9000 : 5200);
}
