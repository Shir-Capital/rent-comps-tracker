/* ============================================================================
   Rent Comps Tracker — photos.js
   Drag-and-drop comp photography, stored in the DEAL FOLDER on Drive.

   WHAT IT ADDS
   (2026-11-18) A Subject Photos card on tab 1 — four slots written to
   <deal>/11. Pictures/subject_<slot>.<ext>. See "SUBJECT PHOTOS" below; its
   folder and names differ from a comp's, and both are contracts.

   A Photos card at the bottom of the expanded comp editor (tab 2), holding:
     * the four standard slots — Kitchen, Bathroom, Exterior, Amenities
     * one gallery per FLOOR PLAN, each taking many photos

   WHERE THE FILES GO — and why there is no second copy
       <deal>/3. Comps/<Comp Name>/kitchen.jpg      <- the four standard slots
       <deal>/3. Comps/<Comp Name>/bathroom.jpg
       <deal>/3. Comps/<Comp Name>/exterior.jpg
       <deal>/3. Comps/<Comp Name>/amenity.jpg      <- SINGULAR on disk, see below
       <deal>/3. Comps/<Comp Name>/<Plan Label>/*   <- one subfolder per plan

   Drive is the single source of truth. Nothing is cached in the record as image
   data and nothing is uploaded twice: a drop writes straight to the deal folder,
   then the card re-reads that folder and renders what is actually there. So a
   photo dropped by an analyst in the field and a photo dragged into the folder
   by someone on a laptop are the same photo, and the app cannot drift from it.

   ⚠️ THE FOUR SLOT FILENAMES ARE A CONTRACT, NOT A PREFERENCE
   screener.js already READS this layout (resolvePhotos -> pickSlot), and the
   Rent Comp Photo Populator reads it to place images on the COMPS tab. The
   amenities slot is written `amenity.jpg` — SINGULAR — because that is what the
   canonical named-subfolder layout on disk already uses. screener.js carries
   SLOT_ALIASES = { amenities: ['amenities','amenity'] } for exactly this reason.
   Write `amenities.jpg` here and the Screener still finds it, but the photo
   populator and every existing deal folder disagree with you. Do not "tidy" it.

   ⚠️ ONE FILE PER SLOT, ACROSS EXTENSIONS
   Dropping a .png over an existing kitchen.jpg must not leave both — the
   populator would then have two candidates for one cell and pick by list order.
   phWriteSlot() trashes every other file matching the slot's aliases after the
   new one lands, and it does so AFTER, so a failed upload never destroys the
   photo that was already there.

   ⚠️ PLAN FOLDERS ARE MIME-INVISIBLE TO THE SLOT READ, BY LUCK AND ON PURPOSE
   The slot read lists `mimeType contains 'image/'`, so per-plan subfolders can
   never be mistaken for a slot photo. The one collision that IS possible is a
   floor plan literally named "kitchen": phPlanFolderName() detects a plan label
   that collides with a slot alias and suffixes it, or a plan gallery would shadow
   a standard slot in every folder listing a human reads.

   THE EXCEL HANDOFF
   `⬇ Photo Index → Drive` writes a small standalone workbook with each photo
   embedded, its Drive link, and the COMPS row the photo populator targets
   (Kitchen/Bathroom row 89, Exterior/Amenities row 99). It is deliberately its
   OWN workbook: export.js never opens the deal's proforma, and this file does not
   change that. Folding these rows into the main reconciliation workbook is a
   follow-up that requires an export.js edit.
   ========================================================================= */

'use strict';

/* Display order is the order egordon asked for. `file` is what lands on disk;
   `aliases` is what counts as already-present when reading back. `compsRow` is
   informational — it is what the photo populator uses, not something we write. */
const PH_SLOTS = [
  { key: 'kitchen',   label: 'Kitchen',   file: 'kitchen',  aliases: ['kitchen'],                compsRow: 89 },
  { key: 'bathroom',  label: 'Bathroom',  file: 'bathroom', aliases: ['bathroom', 'bath'],       compsRow: 89 },
  { key: 'exterior',  label: 'Exterior',  file: 'exterior', aliases: ['exterior', 'ext'],        compsRow: 99 },
  { key: 'amenities', label: 'Amenities', file: 'amenity',  aliases: ['amenity', 'amenities'],   compsRow: 99 },
];

const PH_MAX_BYTES = 25 * 1024 * 1024;
const PH_OK_MIME = /^image\/(jpeg|jpg|png|gif|webp|heic|heif)$/i;

const PH = {
  compId: null,       // which comp the current read belongs to
  state: 'idle',      // idle | loading | ok | nodrive | nofolder | noname | error
  err: '',
  folderId: '',
  slots: {},          // slotKey -> {id, name, mimeType}
  plans: [],          // [{key, label, folderName, folderId, photos:[file]}]
  urls: new Map(),    // fileId -> objectURL, so a re-render reuses the download
  busy: new Set(),    // target keys currently uploading
};

// ------------------------------------------------------------------- helpers

/* Same rule screener.js uses, so a comp resolves to the SAME folder name in both
   files. Drive tolerates most characters; Windows sync clients do not, and these
   folders are browsed on desktops. */
