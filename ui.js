/* ============================================================================
   Rent Comps Tracker — ui.js
   Home screen, tab shell, and tabs 1–3 (Subject / Comps / Market Rents).
   Tab 4 (Export) lives in export.js.

   Rendering convention: build HTML with esc()'d values, then wire behaviour
   with delegated listeners keyed off data-* attributes. Text inputs mutate
   state on `input` and never re-render their own row, so typing is never
   interrupted; anything that changes a derived number calls a targeted
   refresh helper instead of a full re-render.
   ========================================================================= */

'use strict';

let CURRENT_PHASE = 1;
let OPEN_COMP_ID = null;      // when set, tab 2 shows the comp editor
const COLLAPSED = new Set();  // ui-only: collapsed row/card keys

// ============================================================================
// Field rendering
// ============================================================================

/* Computations a `derived` field can name. Keyed by string so the field tables
   stay plain data and can be regenerated from the schema later. */
const DERIVED = {
  occPct(r) {
    const p = occPctOf(r);
    return p == null ? '' : Number(p.toFixed(1)) + '%';
  },
};

function fieldHtml(f, obj, path) {
  const v = obj[f.key] == null ? '' : obj[f.key];
  const dsa = `data-fpath="${esc(path)}" data-fkey="${esc(f.key)}"`;
  let control;

  if (f.type === 'select') {
    const opts = ['<option value=""></option>'].concat(
      optionsFor(f).map(o => `<option value="${esc(o)}"${o === v ? ' selected' : ''}>${esc(o)}</option>`)
    ).join('');
    control = `<select ${dsa}>${opts}</select>`;
  } else if (f.type === 'derived') {
    /* Read-only, computed from the row's other values — it occupies a real
       column so the desktop table can show a number the analyst never types.
       `data-fkey` is deliberately absent: the field-edit delegation keys off it,
       and a derived cell must never be treated as an input target. */
    const fn = DERIVED[f.compute];
    const out = fn ? fn(obj) : '';
    control = `<div class="derived" data-fpath="${esc(path)}" data-fderived="${esc(f.compute)}">${
      out === '' || out == null ? '<span class="muted">—</span>' : esc(out)}</div>`;
  } else if (f.type === 'textarea') {
    control = `<textarea ${dsa} rows="2">${esc(v)}</textarea>`;
  } else if (f.type === 'category') {
    control = categoryPickerHtml(v, path);
  } else {
    const t = f.type === 'number' ? 'number' : (f.type || 'text');
    const extra = [
      f.step ? `step="${esc(f.step)}"` : (t === 'number' ? 'step="any"' : ''),
      f.maxlength ? `maxlength="${esc(f.maxlength)}"` : '',
      t === 'number' ? 'inputmode="decimal"' : '',
      t === 'tel' ? 'inputmode="tel"' : '',
    ].filter(Boolean).join(' ');
    control = `<input type="${t}" ${extra} ${dsa} value="${esc(v)}" />`;
  }

  /* The note rides as a tooltip on the label rather than a line under the input.
     Nine fields carry one, and rendered inline they added ~9 lines of prose to
     a card that has to fit on one screen. The label gets a dotted underline so
     there is still a visible cue that an explanation exists. */
  const hint = f.note ? ` title="${esc(f.note)}"` : '';
  return `<div class="field" data-row="${esc(f.row || '')}" data-fld="${esc(f.key)}">
    <label${hint}${f.note ? ' class="has-note"' : ''}>${esc(f.label)}</label>
    ${control}
  </div>`;
}

/** Consecutive fields sharing a `row` tag render side by side. */
function fieldsHtml(fields, obj, path) {
  const out = [];
  let i = 0;
  while (i < fields.length) {
    const f = fields[i];
    if (f.row) {
      const group = [];
      while (i < fields.length && fields[i].row === f.row) { group.push(fields[i]); i++; }
      out.push(`<div class="field-row">${group.map(g => fieldHtml(g, obj, path)).join('')}</div>`);
    } else {
      out.push(fieldHtml(f, obj, path));
      i++;
    }
  }
  return out.join('');
}

/**
 * Which proforma template this deal is underwritten on.
 *
 * It is not cosmetic and it is not a label: it selects the COMPS row map for the
 * WHOLE record. MF v45 puts the attribute header on row 200, ExStay v38 on 114,
 * so every physical/amenity/fee cell the export and the paste-mirror write moves
 * with this control. That is why it sits at the top of tab 1 rather than in a
 * settings drawer, and why switching it warns first.
 *
 * Switching does NOT touch captured data — the field KEYS are identical across
 * both families (same 20 physical / 59 amenity vocabulary, copied verbatim
 * between the two templates), only the rows differ. So a record switched by
 * mistake loses nothing; switch it back and it lands on the original rows again.
 */
function familyPickerHtml(current) {
  return `<div class="kv fam-row"><span class="k" title="Selects the COMPS row map for this whole record.">Template</span>
    <span class="v"><div class="cat-picker fam-picker" data-fampicker="1">`
    + FAMILIES.map(f => `<button type="button" class="${current === f ? 'on' : ''}" data-fam="${esc(f)}"
         title="${esc(f === 'MF' ? 'Multifamily — SHIR_MF_Template' : 'Extended Stay — SHIR_ExStay_Template')}: ${
           esc((schemaFor(f).compsTab || {}).templateVersion || '')}">${esc(f)}</button>`).join('')
    + `</div></span></div>`;
}

function wireFamilyPicker(root) {
  const wrap = root.querySelector('[data-fampicker]');
  if (!wrap) return;
  wrap.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-fam]');
    if (!btn || !STATE) return;
    const next = normFamily(btn.getAttribute('data-fam'));
    if (next === familyOf(STATE)) return;
    const tv = (schemaFor(next).compsTab || {}).templateVersion || next;
    /* Worth a confirm: it silently re-points every comp cell this record will
       ever write, and the change is invisible until someone opens the export. */
    const NL = String.fromCharCode(10);
    if (!confirm('Switch this deal to ' + next + ' (' + tv + ')?' + NL + NL
        + 'Captured values are kept — the field names are the same on both '
        + 'templates — but every COMPS row the export and paste-mirror write '
        + 'will move to the ' + next + ' layout.')) return;
    STATE.family = next;
    saveState();
    renderPhase1();
    toast('Template set to ' + next + ' — ' + tv);
  });
}

function categoryPickerHtml(current, path) {
  return `<div class="cat-picker" data-catpicker="${esc(path)}">`
    + CATEGORIES.map(c => `<button type="button" class="${esc(c.key)}${current === c.key ? ' on' : ''}"
         data-cat="${esc(c.key)}" title="${esc(c.hint)}">${esc(c.symbol)} ${esc(c.label)}</button>`).join('')
    + `</div>`;
}

/**
 * Resolve a dotted path like "comp:<id>" / "subject" / "comp:<id>.fees"
 * to the live object the inputs should write into.
 */
function resolveFieldTarget(path) {
  if (!STATE) return null;
  if (path === 'subject') return STATE.subject;
  /* The subject's attribute band (2026-11-17): 'subject.physical' /
     'subject.amenities' / 'subject.fees', the same bags a comp carries. Only
     those three — any other dotted key is not a field target. */
  const sm = String(path).match(/^subject\.(physical|amenities|fees)$/);
  if (sm) return STATE.subject ? STATE.subject[sm[1]] : null;
  const m = String(path).match(/^comp:([^.]+)(?:\.(\w+))?$/);
  if (m) {
    const c = getComp(m[1]);
    if (!c) return null;
    return m[2] ? c[m[2]] : c;
  }
  return null;
}

/** One delegated handler covers every generated field input on the page. */
function wireFieldDelegation(root) {
  root.addEventListener('input', (ev) => {
    const el = ev.target.closest('[data-fpath][data-fkey]');
    if (!el) return;
    const target = resolveFieldTarget(el.getAttribute('data-fpath'));
    if (!target) return;
    target[el.getAttribute('data-fkey')] = el.value;
    saveState();
    afterFieldEdit(el);
  });
  root.addEventListener('change', (ev) => {
    const el = ev.target.closest('select[data-fpath][data-fkey]');
    if (!el) return;
    const target = resolveFieldTarget(el.getAttribute('data-fpath'));
    if (!target) return;
    target[el.getAttribute('data-fkey')] = el.value;
    saveState();
    afterFieldEdit(el);
  });
  root.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.cat-picker button[data-cat]');
    if (!btn) return;
    const wrap = btn.closest('.cat-picker');
    const target = resolveFieldTarget(wrap.getAttribute('data-catpicker'));
    if (!target) return;
    const cat = btn.getAttribute('data-cat');
    target.category = target.category === cat ? '' : cat;
    saveState();
    $$('button', wrap).forEach(b => b.classList.toggle('on', b.getAttribute('data-cat') === target.category));
    const card = btn.closest('.comp-card, #comp-editor');
    if (card) {
      CATEGORIES.forEach(c => card.classList.remove('cat-' + c.key));
      if (target.category) card.classList.add('cat-' + target.category);
    }
    toast(target.category ? 'Comp type: ' + target.category : 'Comp type cleared');
  });
}

/** Cheap targeted refresh after any edit that can move a derived number. */
function afterFieldEdit(el) {
  const key = el.getAttribute('data-fkey');
  if (key === 'name') {
    if (el.getAttribute('data-fpath') === 'subject' && STATE) {
      STATE.name = STATE.subject.name || STATE.name;
      const h = $('#header-title');
      if (h) h.textContent = STATE.name;
    }
    const bar = el.closest('#comp-editor') && $('#comp-editor-title');
    if (bar) bar.textContent = resolveFieldTarget(el.getAttribute('data-fpath')).name || 'Untitled comp';
  }
}

// ============================================================================
// Unit-mix rows (shared by the subject and every comp)
// ============================================================================