function phSanitize(name) {
  return String(name || '').replace(/[\\/:*?"<>|]/g, '-').replace(/[.\s]+$/, '').trim();
}

function phExt(file) {
  const m = /\.([a-z0-9]+)$/i.exec(file && file.name || '');
  if (m) return m[1].toLowerCase();
  const mm = /^image\/([a-z0-9]+)$/i.exec(file && file.type || '');
  return mm ? mm[1].toLowerCase().replace('jpeg', 'jpg') : 'jpg';
}

function phBase(name) {
  return String(name || '').toLowerCase().replace(/\.[a-z0-9]+$/, '');
}

/* A slot matches on its own name or on the legacy `comp_3_kitchen` tail, the same
   two shapes pickSlot() accepts, so a folder written by the older flat layout
   still reads correctly here. */
function phMatchesSlot(fileName, slot) {
  const b = phBase(fileName);
  return slot.aliases.some(a => b === a || b.endsWith('_' + a));
}

function phQ(s) { return encodeURIComponent(s); }
function phLit(s) { return String(s == null ? '' : s).replace(/\\/g, '\\\\').replace(/'/g, "\\'"); }

/** A stable, human-readable folder name for one floor-plan row. */
function phPlanFolderName(row, idx) {
  const plan = String(row && row.plan || '').trim();
  let base = plan;
  if (!base) {
    const beds = row && row.beds !== '' && row.beds != null ? num(row.beds) : null;
    const baths = row && row.baths !== '' && row.baths != null ? num(row.baths) : null;
    if (beds != null && baths != null) base = beds + 'x' + baths;
    if (base && num(row.sqft) > 0) base += ' ' + Math.round(num(row.sqft)) + 'sf';
  }
  if (!base) base = 'Plan ' + (idx + 1);
  base = phSanitize(base) || ('Plan ' + (idx + 1));
  /* A plan called "Kitchen" would sit beside kitchen.jpg and read as a slot to
     any human scanning the folder. Disambiguate rather than allow it. */
  const collides = PH_SLOTS.some(s => s.aliases.includes(base.toLowerCase()));
  return collides ? base + ' (plan)' : base;
}

function phPlansOf(comp) {
  return (comp && comp.unitMix || []).map((row, i) => ({
    key: row.id || ('idx' + i),
    label: String(row.plan || '').trim()
      || ((row.beds !== '' && row.beds != null) ? num(row.beds) + 'x' + num(row.baths) : 'Plan ' + (i + 1)),
    folderName: phPlanFolderName(row, i),
    row: row,
  }));
}

// --------------------------------------------------------------- drive access

async function phFindChildFolder(parentId, name) {
  const rows = await driveList(
    `'${phLit(parentId)}' in parents and name='${phLit(name)}'`
    + ` and mimeType='application/vnd.google-apps.folder' and trashed=false`, 'id,name');
  return rows[0] || null;
}

async function phListImages(folderId) {
  return driveList(
    `'${phLit(folderId)}' in parents and trashed=false and mimeType contains 'image/'`,
    'id,name,mimeType,modifiedTime,size');
}

/* Trash rather than delete. These are analyst photographs in a live deal folder;
   an accidental replace has to be recoverable from Drive's own bin. */
async function phTrash(fileId) {
  return driveFetch('/drive/v3/files/' + phQ(fileId) + '?supportsAllDrives=true', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashed: true }),
  });
}

async function phObjectUrl(file) {
  if (PH.urls.has(file.id)) return PH.urls.get(file.id);
  const buf = await driveDownloadBuffer(file.id);
  const url = URL.createObjectURL(new Blob([buf], { type: file.mimeType || 'image/jpeg' }));
  PH.urls.set(file.id, url);
  return url;
}

/**
 * Resolve this comp's own folder under `3. Comps`.
 * `create` is false on every READ path: browsing a comp that has no photos yet
 * must not litter the deal folder with empty directories, exactly the reason
 * driveFindSubfolder exists alongside driveEnsureSubfolder.
 */
async function phCompFolder(comp, create) {
  if (!STATE || !STATE.drive || !STATE.drive.folderId) return '';
  const name = phSanitize(comp && comp.name);
  if (!name) return '';
  let compsId = STATE.drive.compsFolderId;
  if (!compsId) {
    compsId = create
      ? await driveEnsureSubfolder(STATE.drive.folderId, COMPS_FOLDER)
      : await driveFindSubfolder(STATE.drive.folderId, COMPS_FOLDER);
    /* Cache in memory only, exactly as ensureTrackerFolder() does — the next
       genuine save persists it.
       ⚠️ Do NOT saveState() here. Merely OPENING a comp to look at its photos
       would then stamp STATE.updated and queue an auto-push, which makes a
       read-only visit look like an edit to the co-editor conflict check. */
    if (compsId) STATE.drive.compsFolderId = compsId;
  }
  if (!compsId) return '';
  if (create) return await driveEnsureSubfolder(compsId, name);
  /* READ: exact first, then a careful fallback. driveFindSubfolder matches the
     name EXACTLY, and a comp imported from a proforma rarely carries the same
     string as its Drive folder — the COMPS tab says `Alma`, the folder is
     `Alma Apartments`. Without this, every imported comp showed "no photos yet"
     beside a folder full of them. Creation still uses the exact comp name, so
     this only ever RESOLVES an existing folder, never makes a near-miss one. */
  return (await driveFindSubfolder(compsId, name))
      || await phMatchCompFolder(compsId, name);
}

/** Normalised for comparison: letters and digits only. "Alma Apartments" and
    "alma-apartments" both become "almaapartments". */
function phFolderNorm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Find this comp's folder when the names are not identical.
 *
 * Deliberately conservative, because picking the wrong folder shows another
 * property's photos under this comp — worse than showing none. A candidate
 * qualifies only on a normalised exact match, or when one name is a prefix of
 * the other (`Alma` / `Alma Apartments`). An AMBIGUOUS result — two folders
 * that both qualify — returns nothing rather than guessing.
 */
async function phMatchCompFolder(compsId, name) {
  const want = phFolderNorm(name);
  if (want.length < 3) return '';          // too short to match safely
  let subs = [];
  try { subs = await listSubfolders(compsId); } catch (e) { return ''; }
  const scored = subs.filter(f => {
    const got = phFolderNorm(f.name);
    return got && (got === want || got.startsWith(want) || want.startsWith(got));
  });
  if (scored.length !== 1) return '';
  return scored[0].id;
}

// ------------------------------------------------------------------ the read

async function phLoad(comp) {
  PH.compId = comp.compId;
  PH.slots = {};
  PH.plans = [];
  PH.folderId = '';
  PH.err = '';

  if (!driveConnected()) { PH.state = 'nodrive'; return; }
  if (!STATE.drive || !STATE.drive.folderId) { PH.state = 'nofolder'; return; }
  if (!phSanitize(comp.name)) { PH.state = 'noname'; return; }

  PH.state = 'loading';
  try {
    const folderId = await phCompFolder(comp, false);
    const plans = phPlansOf(comp);
    if (!folderId) {
      /* No folder yet is a normal empty state, not an error — the first drop
         creates it. Still list the plans so their drop zones render. */
      PH.plans = plans.map(p => Object.assign({}, p, { folderId: '', photos: [] }));
      PH.state = 'ok';
      return;
    }
    PH.folderId = folderId;

    const images = await phListImages(folderId);
    PH_SLOTS.forEach(s => {
      const hit = images.find(f => phMatchesSlot(f.name, s));
      if (hit) PH.slots[s.key] = hit;
    });

    /* One listing of the comp folder's subfolders, then match plans to it by
       name. Cheaper than a find-per-plan, and it also surfaces the case where a
       plan was renamed in the tracker after its photos were filed. */
    const subs = await driveList(
      `'${phLit(folderId)}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`,
      'id,name');
    const byName = new Map(subs.map(f => [String(f.name).toLowerCase(), f]));
    byName.delete(PH_REMOVED_FOLDER.toLowerCase());   // photos removed from the site, kept in Drive

    PH.plans = [];
    for (const p of plans) {
      const hit = byName.get(p.folderName.toLowerCase());
      const photos = hit ? await phListImages(hit.id) : [];
      byName.delete(p.folderName.toLowerCase());
      PH.plans.push(Object.assign({}, p, { folderId: hit ? hit.id : '', photos: photos }));
    }
    /* Folders left over are plan galleries whose tracker row is gone or renamed.
       Show them rather than hiding them — the photos are real and someone took
       them; silently orphaning them is how a deal folder rots. */
    for (const [, f] of byName) {
      const photos = await phListImages(f.id);
      if (!photos.length) continue;
      PH.plans.push({
        key: 'orphan:' + f.id, label: f.name, folderName: f.name,
        folderId: f.id, photos: photos, orphan: true,
      });
    }

    PH.state = 'ok';
  } catch (e) {
    PH.state = 'error';
    PH.err = (e && e.message) || String(e);
  }
}

// ----------------------------------------------------------------- the writes

function phValidate(file) {
  if (!file) return 'No file';
  if (!PH_OK_MIME.test(file.type || '')) {
    return (file.name || 'That file') + ' is not an image';
  }
  if (file.size > PH_MAX_BYTES) {
    return (file.name || 'That file') + ' is over '
      + Math.round(PH_MAX_BYTES / 1024 / 1024) + ' MB';
  }
  return '';
}

/**
 * Write one of the four standard slots.
 * Order matters: upload FIRST, trash the superseded copies AFTER. A failed
 * upload then leaves the existing photo untouched rather than deleting it and
 * failing to replace it.
 */
async function phWriteSlot(comp, slot, file, knownFolderId) {
  /* `knownFolderId`: the comp's EXISTING folder when the caller already resolved it (the Market Rents drop does,
     with the same loose name match the read uses), so a comp named `Alma` whose photos live in `Alma Apartments`
     gets its new photo there rather than in a second, exact-name folder. */
  const folderId = knownFolderId || await phCompFolder(comp, true);
  if (!folderId) throw new Error('Could not resolve the comp folder on Drive');
  const name = slot.file + '.' + phExt(file);
  const before = await phListImages(folderId);
  const sameName = before.find(f => String(f.name).toLowerCase() === name.toLowerCase());

  const buf = await file.arrayBuffer();
  const res = await driveUpload(folderId, name, file.type || 'image/jpeg',
    new Blob([buf], { type: file.type || 'image/jpeg' }), sameName ? sameName.id : '');

  const keepId = (res && res.id) || (sameName && sameName.id) || '';
  for (const f of before) {
    if (f.id === keepId) continue;
    if (!phMatchesSlot(f.name, slot)) continue;
    try { await phTrash(f.id); PH.urls.delete(f.id); } catch (e) { /* leave it */ }
  }
  if (keepId) PH.urls.delete(keepId);
  return res;
}

/** Write one photo into a floor plan's own subfolder. Many per plan is the point. */
async function phWritePlanPhoto(comp, plan, file) {
  const folderId = await phCompFolder(comp, true);
  if (!folderId) throw new Error('Could not resolve the comp folder on Drive');
  const planFolderId = await driveEnsureSubfolder(folderId, plan.folderName);
  const existing = await phListImages(planFolderId);
  const name = phSanitize(file.name) || ('photo.' + phExt(file));
  const same = existing.find(f => String(f.name).toLowerCase() === name.toLowerCase());
  const buf = await file.arrayBuffer();
  const res = await driveUpload(planFolderId, name, file.type || 'image/jpeg',
    new Blob([buf], { type: file.type || 'image/jpeg' }), same ? same.id : '');
  if (same) PH.urls.delete(same.id);
  return res;
}

/**
 * Accept a drop or a file-picker selection.
 * `target` is {kind:'slot', slotKey} or {kind:'plan', planKey}. A slot takes
 * exactly one photo (it is one cell on the COMPS tab); a plan takes all of them.
 */
async function phAccept(target, fileList) {
  const comp = getComp(PH.compId);
  if (!comp) return;
  const files = Array.from(fileList || []).filter(Boolean);
  if (!files.length) return;

  if (!driveConnected()) {
    toast('Connect Google Drive first — photos are stored in the deal folder');
    return;
  }
  if (!STATE.drive || !STATE.drive.folderId) {
    toast('Link this subject to its deal folder first (☰ → Find Drive Folder)');
    return;
  }
  if (!phSanitize(comp.name)) {
    toast('Give this comp a name first — the folder is named after it');
    return;
  }

  const tkey = target.kind + ':' + (target.slotKey || target.planKey);
  if (PH.busy.has(tkey)) return;

  const bad = files.map(phValidate).filter(Boolean);
  const good = files.filter(f => !phValidate(f));
  if (bad.length) toast(bad[0]);
  if (!good.length) return;

  PH.busy.add(tkey);
  phPaint();
  try {
    if (target.kind === 'slot') {
      const slot = PH_SLOTS.find(s => s.key === target.slotKey);
      if (good.length > 1) toast(slot.label + ' holds one photo — using ' + good[0].name);
      await phWriteSlot(comp, slot, good[0]);
      toast(slot.label + ' photo saved to Drive');
    } else {
      const plan = PH.plans.find(p => p.key === target.planKey);
      if (!plan) return;
      let n = 0;
      for (const f of good) { await phWritePlanPhoto(comp, plan, f); n++; }
      toast(n + (n === 1 ? ' photo' : ' photos') + ' saved to ' + plan.folderName);
    }
    phForgetScreener('comp:' + comp.compId);
    await phLoad(comp);
  } catch (e) {
    toast('Upload failed: ' + ((e && e.message) || e));
    PH.state = 'error';
    PH.err = (e && e.message) || String(e);
  } finally {
    PH.busy.delete(tkey);
    phPaint();
  }
}

/* ------------------------------------------------ deleting a photo (2026-12-04)
   The ✕ on a photo asks what to do. The site shows exactly what is in the Drive
   folder, so there is no "delete from Drive, keep on the site":
     'site' — move the file into "_Removed photos" beside it, renamed
              "<name> (removed <date time>)": out of the slot for the app AND the
              photo populator, still in Drive for anyone who wants it back;
     'both' — the Drive bin (restorable for 30 days). */
const PH_REMOVED_FOLDER = '_Removed photos';

function phStamp() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + p(d.getMinutes());
}

/** Resolves 'site' | 'both' | null (cancelled). */
function phDeleteDialog(what) {
  return new Promise(resolve => {
    const back = document.createElement('div');
    back.className = 'ph-dlg-back';
    back.innerHTML = `<div class="ph-dlg" role="dialog" aria-modal="true" aria-labelledby="ph-dlg-t">
        <h3 id="ph-dlg-t">Delete this photo?</h3>
        <p class="ph-dlg-what">${esc(what || '')}</p>
        <button type="button" class="ph-dlg-b" data-ch="site"><b>Remove from the site</b>
          <span>Keeps the file in Google Drive, moved to “${esc(PH_REMOVED_FOLDER)}” next to it. The slot is empty again.</span></button>
        <button type="button" class="ph-dlg-b danger" data-ch="both"><b>Delete from the site and Google Drive</b>
          <span>Moves the file to the Drive bin — restorable there for 30 days.</span></button>
        <button type="button" class="ph-dlg-b cancel" data-ch="">Cancel</button>
        <p class="ph-dlg-note">The site shows exactly what is in the Drive folder, so a photo cannot be deleted from Drive and still show here.</p>
      </div>`;
    const done = ch => {
      document.removeEventListener('keydown', onKey, true);
      back.remove();
      resolve(ch || null);
    };
    const onKey = ev => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); done(null); } };
    back.addEventListener('click', ev => {
      if (ev.target === back) return done(null);
      const b = ev.target.closest && ev.target.closest('[data-ch]');
      if (b) done(b.getAttribute('data-ch'));
    });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(back);
    const first = back.querySelector('[data-ch="site"]');
    if (first) first.focus();
  });
}