const UMIX_COMMON = [
  { key: 'plan',  label: 'Floor Plan',  type: 'text' },
  { key: 'beds',  label: 'Beds',  type: 'number', row: 'bb' },
  { key: 'baths', label: 'Baths', type: 'number', row: 'bb', step: '0.5' },
  { key: 'sqft',  label: 'SF',    type: 'number', row: 'sc' },
  { key: 'count', label: '# Units', type: 'number', row: 'sc' },
];
const UMIX_COMP_EXTRA = [
  { key: 'ask_rent',   label: 'Ask $/Mo', type: 'number', row: 'ro' },
  { key: 'occ_pct',    label: 'Occ %',    type: 'number', row: 'ro' },
  /* Finish level of the plan being quoted. The subject unit mix has carried this
     since v0.1; a comp needs it just as much, because an asking rent means a
     different thing depending on whether the unit is renovated. Tracker-only —
     the COMPS unit rows have no finish column — but it rides the export and the
     Unit Mix sheet, so a reviewer can see which quotes are comparable. */
  { key: 'status',     label: 'Status',   type: 'select', options_ref: 'unitStatus', note: 'Finish level of the units being quoted (Original / Partial / Reno). Template v81 and later have a Finish column (O / P / R) in each comp block: Import from Proforma reads it, and the Market Rents comp list shows it. It also travels in the export JSON and the Unit Mix sheet so a renovated quote is not read as an original one.' },
  /* Short label because it is now a column heading, printed once above the
     table rather than beside each input. The example lives in the tooltip. */
  { key: 'concession', label: 'Concession', type: 'text', note: 'Per-plan concession as advertised, e.g. "1 mo free". Free text — the property-level Concession $ on Property Basics is what reaches the COMPS tab.' },
  { key: 'notes',      label: 'Notes',    type: 'text' },
];
const UMIX_SUBJECT_EXTRA = [
  /* '# Units' above is the TOTAL for this plan+finish, vacants included, so it
     ties to DASH!E10. This is how many of them are down. Leave it blank when you
     do not know — blank means "unrecorded" and weights the rent average by the
     full count; a 0 asserts the plan is fully leased. */
  { key: 'vacant_count', label: 'Vac', type: 'number', row: 'vo', note: 'How many of the # Units are vacant. # Units is the TOTAL for this plan and finish (occupied + vacant), so it ties to the proforma\'s unit count. Leave blank if unknown — blank means unrecorded, 0 asserts the plan is fully leased.' },
  { key: '_occ', label: 'Occ %', type: 'derived', compute: 'occPct', row: 'vo', note: 'Occupied share of this row, computed from # Units and Vac. The in-place average rent is weighted by OCCUPIED units, because Current $/Mo is an average over leased units only.' },
  { key: 'current_rent', label: 'Current $/Mo', type: 'number', row: 'ro' },
  { key: 'status',       label: 'Status',       type: 'select', options_ref: 'unitStatus', row: 'ro' },
];

function unitRowSummary(r, kind) {
  const bits = [];
  bits.push(r.plan || '(unnamed plan)');
  if (r.beds !== '' || r.baths !== '') bits.push(num(r.beds) + 'x' + num(r.baths));
  if (num(r.sqft) > 0) bits.push(int(r.sqft) + ' SF');
  if (num(r.count) > 0) bits.push(int(r.count) + 'u');
  /* On a phone this bar IS the row, so the occupancy has to appear here or it is
     invisible until the row is opened. Shown as the vacancy count because that
     is the number that was typed; the percentage is in the open row. */
  if (kind === 'subject' && hasVacancyFigure(r) && num(r.vacant_count) > 0) {
    bits.push(int(r.vacant_count) + ' vac');
  }
  const rent = kind === 'subject' ? num(r.current_rent) : num(r.ask_rent);
  if (rent > 0) {
    bits.push(money(rent));
    if (num(r.sqft) > 0) bits.push('$' + (rent / num(r.sqft)).toFixed(2) + '/SF');
  }
  /* Finish belongs in the collapsed summary: on a phone the bar IS the row, and
     a renovated asking rent read as an original one is a real mis-comparison. */
  if (r.status) bits.push(r.status);
  return bits.join(' · ');
}

/**
 * One plan per line.
 *
 * The accordion stays in the markup because a nine-column row cannot fit a
 * 375px phone: below 900px the bar is the row and the fields drop open beneath
 * it. At desktop widths CSS hides the bar, forces every body open, and lays the
 * fields out as one table line under a single shared header — so the labels are
 * printed once at the top instead of once per plan.
 */
function unitRowHtml(r, idx, kind, listPath) {
  const bk = bucketFor(r.beds, r.baths);
  const b = bk ? bucketByKey(bk) : null;
  const collapsedKey = 'u:' + r.id;
  const isCollapsed = !COLLAPSED.has('open:' + r.id);
  const fields = UMIX_COMMON.concat(kind === 'subject' ? UMIX_SUBJECT_EXTRA : UMIX_COMP_EXTRA);
  return `<div class="urow${isCollapsed ? ' collapsed' : ''}${bk ? '' : ' no-bucket'}"
       data-urow="${esc(r.id)}" data-ulist="${esc(listPath)}" data-ckey="${esc(collapsedKey)}">
    <div class="urow-bar" data-utoggle="${esc(r.id)}">
      <span class="chev">${isCollapsed ? '▶' : '▼'}</span>
      <span class="sum">${esc(unitRowSummary(r, kind))}</span>
      <span class="bucket">${b ? esc(b.short) : '?'}</span>
    </div>
    <div class="urow-body">
      <div class="urow-sec" title="COMPS section this plan lands in">${b ? esc(b.short) : '?'}</div>
      ${fieldsHtml(fields, r, 'unit:' + listPath + ':' + r.id)}
      <div class="urow-acts">
        <button class="icon-btn" data-udup="${esc(r.id)}" title="Duplicate this plan" aria-label="Duplicate plan">⧉</button>
        <button class="icon-btn danger" data-udel="${esc(r.id)}" title="Delete this plan" aria-label="Delete plan">✕</button>
      </div>
      ${bk ? '' : '<div class="note" style="color:#b91c1c">Enter Beds (and Baths) so this plan lands in a COMPS section — unassigned plans are left out of the export.</div>'}
    </div>
  </div>`;
}

/** Column headings for the desktop table form — printed once, not per row. */
function unitMixHeadHtml(kind) {
  const fields = UMIX_COMMON.concat(kind === 'subject' ? UMIX_SUBJECT_EXTRA : UMIX_COMP_EXTRA);
  return `<div class="umix-head">`
    + `<div title="COMPS section, from Beds/Baths">Sec</div>`
    + fields.map(f => `<div>${esc(f.label)}</div>`).join('')
    + `<div></div></div>`;
}

/* One definition, used by both the initial render and the live refresh. These
   were two copies of the same markup and had already drifted once. */
function unitMixSummaryInner(list) {
  const t = unitMixTotals(list);
  const grouped = groupByBucket(list);
  const chips = BUCKETS.filter(b => (grouped[b.key] || []).length)
    .map(b => `${b.short}:${(grouped[b.key] || []).length}`).join('  ');
  const unassigned = grouped.unassigned.length;
  return `${list.length} plan${list.length === 1 ? '' : 's'} · ${int(t.units)} units · ${int(t.sf)} SF`
    + (t.avgSf > 0 ? ' · avg ' + int(t.avgSf) + ' SF' : '')
    + (t.avgRent > 0 ? ' · avg ' + money(t.avgRent) : '')
    /* Vacancy is stated only when something recorded it, and it names how much
       of the mix it covers — a 3%-vacant reading over 2 of 12 plans is not a
       property-level vacancy and must not read like one. */
    + (t.occPct == null ? ''
       : ' · ' + Number(t.occPct.toFixed(1)) + '% occ' + (int(t.vacant) !== '0' ? ' (' + int(t.vacant) + ' vac)' : ''))
    + (chips ? '<div class="tiny muted">' + esc(chips) + '</div>' : '')
    + (unassigned ? '<div class="tiny" style="color:#b91c1c">' + unassigned + ' plan(s) not assigned to a COMPS section</div>' : '');
}

function unitMixBlockHtml(list, kind, listPath) {
  return `<div class="umix-summary" data-umix-summary="${esc(listPath)}">${unitMixSummaryInner(list)}</div>
    <div class="umix-table umix-${esc(kind)}" data-umix-rows="${esc(listPath)}">
      ${list.length ? unitMixHeadHtml(kind) : ''}
      ${list.map((r, i) => unitRowHtml(r, i, kind, listPath)).join('') || '<div class="muted small">No floor plans yet.</div>'}
    </div>
    <div class="btn-row" style="margin-top:7px">
      <button class="btn small primary" data-uadd="${esc(listPath)}">+ Floor Plan</button>
    </div>`;
}

function resolveUnitList(listPath) {
  if (!STATE) return null;
  if (listPath === 'subject') return STATE.subjectUnitMix;
  const m = String(listPath).match(/^comp:(.+)$/);
  if (m) { const c = getComp(m[1]); return c ? c.unitMix : null; }
  return null;
}

/** Unit-row inputs use their own path form: "unit:<listPath>:<rowId>". */
function resolveUnitFieldTarget(path) {
  const m = String(path).match(/^unit:(.+):([^:]+)$/);
  if (!m) return null;
  const list = resolveUnitList(m[1]);
  if (!list) return null;
  return list.find(r => r.id === m[2]) || null;
}

function wireUnitMixDelegation(root) {
  // Field edits inside unit rows.
  const handler = (ev) => {
    const el = ev.target.closest('[data-fpath^="unit:"][data-fkey]');
    if (!el) return;
    const row = resolveUnitFieldTarget(el.getAttribute('data-fpath'));
    if (!row) return;
    row[el.getAttribute('data-fkey')] = el.value;
    saveState();
    refreshUnitRowChrome(el);
  };
  root.addEventListener('input', handler);
  root.addEventListener('change', handler);

  root.addEventListener('click', (ev) => {
    const bar = ev.target.closest('[data-utoggle]');
    if (bar) {
      const id = bar.getAttribute('data-utoggle');
      const wrap = bar.closest('.urow');
      const nowOpen = wrap.classList.contains('collapsed');
      wrap.classList.toggle('collapsed', !nowOpen);
      if (nowOpen) COLLAPSED.add('open:' + id); else COLLAPSED.delete('open:' + id);
      const ch = $('.chev', bar);
      if (ch) ch.textContent = nowOpen ? '▼' : '▶';
      return;
    }
    const add = ev.target.closest('[data-uadd]');
    if (add) {
      const listPath = add.getAttribute('data-uadd');
      const list = resolveUnitList(listPath);
      if (!list) return;
      const r = listPath === 'subject' ? newSubjectUnitRow() : newUnitRow();
      list.push(r);
      COLLAPSED.add('open:' + r.id);
      saveState();
      rerenderUnitMix(listPath);
      return;
    }
    const del = ev.target.closest('[data-udel]');
    if (del) {
      const wrap = del.closest('.urow');
      const listPath = wrap.getAttribute('data-ulist');
      const list = resolveUnitList(listPath);
      const id = del.getAttribute('data-udel');
      const i = list.findIndex(r => r.id === id);
      if (i >= 0) { list.splice(i, 1); saveState(); rerenderUnitMix(listPath); }
      return;
    }
    const dup = ev.target.closest('[data-udup]');
    if (dup) {
      const wrap = dup.closest('.urow');
      const listPath = wrap.getAttribute('data-ulist');
      const list = resolveUnitList(listPath);
      const src = list.find(r => r.id === dup.getAttribute('data-udup'));
      if (src) {
        const copy = Object.assign({}, src, { id: uid() });
        list.splice(list.indexOf(src) + 1, 0, copy);
        COLLAPSED.add('open:' + copy.id);
        saveState();
        rerenderUnitMix(listPath);
      }
    }
  });
}