/** Move a photo out of its slot / gallery into "_Removed photos" beside it, renamed so no slot name matches. */
async function phMoveToRemoved(fileId) {
  const meta = await driveGetMeta(fileId, 'id,name,parents');
  const parent = (meta.parents || [])[0];
  if (!parent) throw new Error('the photo has no folder');
  const folder = await driveEnsureSubfolder(parent, PH_REMOVED_FOLDER);
  const m = /^(.*?)(\.[a-z0-9]+)?$/i.exec(meta.name || 'photo');
  const name = (m[1] || 'photo') + ' (removed ' + phStamp() + ')' + (m[2] || '');
  await driveFetch('/drive/v3/files/' + phQ(fileId) + '?addParents=' + phQ(folder) + '&removeParents=' + phQ(parent)
    + '&supportsAllDrives=true', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  return name;
}

/** Ask, then do it. Returns 'site' | 'both' when something changed, else null. */
async function phRemovePhoto(fileId, what) {
  if (!fileId) return null;
  if (!driveConnected()) { toast('Connect Google Drive first — photos live in the deal folder'); return null; }
  const choice = await phDeleteDialog(what);
  if (!choice) return null;
  try {
    if (choice === 'site') {
      await phMoveToRemoved(fileId);
      toast('Removed from the site — the file is in “' + PH_REMOVED_FOLDER + '” in Drive', 5200);
    } else {
      await phTrash(fileId);
      toast('Deleted — the file is in the Drive bin for 30 days', 5200);
    }
    PH.urls.delete(fileId);
    return choice;
  } catch (e) {
    toast('Could not delete it: ' + ((e && e.message) || e), 6000);
    return null;
  }
}

/** After a photo changed outside tab 1 / tab 2 (the Market Rents ✕): make those cards read Drive again. */
function phForgetAfterRemove(kind, compId) {
  if (kind === 'subject') { PHS.state = 'idle'; return; }
  if (PH.compId === compId) { PH.compId = null; PH.state = 'idle'; }
}

function phFileLabel(fileId) {
  for (const s of PH_SLOTS) { const f = PH.slots[s.key]; if (f && f.id === fileId) return s.label + ' (' + f.name + ')'; }
  for (const p of PH.plans) { const f = p.photos.find(x => x.id === fileId); if (f) return p.label + ' — ' + f.name; }
  return '';
}

async function phDelete(fileId) {
  const comp = getComp(PH.compId);
  if (!comp || !fileId) return;
  const ch = await phRemovePhoto(fileId, (comp.name || 'Comp') + ' — ' + phFileLabel(fileId));
  if (!ch) return;
  phForgetScreener('comp:' + comp.compId);
  await phLoad(comp);
  phPaint();
}

// ------------------------------------------------------------------ rendering

/** The ✕ in a photo's top-right corner (2026-12-04): opens the delete dialog. */
function phXHtml(fileId, label) {
  return `<button type="button" class="ph-x ph-xtop" data-ph-del="${esc(fileId)}" title="Delete this photo…" aria-label="Delete the ${esc(label || '')} photo">✕</button>`;
}

function phZoneAttrs(target) {
  return `data-ph-kind="${esc(target.kind)}"`
    + ` data-ph-target="${esc(target.slotKey || target.planKey)}"`;
}

function phSlotTileHtml(slot) {
  const f = PH.slots[slot.key];
  const busy = PH.busy.has('slot:' + slot.key);
  const url = f ? PH.urls.get(f.id) : null;
  const target = { kind: 'slot', slotKey: slot.key };

  const inner = busy
    ? `<div class="ph-ph">uploading…</div>`
    : f
      ? (url
        ? `<img src="${esc(url)}" alt="${esc(slot.label)}" loading="lazy" />`
        : `<div class="ph-ph">loading…</div>`)
      : `<div class="ph-ph"><span class="ph-plus">＋</span><span>drop or tap</span></div>`;

  return `<div class="ph-tile${f ? ' has' : ''}${busy ? ' busy' : ''}" ${phZoneAttrs(target)}>
    <div class="ph-shot">${inner}</div>
    ${f ? phXHtml(f.id, slot.label) : ''}
    <div class="ph-cap">
      <span class="ph-name">${esc(slot.label)}</span>
    </div>
    <input type="file" class="ph-input" accept="image/*" ${phZoneAttrs(target)} hidden />
  </div>`;
}

function phPlanBlockHtml(plan) {
  const busy = PH.busy.has('plan:' + plan.key);
  const target = { kind: 'plan', planKey: plan.key };
  const shots = plan.photos.map(f => {
    const url = PH.urls.get(f.id);
    return `<div class="ph-tile has small">
      <div class="ph-shot">${url
        ? `<img src="${esc(url)}" alt="${esc(f.name)}" loading="lazy" />`
        : `<div class="ph-ph">loading…</div>`}</div>
      ${phXHtml(f.id, f.name)}
      <div class="ph-cap">
        <span class="ph-name" title="${esc(f.name)}">${esc(f.name)}</span>
      </div>
    </div>`;
  }).join('');

  return `<div class="ph-plan">
    <div class="ph-plan-head">
      <span class="ph-plan-name">${esc(plan.label)}</span>
      ${plan.orphan
        ? `<span class="ph-warn" title="These photos are in the comp folder but no floor plan in the Unit Mix matches this folder name. Rename the plan back, or move the photos.">no matching plan</span>`
        : ''}
      <span class="ph-count">${plan.photos.length || 0}</span>
      <span class="ph-path" title="Drive subfolder">${esc(plan.folderName)}/</span>
    </div>
    <div class="ph-plan-body">
      ${shots}
      <div class="ph-tile drop${busy ? ' busy' : ''}" ${phZoneAttrs(target)}>
        <div class="ph-shot"><div class="ph-ph">${busy
          ? 'uploading…'
          : `<span class="ph-plus">＋</span><span>drop or tap</span>`}</div></div>
        <div class="ph-cap"><span class="ph-name">Add photos</span></div>
        <input type="file" class="ph-input" accept="image/*" multiple ${phZoneAttrs(target)} hidden />
      </div>
    </div>
  </div>`;
}

function phBodyHtml(comp) {
  if (PH.state === 'nodrive') {
    return `<div class="ph-empty">Connect Google Drive to add photos —
      they are stored in the deal folder, not in this browser.</div>`;
  }
  if (PH.state === 'nofolder') {
    return `<div class="ph-empty">This subject has no deal folder linked yet.
      Use <b>☰ → Find Drive Folder</b>, then reopen this comp.</div>`;
  }
  if (PH.state === 'noname') {
    return `<div class="ph-empty">Name this comp first — its photo folder is
      named after it (<code>3. Comps/&lt;Comp Name&gt;/</code>).</div>`;
  }
  if (PH.state === 'loading') return `<div class="ph-empty">Reading the deal folder…</div>`;
  if (PH.state === 'error') {
    return `<div class="ph-empty err">Could not read the photo folder: ${esc(PH.err)}</div>`;
  }

  const have = PH_SLOTS.filter(s => PH.slots[s.key]).length;
  const planShots = PH.plans.reduce((n, p) => n + p.photos.length, 0);

  return `<div class="ph-sub">
      <span class="ph-sub-t">Standard</span>
      <span class="ph-sub-n">${have}/4</span>
      <span class="ph-sub-h">One photo each. These are the four the COMPS tab holds
        (Kitchen/Bathroom row 89, Exterior/Amenities row 99).</span>
    </div>
    <div class="ph-strip">${PH_SLOTS.map(phSlotTileHtml).join('')}</div>

    <div class="ph-sub">
      <span class="ph-sub-t">By floor plan</span>
      <span class="ph-sub-n">${planShots || 0}</span>
      <span class="ph-sub-h">Many per plan. Each plan gets its own subfolder inside
        <code>3. Comps/${esc(phSanitize(comp.name) || '<Comp Name>')}/</code>.</span>
    </div>
    ${PH.plans.length
      ? PH.plans.map(phPlanBlockHtml).join('')
      : `<div class="ph-empty">Add floor plans in <b>Unit Mix &amp; Asking Rents</b> above
          and each one gets its own photo gallery here.</div>`}`;
}

function phCardHtml(comp) {
  const total = PH_SLOTS.filter(s => PH.slots[s.key]).length
    + PH.plans.reduce((n, p) => n + p.photos.length, 0);
  return `<div class="card" id="ph-card">
    <div class="card-head" title="Photos live in the deal's own Drive folder — 3. Comps/<Comp Name>/ — so the app, the proforma's photo populator and anyone browsing Drive all see the same files.">
      <span class="grow">Photos</span>
      ${total ? `<span class="head-stat">${total} on Drive</span>` : ''}
      ${PH.state === 'ok' && total
        ? `<button class="btn small" id="ph-xlsx">⬇ Photo Index → Drive</button>` : ''}
    </div>
    <div class="card-body">
      <div class="card-hint">Drag photos in, or tap a tile to pick from the camera roll.
        Everything is saved straight to the deal folder on Drive — that folder is the
        source of truth, and this card shows what is in it.</div>
      <div id="ph-body">${phBodyHtml(comp)}</div>
    </div>
  </div>`;
}

/** Repaint just the card's body, so an upload does not lose the page's scroll. */
function phPaint() {
  const comp = getComp(PH.compId);
  const card = document.getElementById('ph-card');
  if (!comp || !card) return;
  const body = document.getElementById('ph-body');
  if (body) body.innerHTML = phBodyHtml(comp);
  const head = card.querySelector('.head-stat');
  const total = PH_SLOTS.filter(s => PH.slots[s.key]).length
    + PH.plans.reduce((n, p) => n + p.photos.length, 0);
  if (head) head.textContent = total + ' on Drive';
  phWireZones(card);
}

/* Thumbnails are fetched after the tiles exist, then patched in place. Painting
   first and downloading second is what keeps a comp with 20 plan photos from
   showing a blank card for several seconds. */
async function phLoadThumbs() {
  const comp = getComp(PH.compId);
  if (!comp) return;
  const files = [];
  PH_SLOTS.forEach(s => { if (PH.slots[s.key]) files.push(PH.slots[s.key]); });
  PH.plans.forEach(p => p.photos.forEach(f => files.push(f)));
  for (const f of files) {
    if (PH.urls.has(f.id)) continue;
    if (PH.compId !== comp.compId) return;         // user moved on
    try { await phObjectUrl(f); } catch (e) { continue; }
    if (document.getElementById('ph-card')) phPaint();
  }
}

// -------------------------------------------------------------------- wiring

function phTargetOf(el) {
  const kind = el.getAttribute('data-ph-kind');
  if (!kind) return null;
  const v = el.getAttribute('data-ph-target');
  if (kind === 'sslot') return { kind: 'sslot', slotKey: v };
  return kind === 'slot' ? { kind: 'slot', slotKey: v } : { kind: 'plan', planKey: v };
}

/* Bound per repaint on the tiles themselves rather than delegated from document,
   because dragover/dragleave need to toggle a class on the specific tile and a
   delegated handler would have to re-derive it on every mousemove-rate event. */
function phWireZones(root, handlers) {
  /* `handlers` lets the subject card (tab 1) reuse every gesture here while
     routing to its own accept/delete — default is the comp card's pair. */
  const h = handlers || { accept: phAccept, del: phDelete, xlsx: true };
  Array.from(root.querySelectorAll('[data-ph-kind]')).forEach(el => {
    if (el.tagName === 'INPUT') {
      el.onchange = () => {
        const t = phTargetOf(el);
        /* COPY first. el.files is a LIVE FileList: `el.value = ''` empties that
           same object in place, so passing el.files and then clearing handed
           phAccept an empty list — tap-to-pick (the phone camera-roll path)
           silently uploaded nothing from 1971e05 until 2026-11-18. Drag-and-drop
           was unaffected (dataTransfer.files is not cleared). */
        const files = Array.from(el.files || []);
        el.value = '';                 // so re-picking the same file fires again
        if (t) h.accept(t, files);
      };
      return;
    }
    const t = phTargetOf(el);
    if (!t) return;

    el.ondragover = (ev) => { ev.preventDefault(); el.classList.add('over'); };
    el.ondragenter = (ev) => { ev.preventDefault(); el.classList.add('over'); };
    el.ondragleave = () => el.classList.remove('over');
    el.ondrop = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      el.classList.remove('over');
      const dt = ev.dataTransfer;
      if (dt && dt.files && dt.files.length) h.accept(t, dt.files);
    };
    el.onclick = (ev) => {
      if (ev.target.closest('[data-ph-del]')) return;   // the ✕, not the tile
      const input = el.querySelector('input.ph-input');
      if (input) input.click();
    };
  });

  Array.from(root.querySelectorAll('[data-ph-del]')).forEach(b => {
    b.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      h.del(b.getAttribute('data-ph-del'));
    };
  });

  if (!h.xlsx) return;
  const x = document.getElementById('ph-xlsx');
  if (x) x.onclick = () => phExportIndex();
}

/* The whole card swallows drops so a photo dropped between tiles does not make
   the browser NAVIGATE to the image file, which loses any unsaved edit on the
   page. Both handlers are required — preventing only `drop` still lets Chrome
   treat the dragover as a navigation. */
function phGuardCardDrop(card) {
  card.addEventListener('dragover', ev => ev.preventDefault());
  card.addEventListener('drop', ev => ev.preventDefault());
}

// ------------------------------------------------------------- Excel handoff

function phXlsxExt(mime, name) {
  const m = /^image\/(jpeg|jpg|png|gif)$/i.exec(mime || '');
  if (m) return m[1].toLowerCase() === 'jpg' ? 'jpeg' : m[1].toLowerCase();
  const e = /\.(jpe?g|png|gif)$/i.exec(name || '');
  if (!e) return '';                       // webp/heic: listed, not embedded
  const x = e[1].toLowerCase();
  return x === 'jpg' || x === 'jpeg' ? 'jpeg' : x;
}

/**
 * A standalone workbook: every photo embedded, with its Drive link and the COMPS
 * row the photo populator targets. Deliberately NOT the deal proforma — this app
 * never opens that file.
 */
async function phExportIndex() {
  const comp = getComp(PH.compId);
  if (!comp) return;
  if (typeof ExcelJS === 'undefined') { toast('Excel library not loaded'); return; }

  const rows = [];
  PH_SLOTS.forEach(s => {
    const f = PH.slots[s.key];
    if (f) rows.push({ group: 'Standard', label: s.label, file: f, compsRow: s.compsRow });
  });
  PH.plans.forEach(p => p.photos.forEach(f => {
    rows.push({ group: 'Floor plan', label: p.label, file: f, compsRow: '' });
  }));
  if (!rows.length) { toast('No photos to index yet'); return; }

  toast('Building the photo index…');
  try {
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Rent Comps Tracker';
    const ws = wb.addWorksheet('Photos');
    ws.columns = [
      { header: 'Group', key: 'group', width: 12 },
      { header: 'Floor plan / Slot', key: 'label', width: 22 },
      { header: 'Photo', key: 'img', width: 30 },
      { header: 'File name', key: 'name', width: 30 },
      { header: 'COMPS row', key: 'row', width: 11 },
      { header: 'Drive link', key: 'link', width: 46 },
    ];
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1D2D47' } };
    ws.getRow(1).alignment = { vertical: 'middle' };

    ws.addRow([]);
    ws.getCell('A2').value = comp.name || 'Untitled comp';
    ws.getCell('A2').font = { bold: true, size: 12 };

    let r = 3;
    for (const item of rows) {
      const row = ws.getRow(r);
      row.height = 78;
      row.getCell(1).value = item.group;
      row.getCell(2).value = item.label;
      row.getCell(4).value = item.file.name;
      row.getCell(5).value = item.compsRow || '';
      const link = 'https://drive.google.com/file/d/' + item.file.id + '/view';
      row.getCell(6).value = { text: link, hyperlink: link };
      row.getCell(6).font = { color: { argb: 'FF1155CC' }, underline: true };
      row.commit();

      const ext = phXlsxExt(item.file.mimeType, item.file.name);
      if (ext) {
        try {
          const buf = await driveDownloadBuffer(item.file.id);
          const id = wb.addImage({ buffer: buf, extension: ext });
          /* Inset by a couple of pixels so the image does not paint over the
             cell's own gridlines and read as a merged block. */
          ws.addImage(id, {
            tl: { col: 2.05, row: r - 1 + 0.05 },
            ext: { width: 140, height: 95 },
          });
        } catch (e) { row.getCell(3).value = '(could not embed)'; }
      } else {
        row.getCell(3).value = '(not an Excel-embeddable format)';
      }
      r++;
    }

    const buf = await wb.xlsx.writeBuffer();
    const name = 'CompPhotos_' + (phSanitize(comp.name) || 'comp').replace(/\s+/g, '_')
      + '_' + todayISO() + '.xlsx';

    const trackerId = STATE.drive && STATE.drive.trackerFolderId;
    if (trackerId && driveConnected()) {
      const hits = await driveList(
        `'${phLit(trackerId)}' in parents and name='${phLit(name)}' and trashed=false`, 'id,name');
      await driveUpload(trackerId, name,
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        new Blob([buf]), hits.length ? hits[0].id : '');
      toast('Photo index saved to Rent Comps Tracker/' + name);
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([buf], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }));
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast('Photo index downloaded');
    }
  } catch (e) {
    toast('Photo index failed: ' + ((e && e.message) || e));
  }
}