/** Update just the collapsed summary + bucket chip of the row being typed in. */
function refreshUnitRowChrome(inputEl) {
  const wrap = inputEl.closest('.urow');
  if (!wrap) return;
  const listPath = wrap.getAttribute('data-ulist');
  const row = resolveUnitFieldTarget(inputEl.getAttribute('data-fpath'));
  if (!row) return;
  const kind = listPath === 'subject' ? 'subject' : 'comp';
  const sum = $('.sum', wrap);
  if (sum) sum.textContent = unitRowSummary(row, kind);
  const bk = bucketFor(row.beds, row.baths);
  const short = bk ? bucketByKey(bk).short : '?';
  const chip = $('.bucket', wrap);          // phone: lives in the accordion bar
  if (chip) chip.textContent = short;
  const sec = $('.urow-sec', wrap);         // desktop: its own table column
  if (sec) sec.textContent = short;
  /* Derived cells read other fields on the same row, so they go stale on any
     keystroke — recompute them all rather than tracking which input feeds which. */
  $$('.derived[data-fderived]', wrap).forEach(node => {
    const fn = DERIVED[node.getAttribute('data-fderived')];
    const out = fn ? fn(row) : '';
    node.innerHTML = (out === '' || out == null) ? '<span class="muted">—</span>' : esc(out);
  });
  wrap.classList.toggle('no-bucket', !bk);
  refreshUnitMixSummary(listPath);
  if (CURRENT_PHASE === 3) renderPhase3();
}

function refreshUnitMixSummary(listPath) {
  const node = $(`[data-umix-summary="${listPath}"]`);
  if (!node) return;
  const list = resolveUnitList(listPath);
  if (!list) return;
  node.innerHTML = unitMixSummaryInner(list);
}

function rerenderUnitMix(listPath) {
  const host = $(`[data-umix-host="${listPath}"]`);
  if (!host) { renderCurrentPhase(); return; }
  const list = resolveUnitList(listPath);
  const kind = listPath === 'subject' ? 'subject' : 'comp';
  host.innerHTML = unitMixBlockHtml(list, kind, listPath);
  if (CURRENT_PHASE === 3) renderPhase3();
}

// ============================================================================
// Tri-state Y / N / blank
// ============================================================================


/**
 * The Physical / Amenities capture grids.
 *
 * Until 2026-09-16 these were a flat triHtml() over 9 fields each — which was the
 * whole vocabulary back on template v9, and only a third of it from v41 on. The
 * band actually carries 20 physical and 59 amenity fields in 4 and 11 sub-groups,
 * and the other 50 simply had nowhere to be typed.
 *
 * Two things follow from that and are load-bearing here:
 *
 *  - A sub-group HEADING is emitted whenever `group` changes, so the grid reads
 *    the way the tab does. Item order IS group order — build_schema.py refuses a
 *    schema whose groups are not contiguous, precisely because a re-opened group
 *    would render twice under two headings rather than fail.
 *  - Not every field is a Y/N any more. `type` drives the control, and the three
 *    non-tri ones matter: a `count` ("# of Pools") cannot hold 'Y' — that was the
 *    v44 pool bug — and `alloc` is the one type the TEMPLATE itself declares, via
 *    a real "To Property / To City/Utility" dropdown.
 *
 * Non-tri controls carry `data-fpath`/`data-fkey`, so the existing
 * wireFieldDelegation() picks up both their `input` and `change` events and
 * writes them to the same object the tri buttons do. No new delegation.
 */
function attrHtml(items, obj, path) {
  const out = [];
  let group = null;
  items.forEach(it => {
    if (it.group !== group) {
      group = it.group;
      /* Closes the previous grid and opens the next so the heading can span the
         full width: it is a sibling of the grids, not a cell inside one. */
      if (out.length) out.push(`</div>`);
      out.push(`<div class="attr-group" title="${esc(group)} — a sub-group header on the COMPS tab">${esc(group)}</div>`);
      out.push(`<div class="tri-grid">`);
    }
    /* Through attrOut(), the same coercion the writers use, so the control shows
       what would actually be written. It matters for one real case: a record
       captured before the band was typed stores `pool: 'Y'`, and feeding that
       raw into <input type="number"> renders BLANK in a browser (an invalid
       numeric value) — the analyst would see an empty box over a captured
       answer, and the next edit would save that blank over it. attrOut turns it
       into the 1 the paste writes. Tri-state is unaffected: attrOut returns
       'Y'/'N'/'' , exactly what the buttons compare against. */
    const v = attrOut(it, obj[it.key]);
    const dsa = `data-fpath="${esc(path)}" data-fkey="${esc(it.key)}"`;
    let control;
    if (it.type === 'alloc') {
      control = `<select class="attr-sel" ${dsa}><option value=""${v === '' ? ' selected' : ''}>—</option>`
        + (it.options || []).map(o =>
            `<option value="${esc(o)}"${String(v) === o ? ' selected' : ''}>${esc(o)}</option>`).join('')
        + `</select>`;
    } else if (it.type === 'count' || it.type === 'number') {
      /* step/min differ: a count is a whole number of things and cannot be
         negative; `number` also covers Renovated - Year, so no min is imposed. */
      const extra = it.type === 'count' ? 'step="1" min="0"' : 'step="any"';
      control = `<input type="number" ${extra} inputmode="numeric" class="attr-num"
        ${dsa} value="${esc(v)}" placeholder="—" />`;
    } else if (it.type === 'text') {
      control = `<input type="text" class="attr-txt" ${dsa} value="${esc(v)}" placeholder="—" />`;
    } else {
      control = `<div class="tri" data-tri="${esc(path)}" data-trikey="${esc(it.key)}">
        <button type="button" data-triv="Y" class="${v === 'Y' ? 'on-y' : ''}">Y</button>
        <button type="button" data-triv="N" class="${v === 'N' ? 'on-n' : ''}">N</button>
        <button type="button" data-triv=""  class="${v === '' ? 'on-b' : ''}">—</button>
      </div>`;
    }
    const hint = it.lossy && it.note ? it.note : it.label;
    out.push(`<div class="lbl${it.lossy ? ' lossy' : ''}" title="${esc(hint)}">${esc(it.label)}</div>${control}`);
  });
  if (out.length) out.push(`</div>`);
  return out.join('');
}

/**
 * The fees table, shaped like the tri-state ones so the three cards in the
 * attributes row read as one thing: label on the left, its indicator on the
 * right, one line item per row. Here the indicator is the dollar input.
 */
function feeTableHtml(items, obj, path) {
  return `<div class="tri-grid fee-grid">` + items.map(f => {
    const v = obj[f.key] == null ? '' : obj[f.key];
    const hint = f.note ? esc(f.note) : esc(f.label);
    return `<div class="lbl" title="${hint}">${esc(f.label)}</div>
      <div class="fee-cell"><input type="number" step="any" inputmode="decimal"
        data-fpath="${esc(path)}" data-fkey="${esc(f.key)}" value="${esc(v)}" placeholder="—" /></div>`;
  }).join('') + `</div>`;
}

/* The default fee grid (2026-11-24): defaultFeeLines() — Amenity, Pest, Cable/Internet, Trash, V Trash, and
   Cleaning only when it has a value (else its pair is rendered hidden, for "+ Cleaning" to reveal). The Pest
   input edits the Pest named fee (data-xfi="pest", created on the first keystroke) through wireExtraFees. */
function feeGridHtml(fees, path) {
  const F = fees || {};
  const full = !(pestFeeIndex(F) >= 0) && (Array.isArray(F.extra) ? F.extra.length : 0) >= FEE_EXTRA_MAX;
  return `<div class="tri-grid fee-grid">` + defaultFeeLines(F).map(f => {
    const occ = f.occasional ? ` data-feeocc="${esc(f.key)}"` : '';
    const hid = f.hidden ? ' hidden' : '';
    const input = f.pest
      ? `<input type="number" step="any" inputmode="decimal" data-xfpath="${esc(path)}" data-xfi="pest" data-xff="amount"
          value="${esc(f.value)}" placeholder="—"${full ? ' disabled title="All ' + FEE_EXTRA_MAX + ' named mandatory fee slots are used — remove one below to add Pest"' : ''} />`
      : `<input type="number" step="any" inputmode="decimal"
          data-fpath="${esc(path)}" data-fkey="${esc(f.key)}" value="${esc(f.value)}" placeholder="—" />`;
    const hint = f.pest ? 'Pest — a mandatory monthly fee; written to an open Mandatory Fees slot on the COMPS tab under this name'
      : (f.occasional ? 'Cleaning — occasional: shown only when this property charges it' : f.label);
    return `<div class="lbl${hid}"${occ} title="${esc(hint)}">${esc(f.label)}</div>
      <div class="fee-cell${hid}"${occ}>${input}</div>`;
  }).join('') + `</div>`;
}

/* The named mandatory fees (open Mandatory Fees slots, template v76): one row per fee — its name and $/Mo — up
   to FEE_EXTRA_MAX, under the five fixed fees. The name is free text with the template's own dropdown words
   offered (datalist). Edited through one document-level handler (wireExtraFees) on data-xf* attributes. */