// ============================================================================
// SUBJECT PHOTOS (tab 1) — 2026-11-18
// ============================================================================
/* The subject's four photos live in a DIFFERENT folder with a DIFFERENT name
   shape from a comp's, and both differences are contracts other code reads:

       <deal>/11. Pictures/subject_kitchen.jpg
       <deal>/11. Pictures/subject_bathroom.jpg
       <deal>/11. Pictures/subject_exterior.jpg
       <deal>/11. Pictures/subject_amenities.jpg   <- PLURAL, unlike a comp's amenity.jpg

   Readers: screener.js resolvePhotos('subject') (filters /^subject[_-]/, then
   pickSlot with amenities|amenity), the Rent Comps Unified skill's photo
   populator manifest, and the MF / ExStay Init UW skills, which write these
   same four names and post subject_exterior.jpg's link to Asana.

   ⚠️ `11. Pictures` IS SHARED WITH THE ORIGINAL DEAL PACKAGE. The skills say
   "write alongside, never delete" — broker photos, drone shots and OM images
   live there too. So the replace step here trashes ONLY files whose base name is
   exactly `subject_<alias>` / `subject-<alias>`. A file called `kitchen.jpg` or
   `subject_kitchen_2.jpg` in that folder is never touched.

   ⚠️ READ PATHS NEVER CREATE THE FOLDER. Opening tab 1 on a deal with no
   `11. Pictures` yet must not litter the deal folder; the first drop creates it.

   renderPhase1 replaces #phase-content wholesale on every unit-mix keystroke, so
   the card re-mounts often. The folder read is cached per (subject, deal
   folder) and only re-runs on a change of either, a reconnect, or ↻. */

const PICTURES_FOLDER_NAME = '11. Pictures';
const PHS_SLOTS = PH_SLOTS.map(s => ({
  key: s.key, label: s.label,
  file: 'subject_' + s.key,            // subject_amenities — the plural key, on purpose
  aliases: s.aliases,
}));

const PHS = {
  key: '',            // STATE.id + '|' + deal folder id the current read belongs to
  state: 'idle',      // idle | loading | ok | nodrive | nofolder | error
  err: '',
  folderId: '',       // 11. Pictures, once it exists
  slots: {},          // slotKey -> {id, name, mimeType}
  others: 0,          // images in 11. Pictures that are not one of the four
  busy: new Set(),
};

function phsKey() {
  return STATE ? (STATE.id || '') + '|' + ((STATE.drive && STATE.drive.folderId) || '') : '';
}

/** Exact `subject_<alias>` or `subject-<alias>` — never a prefix or contains match. */
function phsMatchesSlot(fileName, slot) {
  const b = phBase(fileName);
  return slot.aliases.some(a => b === 'subject_' + a || b === 'subject-' + a);
}

/* screener.js caches each strip for the session ('none' included). After a write
   that strip is stale, so drop it; the Screener re-reads on its next paint. */
function phForgetScreener(cacheKey) {
  try {
    const sc = window.SCREENER && window.SCREENER.state;
    if (sc && sc.photos) delete sc.photos[cacheKey];
  } catch (e) { /* Screener not loaded — nothing cached */ }
}

async function phsLoad() {
  PHS.key = phsKey();
  PHS.slots = {};
  PHS.others = 0;
  PHS.folderId = '';
  PHS.err = '';
  if (!driveConnected()) { PHS.state = 'nodrive'; return; }
  if (!STATE.drive || !STATE.drive.folderId) { PHS.state = 'nofolder'; return; }
  PHS.state = 'loading';
  const key = PHS.key;
  try {
    const folderId = await driveFindSubfolder(STATE.drive.folderId, PICTURES_FOLDER_NAME);
    if (PHS.key !== key) return;                       // user switched subject
    if (!folderId) { PHS.state = 'ok'; return; }       // normal: first drop creates it
    PHS.folderId = folderId;
    const images = await phListImages(folderId);
    if (PHS.key !== key) return;
    PHS_SLOTS.forEach(s => {
      const hit = images.find(f => phsMatchesSlot(f.name, s));
      if (hit) PHS.slots[s.key] = hit;
    });
    PHS.others = images.filter(f => !PHS_SLOTS.some(s => phsMatchesSlot(f.name, s))).length;
    PHS.state = 'ok';
  } catch (e) {
    if (PHS.key !== key) return;
    PHS.state = 'error';
    PHS.err = (e && e.message) || String(e);
  }
}

/** Upload FIRST, trash superseded subject_<slot>.* AFTER — same order as phWriteSlot. */
async function phsWriteSlot(slot, file) {
  const folderId = await driveEnsureSubfolder(STATE.drive.folderId, PICTURES_FOLDER_NAME);
  if (!folderId) throw new Error('Could not resolve ' + PICTURES_FOLDER_NAME + ' on Drive');
  const name = slot.file + '.' + phExt(file);
  const before = await phListImages(folderId);
  const sameName = before.find(f => String(f.name).toLowerCase() === name.toLowerCase());
  const buf = await file.arrayBuffer();
  const res = await driveUpload(folderId, name, file.type || 'image/jpeg',
    new Blob([buf], { type: file.type || 'image/jpeg' }), sameName ? sameName.id : '');
  const keepId = (res && res.id) || (sameName && sameName.id) || '';
  for (const f of before) {
    if (f.id === keepId) continue;
    if (!phsMatchesSlot(f.name, slot)) continue;       // deal-package files are never touched
    try { await phTrash(f.id); PH.urls.delete(f.id); } catch (e) { /* leave it */ }
  }
  if (keepId) PH.urls.delete(keepId);
  return res;
}