const FEE_HIDDEN_KEYS = ['other', 'other_label', 'pest'];   // moved into fees.extra by normalizeExtraFees()
function extraFeesHtml(fees, path) {
  const list = fees && Array.isArray(fees.extra) ? fees.extra : [];
  const pi = pestFeeIndex(fees);     // the Pest line lives in the fee grid above, not in this list
  const fixed = (SCHEMA.fees || []).filter(f => f.compsLabel).map(f => f.compsLabel.toLowerCase());
  const words = (SCHEMA.feeVocabulary || []).filter(v => fixed.indexOf(String(v).toLowerCase()) === -1 && !FEE_PEST_RE.test(String(v)))
    .concat(['Utility Bill Fee', 'Property Liability Fee', 'Community Fee']);
  const cleanHidden = String(fees && fees.cleaning != null ? fees.cleaning : '').trim() === '';
  const rows = list.map((x, i) => i === pi ? '' : `<div class="xfee-row">
      <input type="text" list="fee-extra-vocab" data-xfpath="${esc(path)}" data-xfi="${i}" data-xff="label"
        value="${esc(x.label)}" placeholder="Fee name, e.g. Property Liability Fee" aria-label="Fee name" />
      <input type="number" step="any" inputmode="decimal" data-xfpath="${esc(path)}" data-xfi="${i}" data-xff="amount"
        value="${esc(x.amount)}" placeholder="$/Mo" aria-label="$ per month" />
      <button type="button" class="xfee-del" data-xfpath="${esc(path)}" data-xfdel="${i}" title="Remove this fee">✕</button>
    </div>`).join('');
  return `<div class="xfees" data-xfees="${esc(path)}">
    <div class="sub-label" title="Mandatory monthly fees other than the ones above (Property Liability Fee, Utility Bill Fee, …). Each — and Pest — goes to an open Mandatory Fees slot on the COMPS tab (template v76: up to ${FEE_EXTRA_MAX}, Pest included), labelled with its name, and is summed into Eff. $/Mo.">Other mandatory fees <span class="muted">${list.length} / ${FEE_EXTRA_MAX}</span></div>
    ${rows}
    <button type="button" class="btn small" data-xfadd="${esc(path)}"${list.length >= FEE_EXTRA_MAX ? ' disabled' : ''}>+ Add mandatory fee</button>
    ${cleanHidden ? `<button type="button" class="btn small" data-feeshow="cleaning" title="Occasional: only when this property charges every tenant a cleaning fee">+ Cleaning</button>` : ''}
    <datalist id="fee-extra-vocab">${words.map(w => '<option value="' + esc(w) + '"></option>').join('')}</datalist>
  </div>`;
}
function wireExtraFees() {
  if (window.__xfeesWired) return;
  window.__xfeesWired = true;
  document.addEventListener('input', (ev) => {
    const el = ev.target && ev.target.closest && ev.target.closest('[data-xff]');
    if (!el) return;
    const t = resolveFieldTarget(el.getAttribute('data-xfpath'));
    if (!t) return;
    normalizeExtraFees(t);
    let xi = el.getAttribute('data-xfi');
    if (xi === 'pest') {                       // the Pest line of the fee grid: created on its first keystroke
      xi = pestFeeIndex(t);
      if (xi < 0) {
        if (el.value === '' || t.extra.length >= FEE_EXTRA_MAX) return;
        t.extra.push({ label: 'Pest', amount: '' });
        xi = t.extra.length - 1;
      }
    }
    const row = t.extra[Number(xi)];
    if (!row) return;
    row[el.getAttribute('data-xff')] = el.value;
    saveState();
  });
  document.addEventListener('click', (ev) => {
    const show = ev.target && ev.target.closest && ev.target.closest('[data-feeshow]');
    if (show) {                                // "+ Cleaning": reveal the occasional fee's grid pair
      ev.preventDefault();
      const body = show.closest('.card-body') || document;
      const pair = $$('[data-feeocc="' + show.getAttribute('data-feeshow') + '"]', body);
      pair.forEach(x => x.classList.remove('hidden'));
      const inp = pair.length ? pair[pair.length - 1].querySelector('input') : null;
      show.remove();
      if (inp) inp.focus();
      return;
    }
    const add = ev.target && ev.target.closest && ev.target.closest('[data-xfadd]');
    const del = ev.target && ev.target.closest && ev.target.closest('[data-xfdel]');
    if (!add && !del) return;
    ev.preventDefault();
    const path = add ? add.getAttribute('data-xfadd') : del.getAttribute('data-xfpath');
    const t = resolveFieldTarget(path);
    if (!t) return;
    normalizeExtraFees(t);
    if (add) {
      if (t.extra.length >= FEE_EXTRA_MAX) return;
      t.extra.push({ label: '', amount: '' });
    } else {
      t.extra.splice(Number(del.getAttribute('data-xfdel')), 1);
    }
    saveState();
    const box = (add || del).closest('[data-xfees]');
    if (!box) return;
    box.outerHTML = extraFeesHtml(t, path);
    if (add) {
      const boxes = $$('[data-xfees]').filter(b => b.getAttribute('data-xfees') === path);
      const inputs = boxes.length ? $$('input[data-xff="label"]', boxes[0]) : [];
      if (inputs.length) inputs[inputs.length - 1].focus();
    }
  });
}

function wireTriDelegation(root) {
  root.addEventListener('click', (ev) => {
    const btn = ev.target.closest('.tri button[data-triv]');
    if (!btn) return;
    const wrap = btn.closest('.tri');
    const target = resolveFieldTarget(wrap.getAttribute('data-tri'));
    if (!target) return;
    const key = wrap.getAttribute('data-trikey');
    target[key] = btn.getAttribute('data-triv');
    saveState();
    $$('button', wrap).forEach(b => {
      b.classList.remove('on-y', 'on-n', 'on-b');
      const v = b.getAttribute('data-triv');
      if (v === target[key]) b.classList.add(v === 'Y' ? 'on-y' : (v === 'N' ? 'on-n' : 'on-b'));
    });
  });
}

// ============================================================================
// Home screen
// ============================================================================

/* ---- Home list state: sort (persisted per device) + Live/Archived view ---- */
let HOME_SORT_FIELD = localStorage.getItem(HOME_SORT_FIELD_KEY) || 'modified'; // 'modified' | 'created' | 'name'
let HOME_SORT_DIR   = localStorage.getItem(HOME_SORT_DIR_KEY)   || 'desc';     // 'asc' | 'desc'
let HOME_VIEW_MODE  = 'live';                                                  // 'live' | 'archived'
/* The icon legend is a <details>, and renderHome rebuilds the whole subtree —
   so its open state has to live out here or the panel slams shut the moment the
   index refresh lands a second after you open it. */
let HOME_LEGEND_OPEN = false;
/* Bulk archive / restore (2026-11-19): the ids ticked on the home list. Lives
   out here for the same reason as the legend state — renderHome rebuilds the
   list on every index refresh. Cleared when the Live / Archived view flips. */
const HOME_SELECTED = new Set();

/** The ticked rows still on screen, as {p: local record|null, entry: index row|null}. */
function homeSelectedItems() {
  const idx = (MANIFEST_CACHE && MANIFEST_CACHE.data && MANIFEST_CACHE.data.properties) || [];
  return mergedHomeEntries()
    .filter(e => HOME_VIEW_MODE === 'archived' ? isEntryArchived(e) : !isEntryArchived(e))
    .map(e => {
      const id = e.local ? e.local.id : (e.remote && e.remote.id);
      return { id, p: e.local || null, entry: e.remote || idx.find(x => x.id === id) || null };
    })
    .filter(x => x.id && HOME_SELECTED.has(x.id));
}
function homePickBox(id, name) {
  return `<label class="pick" title="Select for bulk ${HOME_VIEW_MODE === 'archived' ? 'restore' : 'archive'}">
    <input type="checkbox" data-pick="${esc(id)}"${HOME_SELECTED.has(id) ? ' checked' : ''}
      aria-label="Select ${esc(name || 'subject')}" /></label>`;
}
function homeBulkBarHtml(visibleIds) {
  const n = visibleIds.filter(id => HOME_SELECTED.has(id)).length;
  if (!visibleIds.length) return '';
  const all = n === visibleIds.length;
  const verb = HOME_VIEW_MODE === 'archived' ? '↩ Restore' : '🗄 Archive';
  return `<div class="bulk-bar${n ? ' on' : ''}">
    <label class="pick"><input type="checkbox" id="bulk-all"${all ? ' checked' : ''}
      aria-label="Select all" /></label>
    <span class="bulk-n">${n ? n + ' selected' : 'Select all'}</span>
    ${n ? `<button class="btn small" id="bulk-clear">Clear</button>
      <button class="btn small bulk-go" id="bulk-go">${verb} ${n}</button>` : ''}
  </div>`;
}

function setHomeSort(field, dir) {
  HOME_SORT_FIELD = field;
  HOME_SORT_DIR = dir;
  localStorage.setItem(HOME_SORT_FIELD_KEY, field);
  localStorage.setItem(HOME_SORT_DIR_KEY, dir);
  renderHome();
}
function homeSortDirLabel() {
  if (HOME_SORT_FIELD === 'name') return HOME_SORT_DIR === 'asc' ? 'A → Z' : 'Z → A';
  return HOME_SORT_DIR === 'asc' ? '↑ Oldest' : '↓ Newest';
}

/**
 * Merge this device's subjects with the org-manifest entries by id ->
 * [{local, remote}]. Shared by renderHome (display) and pullAllFromDrive (bulk
 * pull) so both work off exactly the same set.
 */
function mergedHomeEntries() {
  const merged = new Map();
  Object.values(STORE.properties || {}).forEach(p => merged.set(p.id, { local: p, remote: null }));
  const remote = (MANIFEST_CACHE && MANIFEST_CACHE.data && MANIFEST_CACHE.data.properties) || [];
  remote.forEach(e => {
    const cur = merged.get(e.id) || { local: null, remote: null };
    cur.remote = e;
    merged.set(e.id, cur);
  });
  return Array.from(merged.values());
}

function entryDisplayName({ local, remote }) {
  return (local && local.name) || (remote && remote.name) || 'Untitled';
}
function entryModifiedMs({ local, remote }) {
  const s = (remote && remote.lastModified) || (local && local.updated) || '';
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}
function entryCreatedMs(e) {
  if (e.local && e.local.created) {
    const t = Date.parse(e.local.created);
    if (Number.isFinite(t)) return t;
  }
  return entryModifiedMs(e);   // index-only entries carry no creation time
}
function sortHomeEntries(entries) {
  const dir = HOME_SORT_DIR === 'asc' ? 1 : -1;
  entries.sort((a, b) => {
    let cmp;
    if (HOME_SORT_FIELD === 'name') {
      cmp = entryDisplayName(a).localeCompare(entryDisplayName(b), undefined, { sensitivity: 'base' });
    } else if (HOME_SORT_FIELD === 'created') {
      cmp = entryCreatedMs(a) - entryCreatedMs(b);
    } else {
      cmp = entryModifiedMs(a) - entryModifiedMs(b);
    }
    return cmp * dir;
  });
}

/* The org manifest wins whenever it has an opinion: it survives the
   reconcile-on-open that overwrites the local property JSON. */
function isEntryArchived({ local, remote }) {
  /* An archive change this device made that the index does not have yet
     (pendingArchives, drive.js) beats the index until it is sent. */
  const pend = typeof pendingArchiveFor === 'function' ? pendingArchiveFor((local && local.id) || (remote && remote.id)) : null;
  if (pend) return !!pend.archived;
  if (remote && remote.archived !== undefined) return !!remote.archived;
  return !!(local && local.archived);
}