async function phsAccept(target, fileList) {
  if (!target || target.kind !== 'sslot') return;
  const files = Array.from(fileList || []).filter(Boolean);
  if (!files.length || !STATE) return;
  if (!driveConnected()) {
    toast('Connect Google Drive first — photos are stored in the deal folder');
    return;
  }
  if (!STATE.drive || !STATE.drive.folderId) {
    toast('Link this subject to its deal folder first (☰ → Find Drive Folder)');
    return;
  }
  const slot = PHS_SLOTS.find(s => s.key === target.slotKey);
  if (!slot) return;
  const tkey = 'sslot:' + slot.key;
  if (PHS.busy.has(tkey)) return;

  const bad = files.map(phValidate).filter(Boolean);
  const good = files.filter(f => !phValidate(f));
  if (bad.length) toast(bad[0]);
  if (!good.length) return;

  const key = phsKey();
  PHS.busy.add(tkey);
  phsPaint();
  try {
    if (good.length > 1) toast(slot.label + ' holds one photo — using ' + good[0].name);
    await phsWriteSlot(slot, good[0]);
    toast('Subject ' + slot.label.toLowerCase() + ' photo saved to ' + PICTURES_FOLDER_NAME);
    phForgetScreener('subject');
    if (phsKey() === key) await phsLoad();
  } catch (e) {
    toast('Upload failed: ' + ((e && e.message) || e));
    PHS.state = 'error';
    PHS.err = (e && e.message) || String(e);
  } finally {
    PHS.busy.delete(tkey);
    phsPaint();
    phsLoadThumbs();
  }
}

async function phsDelete(fileId) {
  if (!fileId) return;
  const slot = PHS_SLOTS.find(s => PHS.slots[s.key] && PHS.slots[s.key].id === fileId);
  const f = slot ? PHS.slots[slot.key] : null;
  const ch = await phRemovePhoto(fileId, 'Subject — ' + (slot ? slot.label + ' (' + f.name + ')' : 'photo'));
  if (!ch) return;
  phForgetScreener('subject');
  await phsLoad();
  phsPaint();
}

function phsSlotTileHtml(slot) {
  const f = PHS.slots[slot.key];
  const busy = PHS.busy.has('sslot:' + slot.key);
  const url = f ? PH.urls.get(f.id) : null;
  const target = { kind: 'sslot', slotKey: slot.key };
  const inner = busy
    ? `<div class="ph-ph">uploading…</div>`
    : f
      ? (url
        ? `<img src="${esc(url)}" alt="Subject ${esc(slot.label)}" loading="lazy" />`
        : `<div class="ph-ph">loading…</div>`)
      : `<div class="ph-ph"><span class="ph-plus">＋</span><span>drop or tap</span></div>`;
  return `<div class="ph-tile${f ? ' has' : ''}${busy ? ' busy' : ''}" ${phZoneAttrs(target)}>
    <div class="ph-shot">${inner}</div>
    ${f ? phXHtml(f.id, 'subject ' + slot.label) : ''}
    <div class="ph-cap">
      <span class="ph-name" title="${esc(f ? f.name : slot.file + '.jpg')}">${esc(slot.label)}</span>
    </div>
    <input type="file" class="ph-input" accept="image/*" ${phZoneAttrs(target)} hidden />
  </div>`;
}

function phsBodyHtml() {
  if (PHS.state === 'nodrive') {
    return `<div class="ph-empty">Connect Google Drive to add subject photos —
      they are stored in the deal folder, not in this browser.</div>`;
  }
  if (PHS.state === 'nofolder') {
    return `<div class="ph-empty">This subject has no deal folder linked yet.
      Use <b>Find Drive Folder</b> below, then the photo slots appear here.</div>`;
  }
  if (PHS.state === 'loading' || PHS.state === 'idle') {
    return `<div class="ph-empty">Reading ${esc(PICTURES_FOLDER_NAME)}…</div>`;
  }
  if (PHS.state === 'error') {
    return `<div class="ph-empty err">Could not read ${esc(PICTURES_FOLDER_NAME)}: ${esc(PHS.err)}</div>`;
  }
  const folderLink = PHS.folderId
    ? `<a href="https://drive.google.com/drive/folders/${esc(PHS.folderId)}" target="_blank" rel="noopener">open ${esc(PICTURES_FOLDER_NAME)} ↗</a>`
    : `<span>${esc(PICTURES_FOLDER_NAME)} is created on the first drop</span>`;
  const others = PHS.others
    ? `<span title="Deal-package images in the same folder. This card never moves or deletes them.">${PHS.others} other image${PHS.others === 1 ? '' : 's'} in the folder, left as they are</span>`
    : '';
  return `<div class="ph-strip">${PHS_SLOTS.map(phsSlotTileHtml).join('')}</div>
    <div class="phs-meta">${folderLink}${others}</div>`;
}

function phsCardHtml() {
  const have = PHS_SLOTS.filter(s => PHS.slots[s.key]).length;
  return `<div class="card" id="phs-card">
    <div class="card-head" title="Saved to the deal folder as 11. Pictures/subject_<slot>.<ext> — the names the Screener, the proforma photo populator and the Init UW skills all read.">
      <span class="grow">Subject Photos</span>
      <span class="head-stat" id="phs-stat">${PHS.state === 'ok' ? have + '/4' : ''}</span>
      <button class="btn small" id="phs-refresh" title="Re-read 11. Pictures from Drive">↻</button>
    </div>
    <div class="card-body">
      <div class="card-hint">One photo each, the four the COMPS tab's subject photo boxes hold.
        Drag in or tap to pick; each is saved straight to <code>${esc(PICTURES_FOLDER_NAME)}/</code>
        in the deal folder as <code>subject_&lt;slot&gt;</code>.</div>
      <div id="phs-body">${phsBodyHtml()}</div>
    </div>
  </div>`;
}

function phsPaint() {
  const card = document.getElementById('phs-card');
  if (!card) return;
  const body = document.getElementById('phs-body');
  if (body) body.innerHTML = phsBodyHtml();
  const stat = document.getElementById('phs-stat');
  if (stat) stat.textContent = PHS.state === 'ok'
    ? PHS_SLOTS.filter(s => PHS.slots[s.key]).length + '/4' : '';
  phWireZones(card, { accept: phsAccept, del: phsDelete, xlsx: false });
}

async function phsLoadThumbs() {
  const key = PHS.key;
  for (const s of PHS_SLOTS) {
    const f = PHS.slots[s.key];
    if (!f || PH.urls.has(f.id)) continue;
    if (PHS.key !== key) return;
    try { await phObjectUrl(f); } catch (e) { continue; }
    if (PHS.key === key && document.getElementById('phs-card')) phsPaint();
  }
}

function phsReload() {
  const key = phsKey();
  PHS.state = 'loading';
  phsPaint();
  phsLoad().then(() => {
    if (PHS.key !== key) return;
    phsPaint();
    phsLoadThumbs();
  });
}

/** Insert the card above the Drive card on tab 1 and read (or reuse) the folder. */
function phsMount() {
  const host = document.getElementById('phase-content');
  if (!host || !STATE) return;
  if (document.getElementById('phs-card')) return;
  const anchor = document.getElementById('p1-drive-card');
  if (anchor) anchor.insertAdjacentHTML('beforebegin', phsCardHtml());
  else host.insertAdjacentHTML('beforeend', phsCardHtml());
  const card = document.getElementById('phs-card');
  if (!card) return;
  phGuardCardDrop(card);
  const r = document.getElementById('phs-refresh');
  if (r) r.onclick = (ev) => { ev.preventDefault(); phsReload(); };

  const stale = PHS.key !== phsKey()
    || PHS.state === 'idle' || PHS.state === 'error'
    || (PHS.state === 'nodrive' && driveConnected())
    || (PHS.state === 'nofolder' && STATE.drive && STATE.drive.folderId);
  if (stale) {
    /* A different subject must not flash the previous one's photos. */
    if (PHS.key !== phsKey()) { PHS.slots = {}; PHS.others = 0; PHS.folderId = ''; }
    phsReload();
  } else {
    phsPaint();
    phsLoadThumbs();
  }
}

(function () {
  const inner = window.renderPhase1;
  if (typeof inner !== 'function') {
    console.warn('photos: renderPhase1 missing — subject photo card not mounted');
    return;
  }
  window.renderPhase1 = function () {
    inner.apply(this, arguments);
    try { phsMount(); } catch (e) { console.error('subject photos card', e); }
  };
})();

// -------------------------------------------------------------------- mounting

/**
 * Append the card to the comp editor and kick off the read.
 * Called after renderCompEditor has replaced #phase-content wholesale, which is
 * why nothing here can be wired once at boot.
 */
function phMountCompEditor(compId) {
  const host = document.getElementById('phase-content');
  const comp = getComp(compId);
  if (!host || !comp) return;
  if (document.getElementById('ph-card')) return;

  /* Switching comps must not show the previous comp's photos for a frame. */
  const switched = PH.compId !== compId;
  if (switched) { PH.compId = compId; PH.state = 'loading'; PH.slots = {}; PH.plans = []; }

  host.insertAdjacentHTML('beforeend', phCardHtml(comp));
  const card = document.getElementById('ph-card');
  if (!card) return;
  phGuardCardDrop(card);
  phWireZones(card);

  phLoad(comp).then(() => {
    if (PH.compId !== compId) return;
    if (!document.getElementById('ph-card')) return;
    phPaint();
    phLoadThumbs();
  });
}

/* Same trick screener.js uses on renderPhase3 and paste-export.js on
   renderPhase4: renderCompEditor is a global function declaration in ui.js, so
   wrapping window.renderCompEditor re-points its existing call sites without
   re-emitting a 58 KB file. Deleting photos.js + photos.css removes the feature
   whole. */
(function () {
  const inner = window.renderCompEditor;
  if (typeof inner !== 'function') {
    console.warn('photos: renderCompEditor missing — photo card not mounted');
    return;
  }
  window.renderCompEditor = function (compId) {
    inner.apply(this, arguments);
    try { phMountCompEditor(compId); } catch (e) { console.error('photos card', e); }
  };
})();

// ------------------------------------------------- Market Rents (screener.js) drops

/* Owner, 2026-11-24: "if there are missing photos, can I drag and drop a photo onto the page over the no photo
   thumbnail". The Market Rents strips (subject left, comp right) call this for a drop or a click-to-pick on an
   EMPTY tile. Same files, folders and rules as the tab-1 / tab-2 cards — it reuses their writers:
     subject -> 11. Pictures/subject_<slot>.<ext>      (phsWriteSlot)
     comp    -> 3. Comps/<comp folder>/<slot>.<ext>    (phWriteSlot; amenities -> amenity.<ext>)
   The comp folder is resolved with phCompFolder(comp, false) FIRST (exact name, else the one unambiguous loose
   match) and only created, under the comp's exact name, when there is none. Both cards' caches and the Screener's
   strip cache are invalidated so every view re-reads Drive. Returns true when a photo was saved. */
const PH_SC_BUSY = new Set();
async function phScreenerDrop(kind, comp, slotKey, fileList) {
  const files = Array.from(fileList || []).filter(Boolean);
  if (!files.length || !STATE) return false;
  if (!driveConnected()) {
    toast('Connect Google Drive first — photos are stored in the deal folder');
    return false;
  }
  if (!STATE.drive || !STATE.drive.folderId) {
    toast('Link this subject to its deal folder first (☰ → Find Drive Folder)');
    return false;
  }
  const isSubject = kind === 'subject';
  const slot = (isSubject ? PHS_SLOTS : PH_SLOTS).find(s => s.key === slotKey);
  if (!slot) return false;
  if (!isSubject && (!comp || !phSanitize(comp.name))) {
    toast('Give this comp a name first — the folder is named after it');
    return false;
  }
  const bkey = kind + ':' + (isSubject ? '' : comp.compId) + ':' + slot.key;
  if (PH_SC_BUSY.has(bkey)) return false;

  const bad = files.map(phValidate).filter(Boolean);
  const good = files.filter(f => !phValidate(f));
  if (bad.length) toast(bad[0]);
  if (!good.length) return false;
  if (good.length > 1) toast(slot.label + ' holds one photo — using ' + good[0].name);

  PH_SC_BUSY.add(bkey);
  try {
    if (isSubject) {
      await phsWriteSlot(slot, good[0]);
      toast('Subject ' + slot.label.toLowerCase() + ' photo saved to ' + PICTURES_FOLDER_NAME);
      phForgetScreener('subject');
      PHS.state = 'idle';                               // tab 1 re-reads on its next mount
    } else {
      const existing = await phCompFolder(comp, false);
      await phWriteSlot(comp, slot, good[0], existing);
      toast(comp.name + ' — ' + slot.label.toLowerCase() + ' photo saved to Drive');
      phForgetScreener('comp:' + comp.compId);
      if (PH.compId === comp.compId) { PH.compId = null; PH.state = 'idle'; }   // tab 2 re-reads
    }
    return true;
  } catch (e) {
    toast('Upload failed: ' + ((e && e.message) || e));
    return false;
  } finally {
    PH_SC_BUSY.delete(bkey);
  }
}

/* Exposed for the node harness (Accessories/photos_harness.js). Same shape as
   window.SCREENER — the testable pieces, not the whole module. */
window.PHOTOS = {
  SLOTS: PH_SLOTS, PH: PH,
  sanitize: phSanitize, ext: phExt, base: phBase, matchesSlot: phMatchesSlot,
  planFolderName: phPlanFolderName, plansOf: phPlansOf,
  validate: phValidate, xlsxExt: phXlsxExt,
  load: phLoad, accept: phAccept, writeSlot: phWriteSlot,
  writePlanPhoto: phWritePlanPhoto, compFolder: phCompFolder,
  bodyHtml: phBodyHtml, cardHtml: phCardHtml, mount: phMountCompEditor,
  // subject (tab 1)
  SUBJECT_SLOTS: PHS_SLOTS, PHS: PHS, subjectMatchesSlot: phsMatchesSlot,
  subjectLoad: phsLoad, subjectAccept: phsAccept, subjectWriteSlot: phsWriteSlot,
  subjectBodyHtml: phsBodyHtml, subjectCardHtml: phsCardHtml, subjectMount: phsMount,
  // Market Rents (screener.js)
  screenerDrop: phScreenerDrop, guardDrop: phGuardCardDrop,
  removePhoto: phRemovePhoto, forgetAfterRemove: phForgetAfterRemove, REMOVED_FOLDER: PH_REMOVED_FOLDER,
};