function pullAllBtnLabel() {
  if (!HOME_PULL_ALL_RUNNING) return '⤓ Update All Subjects';
  const p = HOME_PULL_ALL_PROGRESS;
  return (p && p.total) ? `⤓ Updating ${p.done}/${p.total}…` : '⤓ Updating…';
}
/* Text-only update per item: a full renderHome per subject would throw away the
   legend's open state and the row's sideways scroll position on every tick. */
function paintPullAllProgress() {
  const b = document.querySelector('[data-pull-all-btn]');
  if (b) b.textContent = pullAllBtnLabel();
}

/**
 * The home header box. SHIR-navy, ALWAYS exactly two rows — nothing wraps to a
 * third line; a narrow phone scrolls a row sideways instead (`.home-hdr-row`,
 * same pattern as the comps button row).
 *   row 1  + New Subject / Archived / index status · who / Update All / Refresh
 *   row 2  data-pulled stamp / sort controls / the icon legend
 */
function homeHeaderHtml(archivedCount, showSort) {
  const archived = HOME_VIEW_MODE === 'archived';

  const statusText = HOME_INDEX_LOADING
    ? '🔄 Loading…'
    : (MANIFEST_CACHE ? '📋 Index · ' + esc(relTime(MANIFEST_CACHE.fetchedAt)) : '📋 Tap Refresh');

  const email = (CURRENT_USER && CURRENT_USER.email) || '';
  const who = driveConnected()
    ? `<span class="hh-user" title="${esc(email)}">${esc(email.split('@')[0] || 'connected')}</span>`
    : `<span class="hh-warn" title="Connect Google Drive from the ☰ menu">⚠️ Drive not connected</span>`;

  const left = archived
    ? `<button class="hh-solid" id="btn-home-live" title="Back to the main subjects list">← Live</button>
       <span class="hh-strong">🗄 Archived (${archivedCount})</span>`
    : `<button class="hh-solid" id="btn-new-prop">+ New Subject</button>
       <button class="hh-ghost" id="btn-home-archived" title="View archived subjects"
         >🗄 Archived${archivedCount ? ` (${archivedCount})` : ''}</button>`;

  const pullBtn = `<button class="hh-ghost" id="btn-home-pull-all" data-pull-all-btn="1"
      ${HOME_PULL_ALL_RUNNING ? 'disabled' : ''}
      title="Update every subject from Google Drive — downloads each one’s latest saved data (☁ cards load in)"
      >${esc(pullAllBtnLabel())}</button>`;

  const row1 = `<div class="home-hdr-row">
      ${left}
      <span class="hh-status" title="Shared org index of every subject">${statusText}</span>
      <span class="hh-spacer"></span>
      ${who}
      ${pullBtn}
      <button class="hh-text" id="btn-home-refresh"
        title="Refresh the org index only (names / counts / who is editing) — does not download each subject’s data"
        >🔄 Refresh</button>
    </div>`;

  if (!showSort) return `<div class="home-hdr">${row1}</div>`;

  /* The stamp rides on row 2, not next to its button: row 1 is already at the
     width where Refresh starts to clip, and row 2 has the free space. */
  const stamp = (HOME_PULL_ALL_AT && !HOME_PULL_ALL_RUNNING)
    ? `<span class="hh-stamp" title="Every subject’s data was pulled from Drive at this time"
        >✓ Data pulled · ${esc(relTime(HOME_PULL_ALL_AT))}</span>`
    : '';

  const opts = [['modified', 'Date Modified'], ['created', 'Date Created'], ['name', 'Name']]
    .map(([v, l]) => `<option value="${v}"${HOME_SORT_FIELD === v ? ' selected' : ''}>${l}</option>`)
    .join('');

  const row2 = `<div class="home-hdr-row">
      ${stamp}
      <span class="hh-dim">Sort:</span>
      <select class="hh-select" id="home-sort-field">${opts}</select>
      <button class="hh-light" id="btn-home-sort-dir" title="Toggle sort direction"
        >${esc(homeSortDirLabel())}</button>
      ${homeLegendHtml()}
      <span class="hh-spacer"></span>
    </div>`;

  return `<div class="home-hdr">${row1}${row2}</div>`;
}

/**
 * Collapsible legend for the card badges. Sized to its own content so it tucks
 * into the leftover navy next to the sort controls instead of claiming a third
 * row. Mirrors the badges set in renderHome — keep the two in sync.
 */
function homeLegendHtml() {
  const row = (icon, cls, text) =>
    `<div class="hl-row"><span class="hl-ico ${cls || ''}">${icon}</span><span>${text}</span></div>`;
  return `<details class="home-legend" id="home-legend"${HOME_LEGEND_OPEN ? ' open' : ''}>
    <summary>ⓘ  What do the icons mean?</summary>
    <div class="hl-body">
      ${row('☁', 'hl-cloud', 'On Drive but not loaded on this device — tap the card to open it, or use “⤓ Update All Subjects” to load every one at once')}
      ${row('▦', '', `<b>N/${MAX_COMPS} comps</b> — comp slots filled, out of the ${MAX_COMPS} the COMPS tab holds`)}
      ${row('◉', 'hl-direct', '<b>N direct</b> — comps marked <i>Direct</i>; only these drive the suggested market rents (green at 4+)')}
      ${row('$', 'hl-ok', `<b>N/${BUCKETS.length} rents</b> — unit buckets with an effective market rent computed`)}
      ${row('⚠', 'hl-warn', '<b>unlinked</b> — no Drive deal folder linked yet, so nothing syncs and Export has nowhere to write')}
      ${row('⤓', 'hl-ok', '<b>updated</b> — this subject’s data was just pulled from Drive by “⤓ Update All Subjects”')}
      ${row('☰', '', 'Menu (top right, inside a subject) — rename, link/change Drive folder, archive, delete')}
    </div>
  </details>`;
}

/* What each "Update All" skip means and what fixes it. `who` = the device that
   made an index-only subject (it cannot be opened from here: no file to load). */
function pullIssueReason(x) {
  const who = x.editor ? String(x.editor).split('@')[0] : 'another';
  switch (x.status) {
    case 'nofolder':
      return x.local
        ? ['no Drive deal folder linked, so it was never saved to Drive',
           'Open it and use ☰ → Link Drive Folder; if it is a stray copy, ☰ → Delete from this device.']
        : ['made on ' + who + '’s device with no deal folder linked, so there is nothing on Drive to load',
           'Ask ' + who + ' to link its deal folder (☰ → Link Drive Folder) or delete it on that device.'];
    case 'nofile':
      return ['its deal folder has no Rent Comps Tracker file yet',
        x.local ? 'Open it while connected to Drive; it saves itself.' : 'Whoever made it needs to open it once while connected to Drive.'];
    case 'dirty':
      return ['this device has unsaved edits and Drive has a newer copy',
        'Open it and pick which copy to keep (the bar at the top asks).'];
    default:
      return ['could not be read from Drive', 'Run ⤓ Update All Subjects again; if it keeps failing, open the subject to see the error.'];
  }
}

/** The list of subjects the last "Update All" pass skipped, by name. */
function homePullIssuesHtml() {
  const list = HOME_PULL_ALL_ISSUES || [];
  if (!list.length || HOME_PULL_ALL_RUNNING) return '';
  const rows = list.map(x => {
    const [why, fix] = pullIssueReason(x);
    const name = x.local
      ? `<a href="#" data-open="${esc(x.id)}" title="Open this subject">${esc(x.name)}</a>`
      : `<b>${esc(x.name)}</b>`;
    return `<li>${name}${x.archived ? ' <span class="badge">archived</span>' : ''} — ${esc(why)}.
      <span class="pi-fix">${esc(fix)}</span></li>`;
  }).join('');
  return `<div class="pull-issues" id="pull-issues">
    <div class="pi-head"><b>⚠️ Update All skipped ${list.length === 1 ? 'this subject' : 'these ' + list.length + ' subjects'}</b>
      <button class="pi-close" id="btn-pull-issues-close" title="Hide this list">✕</button></div>
    <ul>${rows}</ul>
  </div>`;
}

function renderHome() {
  const host = $('#home-content');
  if (!host) return;

  const entries = mergedHomeEntries();
  sortHomeEntries(entries);
  const archivedCount = entries.filter(isEntryArchived).length;
  const visible = entries.filter(e =>
    HOME_VIEW_MODE === 'archived' ? isEntryArchived(e) : !isEntryArchived(e));
  const local = visible.filter(e => e.local).map(e => e.local);
  const remoteOnly = visible.filter(e => !e.local).map(e => e.remote);

  const onboard = localStorage.getItem(ONBOARDING_DISMISSED_KEY) ? '' : `
    <div class="onboard" id="onboard">
      <h3>Rent Comps Tracker</h3>
      <div class="muted">Capture rent comps on your phone; everything lands in the deal's
        <b>3. Comps / Rent Comps Tracker</b> folder on Drive and exports straight into the
        proforma <b>COMPS</b> tab.</div>
      <ol>
        <li>Connect Google Drive (☰ menu).</li>
        <li><b>+ New Subject</b> — name it exactly like the deal folder.</li>
        <li>Fill the Subject unit mix, then add up to ${MAX_COMPS} comps.</li>
        <li>Mark the close ones <b>Direct</b> — those drive the suggested market rents.</li>
        <li>Export on tab 4.</li>
      </ol>
      <div class="btn-row" style="margin-top:8px">
        <button class="btn small" id="btn-onboard-dismiss">Got it</button>
      </div>
    </div>`;

  const header = homeHeaderHtml(archivedCount, !!(local.length || remoteOnly.length));

  const cards = local.map(p0 => {
    /* The counts of the version this device would open (versions.js). */
    const p = typeof homeVersionView === 'function' ? homeVersionView(p0) : p0;
    const nv = typeof versionCountFor === 'function' ? versionCountFor(p0.id) : 1;
    const rents = (function () {
      const prev = STATE; STATE = p;
      let n = 0;
      try { n = marketRentTable().filter(r => r.effective > 0).length; } catch (e) { n = 0; }
      STATE = prev;
      return n;
    })();
    const direct = (p.comps || []).filter(c => c.category === 'direct').length;
    return `<div class="prop-card${HOME_SELECTED.has(p.id) ? ' picked' : ''}" data-open="${esc(p.id)}">
      ${homePickBox(p.id, p.name)}
      <div class="grow">
        <div class="pname">${esc(p.name)}</div>
        <div class="psub">${esc(p.drive.folderName || 'no Drive folder linked')} · edited ${esc(relTime(p.updated))}</div>
        <div class="badges">
          <span class="badge">${(p.comps || []).length}/${MAX_COMPS} comps</span>
          ${nv > 1 ? '<span class="badge" title="Versions of the comps and market rents; the counts are for ' + esc(p._versionLabel || '') + '">' + nv + ' versions</span>' : ''}
          <span class="badge ${direct >= 4 ? 'b-ok' : 'b-warn'}">${direct} direct</span>
          <span class="badge ${rents > 0 ? 'b-direct' : ''}">${rents}/${BUCKETS.length} rents</span>
          ${p.drive.folderId ? '' : '<span class="badge b-warn">unlinked</span>'}
          ${HOME_PULL_ALL_IDS.has(p.id) ? '<span class="badge b-ok">⤓ updated</span>' : ''}
        </div>
      </div>
      <span class="muted">›</span>
    </div>`;
  }).join('');

  const remoteCards = remoteOnly.map(e => `
    <div class="prop-card${HOME_SELECTED.has(e.id) ? ' picked' : ''}" data-openremote="${esc(e.id)}">
      ${homePickBox(e.id, e.name)}
      <div class="grow">
        <div class="pname">☁ ${esc(e.name)}</div>
        <div class="psub">${esc(e.dealFolderName || '')} · ${esc(e.lastEditor || '')} · ${esc(relTime(e.lastModified))}</div>
        <div class="badges">
          <span class="badge b-cloud">on Drive</span>
          <span class="badge">${e.compCount || 0} comps</span>
          <span class="badge">${e.directCompCount || 0} direct</span>
          ${(e.versionCount || 1) > 1 ? '<span class="badge">' + e.versionCount + ' versions</span>' : ''}
        </div>
      </div>
      <span class="muted">›</span>
    </div>`).join('');

  const empty = HOME_VIEW_MODE === 'archived'
    ? 'No archived subjects. Open one and use ☰ → Archive to move it here.'
    : 'No subjects on this device yet. Tap “+ New Subject” to start.';

  // Drop ticks for rows no longer on this list (archived elsewhere, deleted…).
  const visibleIds = local.map(p => p.id).concat(remoteOnly.map(e => e.id));
  Array.from(HOME_SELECTED).forEach(id => { if (visibleIds.indexOf(id) === -1) HOME_SELECTED.delete(id); });

  host.innerHTML = onboard + header
    + homePullIssuesHtml()
    + homeBulkBarHtml(visibleIds)
    + (cards || (remoteCards ? '' : `<div class="muted small" style="padding:8px 2px">${empty}</div>`))
    + (remoteCards ? `<div class="section-title">On Drive (other devices)</div>` + remoteCards : '')
    /* The FAB stays: on a phone the header scrolls away, and this is the only
       add button still reachable at the bottom of a long list. Hidden in the
       Archived view, where "new" is not what you came for. */
    + (HOME_VIEW_MODE === 'archived' ? '' : `<button class="fab" id="btn-new-prop-fab">+ New Subject</button>`);

  const lg = $('#home-legend');
  if (lg) lg.addEventListener('toggle', () => {
    HOME_LEGEND_OPEN = lg.open;      // survive the next re-render
    if (!lg.open) return;
    /* On a phone the header row scrolls sideways, and the legend is the last thing
       on it — opened, its panel sits mostly off-screen. Pull it into view.
       Deferred a macrotask so the revealed panel is laid out first; setTimeout not
       rAF, which never fires in a backgrounded tab and would leave it parked off
       to the right. `block:'nearest'` keeps the page from jumping vertically. */
    setTimeout(() => {
      try { lg.scrollIntoView({ inline: 'start', block: 'nearest' }); }
      catch (e) {
        const row = lg.parentElement;
        if (row) row.scrollLeft = lg.offsetLeft - row.offsetLeft;
      }
    });
  });
}

async function refreshHomeIndex() {
  if (HOME_INDEX_LOADING || !driveConnected()) return;
  const onHome = () => $('#home-content') && !$('#home-content').classList.contains('hidden');
  HOME_INDEX_LOADING = true;
  if (onHome()) renderHome();          // paint "🔄 Loading…" in the header status slot
  try {
    await fetchManifest(true);
    if (typeof flushPendingArchives === 'function') await flushPendingArchives();
  } catch (e) {
    console.warn('refreshHomeIndex', e);
  } finally {
    HOME_INDEX_LOADING = false;
    if (onHome()) renderHome();
  }
}

// ============================================================================
// Shell: open / close / phase switching
// ============================================================================

function showHome() {
  STATE = null;
  if (typeof renderVersionStrip === 'function') renderVersionStrip();
  STORE.currentPropertyId = null;
  saveStore();
  stopAutoSync();
  hideSyncBar();
  $('#home-content').classList.remove('hidden');
  $('#phase-content').classList.add('hidden');
  $('#phase-tabs').classList.add('hidden');
  $('#btn-back').classList.add('hidden');
  $('#drawer-property-section').classList.add('hidden');
  $('#header-title').textContent = 'Rent Comps';
  renderHome();
  refreshHomeIndex();
}

function openProperty(id, opts) {
  const p = hydrateProperty(STORE.properties[id]);
  if (!p) { showHome(); return; }
  if (typeof attachVersionForOpen === 'function') attachVersionForOpen(p);   // comps + market rents of a version
  STATE = p;
  STORE.currentPropertyId = id;
  saveStore();
  OPEN_COMP_ID = null;
  $('#home-content').classList.add('hidden');
  $('#phase-content').classList.remove('hidden');
  $('#phase-tabs').classList.remove('hidden');
  $('#btn-back').classList.remove('hidden');
  $('#drawer-property-section').classList.remove('hidden');
  $('#header-title').textContent = p.name;
  if (!(opts && opts.noHash)) setHash(propertyHash(p));
  CURRENT_PHASE = 1;
  setActiveTab(1);
  renderCurrentPhase();
  updateFolderStatus();
  updateSyncStatus();
  startAutoSync();
  Promise.resolve(reconcileFromDrive()).then(() => { if (typeof versionsOnOpen === 'function') return versionsOnOpen(); })
    .then(() => { if (typeof checkDuplicateSubjectOnOpen === 'function') return checkDuplicateSubjectOnOpen(); })
    .catch(e => console.warn('open checks', e));
  maybeAutoLinkFolder();
}

/** Download a property that exists on Drive but not on this device. */
async function openRemoteProperty(entry) {
  if (!driveConnected()) { toast('Connect Google Drive first'); return; }
  toast('Loading from Drive…');
  try {
    let fileId = entry.trackerFileId;
    if (!fileId && entry.dealFolderId) {
      const comps = await driveEnsureSubfolder(entry.dealFolderId, COMPS_FOLDER);
      const tracker = await driveEnsureSubfolder(comps, TRACKER_FOLDER);
      const hits = await driveList(
        `'${tracker}' in parents and name='${STATE_FILENAME}' and trashed=false`, 'id,name,modifiedTime');
      if (hits.length) fileId = hits[0].id;
    }
    if (!fileId) { toast('Could not find that property on Drive'); return; }
    const remote = JSON.parse(await driveDownloadText(fileId));
    const meta = await driveGetMeta(fileId, 'id,modifiedTime');
    const p = hydrateProperty(remote);
    p.id = entry.id || p.id || uid();
    p.drive.fileId = fileId;
    p.drive.lastPulled = nowISO();
    p.drive.lastPushed = meta.modifiedTime;
    p.drive.remoteModifiedTime = meta.modifiedTime;
    STORE.properties[p.id] = p;
    saveStore();
    openProperty(p.id);
  } catch (e) {
    console.error(e);
    toast('Load failed: ' + (e.message || e));
  }
}

function closeProperty() {
  if (typeof releaseVersionHeartbeat === 'function' && typeof CURRENT_VERSION !== 'undefined') releaseVersionHeartbeat(CURRENT_VERSION);
  releaseEditorLock();
  showHome();
  setHash('#/');
}

function setActiveTab(phase) {
  $$('#phase-tabs .tab').forEach(t => {
    t.classList.toggle('active', Number(t.getAttribute('data-phase')) === phase);
  });
}

function renderCurrentPhase() {
  if (!STATE) return;
  if (CURRENT_PHASE === 1) renderPhase1();
  else if (CURRENT_PHASE === 2) renderPhase2();
  else if (CURRENT_PHASE === 3) renderPhase3();
  else renderPhase4();
  if (typeof renderVersionStrip === 'function') renderVersionStrip();
}

function gotoPhase(phase) {
  CURRENT_PHASE = phase;
  if (phase !== 2) OPEN_COMP_ID = null;
  setActiveTab(phase);
  window.scrollTo({ top: 0 });
  renderCurrentPhase();
}

// ============================================================================
// Tab 1 — Subject
// ============================================================================

/* The subject's half of the COMPS attribute band (2026-11-17) — the same three
   cards, the same widgets and the same field order as the comp editor, so the
   Screener's left and right panels compare like with like. Bound to
   STATE.subject.physical / .amenities / .fees via resolveFieldTarget(). The
   COMPS-bound fees (those with a compsLabel) lead; the tracker-only ones follow
   under their own label, because Import from Proforma fills them too (a real
   subject carries Pest on its fee rows) and a value with no box is a value
   nobody can see or correct.

   `stories` shows the basics' Stories as its placeholder when the band value is
   blank, because that is what the writers fall back to
   (subjectPhysicalValue) — the box should not look empty over a number that
   will in fact be written. */
function subjectBandHtml(s) {
  const phys = attrHtml(PHYSICAL, s.physical || {}, 'subject.physical');
  const storiesHint = String((s.physical || {}).stories || '').trim() === '' && String(s.stories || '').trim() !== ''
    ? s.stories : '';
  const physOut = storiesHint
    ? phys.replace(/(data-fpath="subject\.physical" data-fkey="stories"[^>]*placeholder=")—(")/, '$1' + esc(String(storiesHint)) + ' (from Stories above)$2')
    : phys;
  return `
    <div class="card-trio attr-row subject-attrs">
      <div class="attr-col">
      <div class="card">
        <div class="card-head" title="The subject's own Physical Attributes — COMPS column C beside the template's labels in column B. Leave “—” when you don't know.">
          <span class="grow">Subject Physical Attributes</span>
        </div>
        <div class="card-body">
          <div class="card-hint">The subject's side of the comparison — COMPS column C.
            Leave “—” when you don't know; “N” claims the subject positively lacks it.</div>
          ${physOut}
        </div>
      </div>

      <div class="card">
        <div class="card-head" title="Fees the subject charges ALL tenants — COMPS columns G (label) and H ($/Mo). Leave blank when unknown — never guess.">
          <span class="grow">Subject Fees</span><span class="head-stat">$/Mo</span>
        </div>
        <div class="card-body">
          <div class="card-hint">Charged to ALL the subject's tenants — COMPS columns G / H.
            Leave blank when unknown; never guess.</div>
          ${feeGridHtml(s.fees || {}, 'subject.fees')}
          ${(wireExtraFees(), extraFeesHtml(s.fees || {}, 'subject.fees'))}
          <div class="sub-label" title="Fees the tracker knows but the COMPS FEES Mandatory rows do not take (one-time and optional charges). Kept on the record and in the export JSON; not written to the COMPS tab.">Tracker-only (no COMPS row)</div>
          <div class="subject-extra-fees">${fieldsHtml((SCHEMA.fees || []).filter(f => !f.compsLabel && FEE_HIDDEN_KEYS.indexOf(f.key) === -1), s.fees || {}, 'subject.fees')}</div>
        </div>
      </div>
      </div>

      <div class="card">
        <div class="card-head" title="The subject's own Amenities — COMPS column F beside the template's labels in column D.">
          <span class="grow">Subject Amenities</span>
        </div>
        <div class="card-body">${attrHtml(AMENITIES, s.amenities || {}, 'subject.amenities')}</div>
      </div>
    </div>`;
}

function renderPhase1() {
  const host = $('#phase-content');
  const s = STATE.subject;
  /* The subject tab holds one property, not eight comps side by side. Its widest
     element is a 9-column unit table (~650px), so stretching it to the 1320px
     the comps tab needs just spreads a dozen fields across an acre of white. */
  host.classList.add('narrow');
  host.innerHTML = `
    <div class="card subject-card">
      <div class="card-head">
        <span class="grow">Subject Property</span>
        <span class="head-stat">${esc(familyOf(STATE))}</span>
      </div>
      <div class="card-body">
        ${familyPickerHtml(familyOf(STATE))}
        ${fieldsHtml(SCHEMA.subjectFields || [], s, 'subject')}
      </div>
    </div>

    <div class="card">
      <div class="card-head"><span class="grow">Subject Unit Mix</span></div>
      <div class="card-body">
        <div class="muted small" style="margin-bottom:7px">
          Drives the subject average SF per section (used by the $/SF market-rent
          method) and the in-place rent each suggested rent is compared against.
        </div>
        <div data-umix-host="subject">${unitMixBlockHtml(STATE.subjectUnitMix, 'subject', 'subject')}</div>
      </div>
    </div>

    ${subjectBandHtml(s)}

    <div class="card" id="p1-drive-card">
      <div class="card-head"><span class="grow">Drive</span></div>
      <div class="card-body">
        <div class="kv"><span class="k">Deal folder</span><span class="v">${esc(STATE.drive.folderName || '— not linked —')}</span></div>
        <div class="kv"><span class="k">Pipeline</span><span class="v">${esc(STATE.drive.pipelineName || '—')}</span></div>
        <div class="kv"><span class="k">Last saved</span><span class="v">${esc(relTime(STATE.drive.lastPushed))}</span></div>
        <div class="btn-row" style="margin-top:8px">
          <button class="btn small" id="btn-p1-find">🔍 Find Drive Folder</button>
          <button class="btn small" id="btn-p1-url">Link by URL</button>
        </div>
      </div>
    </div>`;

  wireFamilyPicker(host);
  const f = $('#btn-p1-find');
  if (f) f.onclick = () => promptFindFolder();
  const u = $('#btn-p1-url');
  if (u) u.onclick = () => promptLinkFolderByUrl();
}

// ============================================================================
// Tab 2 — Comps (list, then editor)
// ============================================================================

function renderPhase2() {
  if (OPEN_COMP_ID) { renderCompEditor(OPEN_COMP_ID); return; }
  const host = $('#phase-content');
  host.classList.remove('narrow');
  const comps = sortedComps();
  const full = STATE.comps.length >= MAX_COMPS;

  const counts = CATEGORIES.map(c => {
    const n = STATE.comps.filter(x => x.category === c.key).length;
    return `<span class="cat-pill ${esc(c.key)}">${esc(c.label)} ${n}</span>`;
  }).join(' ');
  const uncat = STATE.comps.filter(x => !x.category).length;

  const cards = comps.map((c, i) => {
    const st = compStats(c);
    const cap = bucketCapacityIssues(c);
    /* The pin chip is the card's half of the map link: present means this comp
       is on the KML and clicking it centres the map there; absent means it is
       one of the ones the drift banner is complaining about. map.js may not
       have painted yet on the first frame, hence the typeof guard. */
    const pinned = typeof compHasPin === 'function' && compHasPin(c.compId);
    return `<div class="card comp-card${c.category ? ' cat-' + esc(c.category) : ''}" data-compcard="${esc(c.compId)}">
      <div class="card-head" data-openomp="${esc(c.compId)}">
        <span class="grow">${i + 1}. ${esc(c.name || '(unnamed comp)')}</span>
        ${pinned ? `<button type="button" class="pin-chip" data-mapjump="${esc(c.compId)}" title="Centre the map on this comp">📍</button>` : ''}
        <span class="cat-pill ${c.category ? esc(c.category) : 'none'}">${c.category ? esc(categoryMeta(c.category).label) : 'set type'}</span>
      </div>
      <div class="card-body" data-openomp="${esc(c.compId)}" style="cursor:pointer">
        <div class="comp-meta">${esc([streetOnly(c.address), c.city, c.state].filter(Boolean).join(', ') || 'no address')}</div>
        <div class="comp-meta">
          ${c.year_built ? esc(c.year_built) : '—'} ·
          ${c.total_units ? int(c.total_units) + 'u' : '—'} ·
          ${c.distance_miles !== '' ? num(c.distance_miles).toFixed(2) + ' mi' : '— mi'} ·
          ${esc(c.source || 'no source')}
        </div>
        <div class="comp-stat" style="margin-top:4px">
          ${st.planCount} plan${st.planCount === 1 ? '' : 's'}
          ${st.avgRent > 0 ? ' · avg ' + money(st.avgRent) : ''}
          ${st.psf > 0 ? ' · $' + st.psf.toFixed(2) + '/SF' : ''}
          ${st.minRent > 0 ? ' · ' + money(st.minRent) + '–' + money(st.maxRent) : ''}
        </div>
        ${st.buckets.length ? `<div class="tiny muted">sections: ${esc(st.buckets.join(', '))}</div>` : '<div class="tiny" style="color:#b45309">no unit mix yet</div>'}
        ${cap.length ? `<div class="tiny" style="color:#b91c1c">⚠ ${esc(cap.map(x => x.bucket.short + ': ' + x.count + ' plans > ' + x.cap + ' rows').join('; '))}</div>` : ''}
      </div>
    </div>`;
  }).join('');

  /* Two columns at desktop width, stacked on a phone — see map.css. The map
     panel is filled by map.js, which owns everything about it: this file only
     provides the slot, so deleting map.js/map.css leaves an empty <aside> and
     a working comps list. */
  host.innerHTML = `
    <div class="p2-split">
    <div class="p2-cards">
    <div class="card">
      <div class="card-body">
        <div style="display:flex;gap:5px;flex-wrap:wrap">${counts}
          ${uncat ? `<span class="cat-pill none">Untyped ${uncat}</span>` : ''}</div>
        <div class="muted small" style="margin-top:6px">
          ${STATE.comps.length}/${MAX_COMPS} comps. Only <b>Direct</b> comps feed the suggested
          market rents. Order on the COMPS tab is Direct → Aspirational → Inferior, then distance.
        </div>
        <div class="btn-row" style="margin-top:8px">
          <button class="btn small primary" id="btn-add-comp"${full ? ' disabled' : ''}>+ Add Comp</button>
          <button class="btn small" id="btn-hd-comparables">☁ Pull from HelloData</button>
        </div>
        ${full ? '<div class="tiny muted" style="margin-top:5px">The COMPS tab holds ' + MAX_COMPS + ' comps — delete one to add another.</div>' : ''}
      </div>
    </div>
    ${cards || '<div class="muted small" style="padding:8px 2px">No comps yet. Add one, or pull candidates from HelloData.</div>'}
    </div>
    <aside class="p2-map" id="p2-map-panel"></aside>
    </div>`;

  if (typeof mountCompMapPanel === 'function') mountCompMapPanel($('#p2-map-panel', host));

  const add = $('#btn-add-comp');
  if (add) add.onclick = () => {
    if (STATE.comps.length >= MAX_COMPS) { toast('Max ' + MAX_COMPS + ' comps'); return; }
    const c = newComp();
    STATE.comps.push(c);
    saveState();
    OPEN_COMP_ID = c.compId;
    renderPhase2();
  };
  const hd = $('#btn-hd-comparables');
  if (hd) hd.onclick = () => hdPullComparables();

  $$('[data-openomp]', host).forEach(n => {
    n.addEventListener('click', (ev) => {
      if (ev.target.closest('button, input, select')) return;
      OPEN_COMP_ID = n.getAttribute('data-openomp');
      window.scrollTo({ top: 0 });
      renderPhase2();
    });
  });
}

function renderCompEditor(compId) {
  const c = getComp(compId);
  if (!c) { OPEN_COMP_ID = null; renderPhase2(); return; }
  const host = $('#phase-content');
  host.classList.remove('narrow');
  const st = compStats(c);
  const path = 'comp:' + c.compId;

  host.innerHTML = `
    <div class="btn-row" style="margin-bottom:8px">
      <button class="btn small" id="btn-comp-back">← All comps</button>
      <button class="btn small" id="btn-comp-hd">☁ Fill from HelloData</button>
      <button class="btn small danger" id="btn-comp-del">Delete comp</button>
    </div>

    <div class="card comp-card${c.category ? ' cat-' + esc(c.category) : ''}" id="comp-editor">
      <div class="card-head"><span class="grow" id="comp-editor-title">${esc(c.name || 'Untitled comp')}</span></div>
      <div class="card-body">
        ${fieldsHtml(SCHEMA.compFields || [], c, path)}
        ${fieldHtml({ key: 'visited_at', label: 'Visited', type: 'date' }, c, path)}
      </div>
    </div>

    <div class="card">
      <div class="card-head" title="One row per floor plan. Beds/Baths decide which COMPS section the plan lands in. Leave Ask $/Mo blank if you could not get it — blanks are skipped, not counted as $0.">
        <span class="grow">Unit Mix &amp; Asking Rents</span>
        ${st.planCount ? `<span class="head-stat">${st.avgRent > 0 ? 'avg ' + money(st.avgRent) : ''}${st.psf > 0 ? ' · $' + st.psf.toFixed(2) + '/SF' : ''}${st.minRent > 0 ? ' · ' + money(st.minRent) + '–' + money(st.maxRent) : ''}</span>` : ''}
      </div>
      <div class="card-body">
        <div class="card-hint">
          One row per floor plan. Beds/Baths decide which COMPS section the plan
          lands in. Leave <b>Ask $/Mo</b> blank if you could not get it — blanks
          are skipped, not counted as $0.
        </div>
        <div data-umix-host="${esc(path)}">${unitMixBlockHtml(c.unitMix, 'comp', path)}</div>
      </div>
    </div>

    <div class="card-trio attr-row">
      <div class="attr-col">
      <div class="card">
        <div class="card-head" title="Leave “—” when you don't know. A blank cell is an honest gap; “N” claims the comp positively lacks it.">
          <span class="grow">Physical Attributes</span>
        </div>
        <div class="card-body">
          <div class="card-hint">Leave “—” when you don't know.
            A blank cell is an honest gap; “N” claims the comp positively lacks it.</div>
          ${attrHtml(PHYSICAL, c.physical, path + '.physical')}
        </div>
      </div>

      <div class="card">
        <div class="card-head" title="Charged to ALL tenants. Written to the COMPS FEES $/Mo column and fed into the template's Eff. $/Mo formulas. Leave blank when unknown — never guess.">
          <span class="grow">Fees</span><span class="head-stat">$/Mo</span>
        </div>
        <div class="card-body">
          <div class="card-hint">Required of ALL tenants — these feed the template's
            Eff. $/Mo formulas. Leave blank when unknown; never guess.</div>
          ${feeGridHtml(c.fees, path + '.fees')}
          ${(wireExtraFees(), extraFeesHtml(c.fees, path + '.fees'))}
        </div>
      </div>
      </div>

      <div class="card">
        <div class="card-head"><span class="grow">Amenities</span></div>
        <div class="card-body">${attrHtml(AMENITIES, c.amenities, path + '.amenities')}</div>
      </div>
    </div>

    <div class="card${COLLAPSED.has('more:' + c.compId) ? '' : ' collapsed'}" data-cardkey="more:${esc(c.compId)}">
      <div class="card-head" data-cardtoggle="more:${esc(c.compId)}" data-cardinvert="1"
           title="Contact details, reno level, and the one-time or optional charges. None of these has a cell on the COMPS tab; they travel in the export JSON and the reconciliation workbook.">
        <span class="chev">${COLLAPSED.has('more:' + c.compId) ? '▼' : '▶'}</span>
        <span class="grow">More — contact, reno level, optional fees</span>
      </div>
      <div class="card-body">
        ${fieldsHtml(SCHEMA.compExtraFields || [], c, path)}
        <div class="sub-label" title="One-time or optional charges. Not written to the COMPS tab, but they travel in the export JSON.">Tracker-only fees (one-time / optional)</div>
        ${fieldsHtml((SCHEMA.fees || []).filter(f => !f.compsLabel && FEE_HIDDEN_KEYS.indexOf(f.key) === -1), c.fees, path + '.fees')}
      </div>
    </div>`;

  $('#btn-comp-back').onclick = () => { OPEN_COMP_ID = null; renderPhase2(); };
  $('#btn-comp-del').onclick = () => {
    if (!confirm('Delete "' + (c.name || 'this comp') + '"? This cannot be undone.')) return;
    STATE.comps = STATE.comps.filter(x => x.compId !== c.compId);
    saveState();
    OPEN_COMP_ID = null;
    renderPhase2();
  };
  $('#btn-comp-hd').onclick = () => hdFillComp(c.compId);

  /* `data-cardinvert` flips the key's meaning from "collapsed" to "opened", the
     same convention the unit-mix rows use. Cards that start closed need it, or
     the absent key would read as "expanded" on every re-render. */
  $$('[data-cardtoggle]', host).forEach(n => n.addEventListener('click', () => {
    const key = n.getAttribute('data-cardtoggle');
    const invert = n.getAttribute('data-cardinvert') === '1';
    const card = n.closest('.card');
    const nowCollapsed = !card.classList.contains('collapsed');
    card.classList.toggle('collapsed', nowCollapsed);
    const remember = invert ? !nowCollapsed : nowCollapsed;
    if (remember) COLLAPSED.add(key); else COLLAPSED.delete(key);
    const ch = $('.chev', n);
    if (ch) ch.textContent = nowCollapsed ? '▶' : '▼';
  }));
}

// ============================================================================
// Tab 3 — Market Rents
// ============================================================================

function renderPhase3() {
  const host = $('#phase-content');
  host.classList.remove('narrow');
  const rows = marketRentTable();
  const nDirect = directComps().length;

  const body = rows.map(r => {
    const has = r.suggested > 0 || r.override !== '';
    return `<tr class="${has ? '' : 'empty'}">
      <td>${esc(r.bucket.short)}<div class="tiny muted">${esc(r.bucket.compsLabel)}</div></td>
      <td>${r.subjectUnits ? int(r.subjectUnits) : '—'}</td>
      <td>${r.subjectAvgSf > 0 ? int(r.subjectAvgSf) : '—'}</td>
      <td>${r.subjectAvgRent > 0 ? money(r.subjectAvgRent) : '—'}</td>
      <td>${r.weighted > 0 ? money(r.weighted) : '—'}</td>
      <td>${r.psf > 0 ? '$' + r.psf.toFixed(2) : '—'}</td>
      <td>${r.psfApplied > 0 ? money(r.psfApplied) : '—'}</td>
      <td>${r.suggested > 0 ? money(r.suggested) : '—'}<div class="tiny muted">${esc(r.method)}${r.sampleRows ? ' · ' + r.sampleRows + 'r/' + r.sampleComps + 'c' : ''}</div></td>
      <td><input type="number" inputmode="decimal" step="any" data-mroverride="${esc(r.bucket.key)}"
            value="${esc(r.override)}" placeholder="—" /></td>
      <td class="mkt-final">${r.effective > 0 ? money(r.effective) : '—'}</td>
      <td class="${r.delta > 0 ? 'mkt-delta-up' : (r.delta < 0 ? 'mkt-delta-down' : '')}">
        ${r.delta !== 0 ? (r.delta > 0 ? '+' : '') + money(r.delta) : '—'}
        ${r.delta !== 0 && r.deltaPct ? `<div class="tiny">${(r.deltaPct * 100).toFixed(1)}%</div>` : ''}
      </td>
    </tr>`;
  }).join('');

  const priced = rows.filter(r => r.effective > 0).length;

  host.innerHTML = `
    <div class="card">
      <div class="card-body">
        ${nDirect === 0
          ? `<div class="chk err"><span class="ico">✖</span><span>No comps are marked <b>Direct</b>.
              Suggested rents come from Direct comps only — go to tab 2 and set at least one.</span></div>`
          : `<div class="chk ${nDirect >= 4 ? 'ok' : 'warn'}"><span class="ico">${nDirect >= 4 ? '✔' : '!'}</span>
              <span>${nDirect} Direct comp${nDirect === 1 ? '' : 's'} feeding these rents${nDirect < 4 ? ' — the playbook wants at least 4.' : '.'}</span></div>`}
        <div class="muted small">
          <b>Wtd Ask</b> = unit-count-weighted mean asking rent of Direct-comp plans in that
          section. <b>$/SF</b> = the same, per square foot; <b>× Subj SF</b> applies it to the
          subject's average SF. <b>Suggested</b> takes Wtd Ask when available, else × Subj SF,
          rounded to the nearest $5. Type in <b>Override</b> to win outright.
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head"><span class="grow">Market Rents by COMPS Section</span></div>
      <div class="card-body">
        <div class="mkt-scroll">
          <table class="mkt-table">
            <thead><tr>
              <th>Section</th><th>Subj u</th><th>Subj SF</th><th>Subj Rent</th>
              <th>Wtd Ask</th><th>$/SF</th><th>× Subj SF</th><th>Suggested</th>
              <th>Override</th><th>Final</th><th>Δ vs in-place</th>
            </tr></thead>
            <tbody>${body}</tbody>
          </table>
        </div>
        <div class="muted small" style="margin-top:8px">
          ${priced}/${BUCKETS.length} sections priced. <b>Final</b> is what gets written to
          COMPS column G for every subject row in that section with a unit count &gt; 0.
        </div>
        <div class="btn-row" style="margin-top:8px">
          <button class="btn small" id="btn-mr-clear">Clear all overrides</button>
          <button class="btn small" id="btn-mr-accept">Freeze suggested as overrides</button>
        </div>
      </div>
    </div>`;

  $$('[data-mroverride]', host).forEach(inp => {
    inp.addEventListener('input', () => {
      const k = inp.getAttribute('data-mroverride');
      STATE.marketRents[k] = STATE.marketRents[k] || {};
      STATE.marketRents[k].override = inp.value;
      saveState();
      refreshMarketRentRow(inp);
    });
  });

  $('#btn-mr-clear').onclick = () => {
    BUCKETS.forEach(b => { if (STATE.marketRents[b.key]) STATE.marketRents[b.key].override = ''; });
    saveState();
    renderPhase3();
    toast('Overrides cleared');
  };
  $('#btn-mr-accept').onclick = () => {
    let n = 0;
    marketRentTable().forEach(r => {
      if (r.suggested > 0) {
        STATE.marketRents[r.bucket.key] = STATE.marketRents[r.bucket.key] || {};
        STATE.marketRents[r.bucket.key].override = String(r.suggested);
        n++;
      }
    });
    saveState();
    renderPhase3();
    toast(n + ' section' + (n === 1 ? '' : 's') + ' frozen');
  };
}

/** Update the Final and Δ cells for the row being typed in, without re-render. */
function refreshMarketRentRow(inp) {
  const key = inp.getAttribute('data-mroverride');
  const tr = inp.closest('tr');
  if (!tr) return;
  const r = marketRentTable().find(x => x.bucket.key === key);
  if (!r) return;
  const tds = $$('td', tr);
  const finalTd = tds[tds.length - 2];
  const deltaTd = tds[tds.length - 1];
  finalTd.textContent = r.effective > 0 ? money(r.effective) : '—';
  deltaTd.className = r.delta > 0 ? 'mkt-delta-up' : (r.delta < 0 ? 'mkt-delta-down' : '');
  deltaTd.innerHTML = (r.delta !== 0 ? (r.delta > 0 ? '+' : '') + money(r.delta) : '—')
    + (r.delta !== 0 && r.deltaPct ? `<div class="tiny">${(r.deltaPct * 100).toFixed(1)}%</div>` : '');
}
