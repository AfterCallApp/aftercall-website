/*
 * AfterCall Teams dashboard: the Schedule page.
 *
 * Leadership uploads a spreadsheet or .csv (read in the browser by
 * teams-schedule-parse.js), reviews what was found, and publishes it; the
 * shifts then show up in each member's AfterCall calendar. The week grid
 * below shows the published schedule and lets an admin fix one shift.
 *
 * This is the employer's own schedule, so names are shown. It never shows
 * anything a member logged in the app (their own shifts, calls, check-ins).
 *
 * Runs after the dashboard's inline script and uses its helpers:
 * callFn, esc, ico, hydrateIcons, flash, clearMsg, AGENCY, LOCKED.
 */
(function () {
  'use strict';

  const P = window.AfterCallScheduleParse;
  const SCHEDULE_API = 'https://scjjcyurnjlpmkayglfn.functions.supabase.co/teams-schedule';
  const MAX_FILE_BYTES = 10 * 1024 * 1024;
  const HOUR = 3600000;
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const DOWS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const COMMON_TZ = [
    ['America/New_York', 'Eastern'],
    ['America/Chicago', 'Central'],
    ['America/Denver', 'Mountain'],
    ['America/Phoenix', 'Arizona'],
    ['America/Los_Angeles', 'Pacific'],
    ['America/Anchorage', 'Alaska'],
    ['Pacific/Honolulu', 'Hawaii'],
    ['America/Puerto_Rico', 'Atlantic'],
  ];
  const WARNING_TEXT = {
    no_date: 'no date we could read',
    no_start: 'no start time',
    no_end: 'no end time or length',
    unknown_code: 'a shift code we don’t know yet (set it below)',
    bad_length: 'a shift shorter than 15 minutes or longer than 7 days',
    too_old: 'a date more than 45 days ago',
    too_far: 'a date more than 400 days ahead',
  };
  const MAP_FIELDS = [
    ['name', 'Name'],
    ['first', 'First name'],
    ['last', 'Last name'],
    ['email', 'Email'],
    ['date', 'Date'],
    ['start', 'Start time'],
    ['end', 'End time'],
    ['hours', 'Hours'],
    ['shift', 'Shift code'],
    ['station', 'Station'],
    ['unit', 'Unit'],
    ['position', 'Position'],
  ];
  const ERRORS = {
    already_scheduled: 'That person already has a shift starting at that time.',
    bad_times: 'Check the start time and the length. A shift can be up to 7 days long.',
    not_a_member: 'That person no longer has a seat at your agency.',
    name_required: 'Pick a person or type a name.',
    shift_not_found: 'That shift was already removed. Refresh to see the latest schedule.',
    no_rows: 'There were no shifts to publish.',
    no_valid_rows: 'None of the shifts could be saved. Check the dates and times in the file.',
    too_many_rows: 'That is more than 5,000 shifts. Split the file into smaller date ranges.',
    agency_not_found: 'We couldn’t find this agency. Refresh and try again.',
    bad_request: 'Something in that request was missing. Refresh and try again.',
  };

  const el = (id) => document.getElementById(id);
  const S = {
    agencyId: null,
    tz: 'America/Chicago',
    week: null, // 'YYYY-MM-DD', the Sunday
    data: null, // the last `schedule` answer
    dirty: true,
    seq: 0,
    search: '',
    station: '',
    review: null,
    unavailable: false,
    wired: false,
  };

  // ── dates and times ────────────────────────────────────────────────────────

  const fmtCache = {};
  function partsFmt(tz) {
    if (!fmtCache[tz]) {
      fmtCache[tz] = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
      });
    }
    return fmtCache[tz];
  }
  /** An instant on the wall clock of `tz`: { key: 'YYYY-MM-DD', minutes }. */
  function wall(iso, tz) {
    const p = {};
    partsFmt(tz).formatToParts(new Date(iso)).forEach((x) => { p[x.type] = x.value; });
    return { key: p.year + '-' + p.month + '-' + p.day, minutes: (parseInt(p.hour, 10) % 24) * 60 + parseInt(p.minute, 10) };
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function hhmm(minutes) { return pad(Math.floor(minutes / 60)) + ':' + pad(minutes % 60); }
  function keyAdd(key, days) {
    const d = new Date(key + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }
  function keyDow(key) { return new Date(key + 'T00:00:00Z').getUTCDay(); }
  function weekOf(key) { return keyAdd(key, -keyDow(key)); }
  function todayKey() { return wall(new Date().toISOString(), S.tz).key; }
  function shortDate(key) { return MONTHS[+key.slice(5, 7) - 1] + ' ' + +key.slice(8, 10); }
  function longDate(key) { return DOWS[keyDow(key)] + ', ' + shortDate(key); }
  function localLabel(local) { return longDate(local.slice(0, 10)) + ' · ' + local.slice(11, 16); }
  function weekTitle(week) {
    const end = keyAdd(week, 6);
    const sameMonth = week.slice(0, 7) === end.slice(0, 7);
    return shortDate(week) + ' – ' + (sameMonth ? +end.slice(8, 10) : shortDate(end)) + ', ' + end.slice(0, 4);
  }
  function fmtHours(h) {
    const r = Math.round(h * 10) / 10;
    return (Number.isInteger(r) ? String(r) : r.toFixed(1)) + 'h';
  }
  function plural(n, one, many) { return n.toLocaleString() + ' ' + (n === 1 ? one : many || one + 's'); }
  function whenLabel(iso) {
    return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: S.tz });
  }

  function browserTz() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Chicago'; } catch (e) { return 'America/Chicago'; }
  }
  function validTz(tz) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (e) { return false; }
  }
  function loadTz(agencyId) {
    let tz = null;
    try { tz = localStorage.getItem('ac_sched_tz_' + agencyId); } catch (e) { /* private mode */ }
    return tz && validTz(tz) ? tz : browserTz();
  }
  function saveTz(tz) {
    S.tz = tz;
    try { localStorage.setItem('ac_sched_tz_' + S.agencyId, tz); } catch (e) { /* private mode */ }
  }
  function tzLabel(tz) {
    const hit = COMMON_TZ.find((z) => z[0] === tz);
    return hit ? hit[1] + ' time' : tz.replace(/_/g, ' ');
  }
  function tzOptions(selected) {
    const common = COMMON_TZ.map((z) => z[0]);
    let html = '<optgroup label="Common">' + COMMON_TZ.map((z) => '<option value="' + z[0] + '"' + (z[0] === selected ? ' selected' : '') + '>' + z[1] + ' (' + z[0].split('/')[1].replace(/_/g, ' ') + ')</option>').join('') + '</optgroup>';
    let all = [];
    try { all = Intl.supportedValuesOf('timeZone'); } catch (e) { all = []; }
    if (!all.includes(selected) && !common.includes(selected)) all = [selected].concat(all);
    const rest = all.filter((z) => !common.includes(z));
    if (rest.length) html += '<optgroup label="All time zones">' + rest.map((z) => '<option value="' + esc(z) + '"' + (z === selected ? ' selected' : '') + '>' + esc(z.replace(/_/g, ' ')) + '</option>').join('') + '</optgroup>';
    return html;
  }

  // ── talking to the server ──────────────────────────────────────────────────

  function isAdmin() { return !!(AGENCY && AGENCY.role === 'admin'); }
  function api(action, extra) {
    return callFn(SCHEDULE_API, Object.assign({ action, agencyId: AGENCY && AGENCY.id }, extra || {}));
  }
  function errorText(e) {
    if (e && e.code && ERRORS[e.code]) return ERRORS[e.code];
    if (isMissing(e)) return 'The schedule isn’t switched on for this dashboard yet. Email support@aftercallapp.com and we’ll turn it on.';
    return (e && e.message) || 'Something went wrong. Please try again.';
  }
  // The function not being deployed yet answers 404 (or fails the browser's preflight).
  function isMissing(e) {
    if (!e || e.code) return false;
    return /not found|failed to fetch|networkerror|load failed/i.test(String(e.message || ''));
  }

  // ── the published schedule ─────────────────────────────────────────────────

  function load() {
    if (!AGENCY || LOCKED) return Promise.resolve();
    const seq = ++S.seq;
    const from = P.zonedToUtc(keyAdd(S.week, -1) + 'T00:00', S.tz);
    const to = P.zonedToUtc(keyAdd(S.week, 8) + 'T00:00', S.tz);
    return api('schedule', { from, to })
      .then((res) => {
        if (seq !== S.seq) return;
        S.data = res;
        S.dirty = false;
        S.unavailable = false;
        renderAll();
      })
      .catch((e) => {
        if (seq !== S.seq) return;
        if (isMissing(e)) {
          S.unavailable = true;
          S.data = null;
          renderAll();
          return;
        }
        if (e && e.code === 'billing_required') return; // the dashboard's own load shows the billing screen
        if (!S.data) el('schGrid').innerHTML = '<div class="empty">' + esc(errorText(e)) + '</div>';
        else flash('schMsg', 'err', errorText(e));
      });
  }

  function rosterById() {
    const map = new Map();
    ((S.data && S.data.roster) || []).forEach((m) => map.set(m.userId, m));
    return map;
  }

  /** The loaded shifts as rows of people for the week on screen. */
  function weekRows() {
    const days = [];
    for (let i = 0; i < 7; i++) days.push(keyAdd(S.week, i));
    const inWeek = new Set(days);
    const roster = rosterById();
    const now = Date.now();
    const people = new Map();
    ((S.data && S.data.shifts) || []).forEach((s) => {
      const start = wall(s.startsAt, S.tz);
      if (!inWeek.has(start.key)) return;
      const end = wall(s.endsAt, S.tz);
      const key = s.userId || 'n:' + P.nameKey(s.name);
      const member = s.userId ? roster.get(s.userId) : null;
      let p = people.get(key);
      if (!p) {
        p = { key, userId: s.userId || null, name: s.memberName || (member && member.name) || s.name, fileName: s.name, station: (member && member.station) || null, byDay: {}, hours: 0, stations: {} };
        people.set(key, p);
      }
      const hours = (Date.parse(s.endsAt) - Date.parse(s.startsAt)) / HOUR;
      p.hours += hours;
      if (s.station) p.stations[s.station] = (p.stations[s.station] || 0) + 1;
      (p.byDay[start.key] = p.byDay[start.key] || []).push({
        id: s.id, userId: s.userId || null, name: s.name, startsAt: s.startsAt, endsAt: s.endsAt, station: s.station, unit: s.unit, position: s.position,
        day: start.key, start: start.minutes, end: end.minutes, hours, past: Date.parse(s.endsAt) <= now,
      });
    });
    const rows = [...people.values()];
    rows.forEach((p) => {
      // Someone with no seat yet sits under the station the schedule puts them at most.
      if (!p.station) p.station = Object.keys(p.stations).sort((a, b) => p.stations[b] - p.stations[a])[0] || null;
    });
    return { days, rows };
  }

  function chipKind(shift) {
    if (shift.hours >= 20) return 'long';
    return shift.start >= 300 && shift.start < 900 ? 'day' : 'night';
  }
  function chipHtml(shift, person, admin) {
    const bits = [fmtHours(shift.hours), shift.unit, shift.position, shift.station && shift.station !== person.station ? shift.station : null].filter(Boolean);
    const inner = '<b>' + hhmm(shift.start) + '–' + hhmm(shift.end) + '</b><span>' + esc(bits.join(' · ')) + '</span>';
    const cls = 'sch-chip ' + chipKind(shift) + (shift.past ? ' past' : '');
    const title = esc(person.name + ', ' + longDate(shift.day) + ', ' + hhmm(shift.start) + ' to ' + hhmm(shift.end));
    if (admin && !shift.past) return '<button type="button" class="' + cls + '" data-shift="' + esc(shift.id) + '" title="' + title + '. Click to edit.">' + inner + '</button>';
    return '<div class="' + cls + '" title="' + title + '">' + inner + '</div>';
  }

  function renderGrid() {
    const box = el('schGrid');
    el('schWeekTitle').textContent = weekTitle(S.week);
    el('schTzNote').textContent = 'Times are shown in ' + tzLabel(S.tz) + '.';
    if (S.unavailable) {
      box.innerHTML = '<div class="sch-emptyweek"><b>The schedule isn’t switched on yet</b>Email <a class="head-link" href="mailto:support@aftercallapp.com">support@aftercallapp.com</a> and we’ll turn it on for your agency.</div>';
      return;
    }
    if (!S.data) { box.innerHTML = '<div class="empty">Loading the schedule…</div>'; return; }

    const admin = isAdmin();
    const { days, rows } = weekRows();
    const today = todayKey();

    // Station filter options come from the people on screen.
    const stations = [...new Set(rows.map((p) => p.station).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (S.station && !stations.includes(S.station)) S.station = '';
    el('schStation').innerHTML = '<option value="">All stations</option>' + stations.map((s) => '<option' + (s === S.station ? ' selected' : '') + '>' + esc(s) + '</option>').join('');
    el('schStation').hidden = stations.length < 2;

    const q = S.search.trim().toLowerCase();
    const shown = rows
      .filter((p) => (!S.station || p.station === S.station) && (!q || p.name.toLowerCase().includes(q) || p.fileName.toLowerCase().includes(q)))
      .sort((a, b) => (a.station ? 0 : 1) - (b.station ? 0 : 1) || String(a.station || '').localeCompare(String(b.station || ''), undefined, { numeric: true }) || a.name.localeCompare(b.name));

    if (!rows.length) {
      box.innerHTML = '<div class="sch-emptyweek"><b>No shifts this week</b>' + (admin ? 'Upload your schedule above, or add a shift.' : 'Nothing has been published for these dates yet.') + '</div>';
      return;
    }
    if (!shown.length) {
      box.innerHTML = '<div class="sch-emptyweek"><b>No one matches</b>Clear the search or the station filter to see everyone.</div>';
      return;
    }

    let html = '<div class="sch-gridwrap"><table class="sch-grid"><thead><tr><th>' + plural(shown.length, 'person', 'people') + '</th>';
    days.forEach((d) => { html += '<th class="' + (d === today ? 'today' : '') + '">' + DOWS[keyDow(d)] + '<span class="dnum">' + +d.slice(8, 10) + '</span></th>'; });
    html += '<th class="hrs">Hours</th></tr></thead><tbody>';

    const grouped = stations.length > 1 && !S.station;
    let lastStation;
    const counts = days.map(() => ({ day: 0, night: 0 }));
    shown.forEach((p) => {
      if (grouped && p.station !== lastStation) {
        lastStation = p.station;
        const n = shown.filter((x) => x.station === p.station).length;
        html += '<tr class="sch-st"><td colspan="9">' + esc(p.station || 'No station') + '<span>' + plural(n, 'person', 'people') + '</span></td></tr>';
      }
      const sub = [grouped ? null : p.station, p.userId ? null : 'Not on AfterCall yet'].filter(Boolean).join(' · ');
      html += '<tr><td class="who"><div class="sch-who"><b>' + esc(p.name) + '</b>' + (sub ? '<span>' + esc(sub) + '</span>' : '') + '</div></td>';
      days.forEach((d, i) => {
        const list = (p.byDay[d] || []).sort((a, b) => a.start - b.start);
        list.forEach((s) => { if (chipKind(s) === 'night') counts[i].night++; else counts[i].day++; });
        html += '<td class="cell' + (d === today ? ' today' : '') + '"' + (admin ? ' data-day="' + d + '" data-person="' + esc(p.key) + '"' : '') + '>' + list.map((s) => chipHtml(s, p, admin)).join('') + '</td>';
      });
      html += '<td class="hrs">' + fmtHours(p.hours) + '</td></tr>';
    });
    html += '</tbody><tfoot><tr><td class="who"><div class="sch-who"><b>Starting each day</b><span>days · nights</span></div></td>';
    counts.forEach((c, i) => { html += '<td class="sch-count' + (days[i] === today ? ' today' : '') + '">' + (c.day + c.night ? '<b>' + c.day + '</b> · <b>' + c.night + '</b>' : '<span>none</span>') + '</td>'; });
    html += '<td class="hrs">' + fmtHours(shown.reduce((n, p) => n + p.hours, 0)) + '</td></tr></tfoot></table></div>';
    box.innerHTML = html;
  }

  function renderStats() {
    const d = S.data;
    const box = el('schStats');
    if (!d) { box.innerHTML = ''; return; }
    const { rows } = weekRows();
    const hours = rows.reduce((n, p) => n + p.hours, 0);
    const last = (d.imports || []).find((i) => !i.removedAt);
    const unmatched = (d.unmatched || []).length;
    const tiles = [
      ['calendar', 'Upcoming shifts', d.upcoming.toLocaleString(), last ? 'last upload ' + whenLabel(last.at) : 'nothing uploaded yet'],
      ['users', 'Scheduled this week', rows.length.toLocaleString(), 'of ' + plural((d.roster || []).length, 'member') + ' with a seat'],
      ['clock', 'Hours this week', Math.round(hours).toLocaleString(), 'scheduled across the team'],
      [unmatched ? 'alert' : 'check', 'Names to match', unmatched.toLocaleString(), unmatched ? 'on the schedule, not on AfterCall yet' : 'everyone is matched to an account'],
    ];
    box.innerHTML = tiles.map((t) => '<div class="rs"><div class="rs-lab">' + ico(t[0]) + esc(t[1]) + '</div><div class="rs-val">' + esc(t[2]) + '</div><div class="rs-sub">' + esc(t[3]) + '</div></div>').join('');
  }

  function rosterOptions(selected, emptyLabel) {
    return '<option value="">' + esc(emptyLabel) + '</option>' + ((S.review && S.review.roster) || (S.data && S.data.roster) || [])
      .map((m) => '<option value="' + esc(m.userId) + '"' + (m.userId === selected ? ' selected' : '') + '>' + esc((m.name || m.email || 'Member') + (m.station ? ' · ' + m.station : '')) + '</option>').join('');
  }

  function renderUnmatched() {
    const card = el('schUnmatchedCard');
    const list = (S.data && S.data.unmatched) || [];
    card.hidden = !list.length || !isAdmin();
    if (card.hidden) return;
    el('schUnmatchedCount').textContent = plural(list.length, 'name');
    el('schUnmatched').innerHTML = list.map((p, i) => '<div class="sch-match"><div class="nm"><b>' + esc(p.name) + '</b><span>'
      + esc(plural(p.shifts, 'upcoming shift') + ' · next ' + whenLabel(p.next) + (p.email ? ' · ' + p.email : '')) + '</span></div>'
      + '<select data-i="' + i + '" aria-label="Member for ' + esc(p.name) + '">' + rosterOptions('', 'Choose the member…') + '</select>'
      + '<button class="btn sm" data-assign="' + i + '">Match</button></div>').join('');
  }

  function renderImports() {
    const card = el('schImportsCard');
    const list = (S.data && S.data.imports) || [];
    card.hidden = !isAdmin() || (!list.length && !(S.data && S.data.upcoming));
    if (card.hidden) return;
    el('schClearAll').hidden = !(S.data && S.data.upcoming);
    if (!list.length) { el('schImports').innerHTML = '<div class="empty">No uploads yet. Shifts added one at a time don’t appear here.</div>'; return; }
    el('schImports').innerHTML = '<div class="tablewrap"><table><thead><tr><th>File</th><th>Uploaded</th><th>Dates</th><th>What changed</th><th>People</th><th></th></tr></thead><tbody>'
      + list.map((i) => {
        const changed = [i.added ? i.added + ' added' : null, i.updated ? i.updated + ' updated' : null, i.removed ? i.removed + ' removed' : null, i.unchanged ? i.unchanged + ' unchanged' : null].filter(Boolean).join(' · ') || 'No changes';
        const people = i.peopleMatched + ' matched' + (i.peopleUnmatched ? ' · ' + i.peopleUnmatched + ' not yet' : '');
        const dates = i.rangeStart && i.rangeEnd ? whenLabel(i.rangeStart) + ' – ' + whenLabel(i.rangeEnd) : '';
        const action = i.removedAt
          ? '<span class="head-note">Removed ' + esc(whenLabel(i.removedAt)) + '</span>'
          : '<button class="btn ghost sm" data-undo="' + esc(i.id) + '">Remove what it added</button>';
        return '<tr><td><b>' + esc(i.fileName || 'Schedule') + '</b><div class="head-note">' + (i.mode === 'replace' ? 'Replaced these dates' : 'Added to the schedule') + '</div></td>'
          + '<td>' + esc(whenLabel(i.at)) + (i.by ? '<div class="head-note">' + esc(i.by) + '</div>' : '') + '</td>'
          + '<td>' + esc(dates) + '</td><td>' + esc(changed) + '</td><td>' + esc(people) + (i.notified ? '<div class="head-note">' + i.notified + ' notified</div>' : '') + '</td><td style="text-align:right">' + action + '</td></tr>';
      }).join('') + '</tbody></table></div>';
  }

  function renderAll() {
    renderStats();
    renderGrid();
    renderUnmatched();
    renderImports();
    el('schUploadCard').hidden = S.unavailable;
    el('schGridCard').classList.toggle('sch-off', S.unavailable);
  }

  // ── upload: read the file ──────────────────────────────────────────────────

  function readFile(file) {
    clearMsg('schUploadMsg');
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) { flash('schUploadMsg', 'err', 'That file is over 10 MB. Export just the schedule, or a shorter date range.'); return; }
    const name = file.name || 'Schedule';
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (ext === 'xls') { flash('schUploadMsg', 'err', 'That is an older Excel format. Open it and use Save As to make an .xlsx or .csv file, then upload that.'); return; }
    if (['pdf', 'doc', 'docx', 'png', 'jpg', 'jpeg', 'numbers', 'pages'].includes(ext)) { flash('schUploadMsg', 'err', 'We can read Excel (.xlsx) and .csv files. Export your schedule as one of those and upload it.'); return; }
    const work = ext === 'xlsx' || ext === 'xlsm'
      ? file.arrayBuffer().then((buf) => P.readXlsx(buf))
      : file.text().then((text) => [{ name: 'Sheet', rows: P.parseDelimited(text) }]);
    work
      .then((sheets) => {
        const usable = (sheets || []).filter((s) => s.rows && s.rows.length);
        if (!usable.length) throw new Error('empty_file');
        S.review = {
          fileName: name.slice(0, 120), sheets: usable, sheet: 0, opts: {}, codes: {}, mode: 'replace', notify: true,
          built: null, matches: null, matchKey: '', matchError: null, overrides: new Map(), editing: new Set(), roster: null, busy: false, mapOpen: false,
        };
        // Start on the sheet that reads best.
        let best = -1;
        usable.forEach((s, i) => {
          const n = P.buildShifts(s.rows, {}).shifts.length;
          if (n > best) { best = n; S.review.sheet = i; }
        });
        rebuild();
      })
      .catch((e) => {
        const code = String((e && e.message) || '');
        const text = code === 'unsupported_browser' ? 'This browser can’t open Excel files. Save the schedule as .csv and upload that, or use a current version of Chrome, Edge, Safari or Firefox.'
          : code === 'empty_file' ? 'That file is empty.'
          : 'We couldn’t read that file. Upload an Excel (.xlsx) or .csv file.';
        flash('schUploadMsg', 'err', text);
      });
  }

  function reviewRows() { return S.review.sheets[S.review.sheet].rows; }

  function rebuild() {
    const r = S.review;
    r.built = P.buildShifts(reviewRows(), Object.assign({}, r.opts, { codes: r.codes }));
    renderReview();
    const key = r.built.people.map((p) => P.nameKey(p.name) + '|' + (p.email || '')).join('\n');
    if (key === r.matchKey) return;
    r.matchKey = key;
    r.matches = null;
    r.matchError = null;
    if (!r.built.people.length) return;
    api('match', { people: r.built.people.map((p) => ({ name: p.name, email: p.email })) })
      .then((res) => {
        if (S.review !== r || r.matchKey !== key) return;
        r.matches = new Map();
        (res.people || []).forEach((m, i) => r.matches.set(P.nameKey(r.built.people[i].name), m));
        r.roster = res.roster || [];
        renderReview();
      })
      .catch((e) => {
        if (S.review !== r || r.matchKey !== key) return;
        r.matchError = errorText(e);
        r.matchKey = '';
        renderReview();
      });
  }

  function matchedUser(nameKey) {
    const r = S.review;
    if (r.overrides.has(nameKey)) return r.overrides.get(nameKey) || null;
    const m = r.matches && r.matches.get(nameKey);
    return (m && m.userId) || null;
  }

  // ── upload: the review ─────────────────────────────────────────────────────

  function layoutLabel(built) {
    if (built.layout === 'list') return 'One row per shift';
    if (built.layout === 'grid') return 'People by day';
    return 'Layout not recognized';
  }

  function mappingHtml(r) {
    const rows = reviewRows();
    const headerRow = r.opts.headerRow != null ? r.opts.headerRow : r.built.headerRow != null ? r.built.headerRow : 0;
    const headers = rows[headerRow] || [];
    const map = Object.assign({}, r.built.map || {}, r.opts.map || {});
    const colOptions = (sel) => '<option value="-1">Not in this file</option>' + headers.map((h, c) => '<option value="' + c + '"' + (sel === c ? ' selected' : '') + '>' + esc((h || 'Column ' + (c + 1)).slice(0, 40)) + '</option>').join('');
    const rowOptions = rows.slice(0, 15).map((row, i) => '<option value="' + i + '"' + (i === headerRow ? ' selected' : '') + '>Row ' + (i + 1) + ': ' + esc(row.filter(Boolean).slice(0, 4).join(', ').slice(0, 60)) + '</option>').join('');
    return '<div class="sch-opts"><div><label for="schHeaderRow">The row with the column names</label><select id="schHeaderRow">' + rowOptions + '</select></div></div>'
      + '<div class="sch-mapgrid">' + MAP_FIELDS.map((f) => '<div><label>' + f[1] + '</label><select data-map="' + f[0] + '">' + colOptions(map[f[0]] != null ? map[f[0]] : -1) + '</select></div>').join('') + '</div>'
      + '<p class="sch-hint">A file needs a name (or first and last name), a date and a start time, plus an end time, a number of hours or a shift code.</p>';
  }

  function codesHtml(r) {
    const built = r.built;
    const unknown = Object.keys(built.unknownCodes || {});
    const used = Object.keys(built.codesUsed || {});
    if (!unknown.length && !used.length) return '';
    const rowFor = (code, known) => {
      const cur = r.codes[code] || (known ? P.DEFAULT_CODES[code] : null);
      const count = known ? '' : plural(built.unknownCodes[code], 'time');
      return '<tr><td class="shrink"><span class="sch-code">' + esc(code) + '</span></td><td><div class="sch-codegrid">'
        + '<input type="time" data-code="' + esc(code) + '" data-part="start" aria-label="Start time for ' + esc(code) + '" value="' + (cur ? hhmm(cur.start) : '') + '" />'
        + '<input type="number" data-code="' + esc(code) + '" data-part="hours" aria-label="Hours for ' + esc(code) + '" min="0.25" max="168" step="0.25" placeholder="hours" value="' + (cur ? cur.hours : '') + '" />'
        + '<span class="head-note">' + (known ? (cur ? 'starts ' + hhmm(cur.start) + ', ' + fmtHours(cur.hours) : '') : 'used ' + count + ' · leave blank to skip it') + '</span></div></td>'
        + '<td class="shrink">' + (known || cur ? '<span class="sch-pill ok">' + ico('check') + 'Set</span>' : '<span class="sch-pill no">' + ico('alert') + 'Skipped</span>') + '</td></tr>';
    };
    return '<div class="sch-sec"><h4>Shift codes</h4><p>' + (unknown.length ? 'Tell us what your codes mean. A code with no times is treated as a day off and skipped.' : 'Check that these codes mean what your agency means by them.') + '</p>'
      + '<div class="sch-scroll"><table><thead><tr><th>Code</th><th>Starts at and runs for</th><th></th></tr></thead><tbody>'
      + unknown.map((c) => rowFor(c, false)).join('') + used.map((c) => rowFor(c, true)).join('') + '</tbody></table></div></div>';
  }

  function peopleHtml(r) {
    const people = r.built.people;
    if (!people.length) return '';
    if (r.matchError) return '<div class="sch-sec"><h4>People</h4><div class="msg err" style="display:block">' + esc(r.matchError) + ' <a class="head-link" data-act="retry-match">Try again</a></div></div>';
    if (!r.matches) return '<div class="sch-sec"><h4>People</h4><p>Checking ' + plural(people.length, 'name') + ' against your roster…</p></div>';
    const rows = people.map((p) => {
      const key = P.nameKey(p.name);
      const m = r.matches.get(key) || {};
      const userId = matchedUser(key);
      return { p, key, m, userId, order: userId ? 2 : m.ambiguous ? 0 : 1 };
    }).sort((a, b) => a.order - b.order || a.p.name.localeCompare(b.p.name));
    const missing = rows.filter((x) => !x.userId).length;
    const body = rows.map((x) => {
      const member = x.userId && (r.roster || []).find((m) => m.userId === x.userId);
      const picking = !x.userId || r.editing.has(x.key);
      const who = picking
        ? '<select data-person="' + esc(x.key) + '" aria-label="Member for ' + esc(x.p.name) + '">' + rosterOptions(x.userId, 'Not on AfterCall yet') + '</select>'
        : '<b>' + esc((member && (member.name || member.email)) || x.m.memberName || 'Member') + '</b> <a class="head-link" data-act="change" data-key="' + esc(x.key) + '">Change</a>';
      const pill = x.userId
        ? '<span class="sch-pill ok">' + ico('check') + (r.overrides.has(x.key) ? 'Matched by you' : x.m.by === 'email' ? 'Matched by email' : 'Matched by name') + '</span>'
        : '<span class="sch-pill no">' + ico('alert') + (x.m.ambiguous ? 'More than one match' : 'No account yet') + '</span>';
      return '<tr><td><b>' + esc(x.p.name) + '</b>' + (x.p.email ? '<div class="head-note">' + esc(x.p.email) + '</div>' : '') + '</td><td class="num">' + x.p.shifts + '</td><td>' + who + '</td><td class="shrink">' + pill + '</td></tr>';
    }).join('');
    return '<div class="sch-sec"><h4>People</h4><p>' + (missing
      ? plural(missing, 'name') + ' on the file ' + (missing === 1 ? 'doesn’t' : 'don’t') + ' match anyone with a seat. Pick the member, or leave it: the shifts stay on the schedule and appear in their app when they join your agency with the same name or email.'
      : 'Everyone on the file is matched to a member. Their shifts will appear in their AfterCall calendar.') + '</p>'
      + '<div class="sch-scroll"><table><thead><tr><th>Name on the file</th><th class="num">Shifts</th><th>Member</th><th></th></tr></thead><tbody>' + body + '</tbody></table></div></div>';
  }

  function warningsHtml(built) {
    const items = Object.keys(built.warningCounts || {}).map((reason) => {
      const rows = built.warnings.filter((w) => w.reason === reason).slice(0, 6).map((w) => w.row);
      return '<li>' + plural(built.warningCounts[reason], 'row') + ' with ' + (WARNING_TEXT[reason] || reason) + (rows.length ? ' (row ' + rows.join(', ') + (built.warningCounts[reason] > rows.length ? ', …' : '') + ')' : '') + '</li>';
    });
    if (built.duplicates) items.push('<li>' + plural(built.duplicates, 'repeated row') + ' for the same person and start time. The last one in the file is used.</li>');
    if (built.truncated) items.push('<li>Only the first ' + P.MAX_SHIFTS.toLocaleString() + ' shifts were read. Split the file into smaller date ranges for the rest.</li>');
    if (!items.length) return '';
    return '<div class="sch-sec"><h4>Rows we left out</h4><ul class="sch-warns">' + items.join('') + '</ul></div>';
  }

  function previewHtml(built) {
    if (!built.shifts.length) return '';
    const rows = built.shifts.slice(0, 8).map((s) => '<tr><td><b>' + esc(s.name) + '</b></td><td>' + esc(localLabel(s.start)) + '</td><td>' + esc(localLabel(s.end)) + '</td><td>' + esc(s.station || '') + '</td><td>' + esc(s.unit || '') + '</td><td>' + esc(s.position || '') + '</td></tr>').join('');
    return '<div class="sch-sec"><h4>Preview</h4><p>The first ' + Math.min(8, built.shifts.length) + ' of ' + plural(built.shifts.length, 'shift') + ', as they will be saved.</p>'
      + '<div class="sch-scroll"><table><thead><tr><th>Name</th><th>Starts</th><th>Ends</th><th>Station</th><th>Unit</th><th>Position</th></tr></thead><tbody>' + rows + '</tbody></table></div></div>';
  }

  function renderReview() {
    const r = S.review;
    const pick = el('schPick');
    const box = el('schReview');
    if (!r) { pick.hidden = false; box.hidden = true; box.innerHTML = ''; return; }
    pick.hidden = true;
    box.hidden = false;
    const built = r.built;
    const n = built.shifts.length;
    const skipped = Object.keys(built.warningCounts || {}).reduce((sum, k) => sum + built.warningCounts[k], 0);
    const unknown = built.layout === 'unknown';

    let html = '<div class="sch-file"><div class="fname">' + ico('file') + '<span>' + esc(r.fileName) + '</span></div><span class="layout">' + layoutLabel(built) + '</span><span class="grow"></span>'
      + '<button class="btn ghost sm" data-act="cancel">Choose another file</button></div>';

    html += '<div class="sch-opts">';
    if (r.sheets.length > 1) html += '<div><label for="schSheet">Sheet</label><select id="schSheet">' + r.sheets.map((s, i) => '<option value="' + i + '"' + (i === r.sheet ? ' selected' : '') + '>' + esc(s.name) + '</option>').join('') + '</select></div>';
    html += '<div><label for="schTz">Times in this file are in</label><select id="schTz">' + tzOptions(S.tz) + '</select></div>';
    html += '<div><label for="schOrder">Dates are written</label><select id="schOrder"><option value="mdy"' + (built.order === 'mdy' ? ' selected' : '') + '>Month first (12/25/2026)</option><option value="dmy"' + (built.order === 'dmy' ? ' selected' : '') + '>Day first (25/12/2026)</option></select></div>';
    if (built.needsMonth || r.opts.month) {
      const m = r.opts.month;
      html += '<div><label for="schMonth">Which month is this?</label><input type="month" id="schMonth" value="' + (m ? m.y + '-' + pad(m.m) : '') + '" /></div>';
    }
    html += '</div>';

    if (built.needsMonth && !r.opts.month) html += '<div class="msg err" style="display:block">The columns are numbered by day, with no month. Pick the month above.</div>';

    if (unknown) {
      html += '<div class="sch-sec"><h4>Which column is which?</h4><p>We couldn’t tell from the column names. Pick them here.</p>' + mappingHtml(r) + '</div>';
    } else if (built.layout === 'list') {
      html += '<details class="sch-details"' + (r.mapOpen ? ' open' : '') + '><summary>Wrong columns? Fix them</summary>' + mappingHtml(r) + '</details>';
    }

    html += '<div class="sch-tiles">'
      + '<div class="sch-tile"><b>' + n.toLocaleString() + '</b><span>' + (n === 1 ? 'shift' : 'shifts') + '</span></div>'
      + '<div class="sch-tile"><b>' + built.people.length.toLocaleString() + '</b><span>' + (built.people.length === 1 ? 'person' : 'people') + '</span></div>'
      + '<div class="sch-tile"><b>' + (built.range ? esc(built.range.from === built.range.to ? shortDate(built.range.from) : shortDate(built.range.from) + ' – ' + shortDate(built.range.to)) : '—') + '</b><span>dates covered</span></div>'
      + '<div class="sch-tile' + (skipped ? ' warn' : '') + '"><b>' + skipped.toLocaleString() + '</b><span>' + (skipped === 1 ? 'row left out' : 'rows left out') + '</span></div></div>';

    html += codesHtml(r) + peopleHtml(r) + warningsHtml(built) + previewHtml(built);

    if (n) {
      const range = built.range.from === built.range.to ? 'on ' + shortDate(built.range.from) : 'between ' + shortDate(built.range.from) + ' and ' + shortDate(built.range.to);
      html += '<div class="sch-sec"><h4>How should this be published?</h4><div class="sch-choice">'
        + '<label class="' + (r.mode === 'replace' ? 'on' : '') + '"><input type="radio" name="schMode" value="replace"' + (r.mode === 'replace' ? ' checked' : '') + ' /><div><b>Replace the schedule for these dates</b><span>Upcoming shifts ' + range + ' that are not in this file are removed. Use this when the file is your whole schedule.</span></div></label>'
        + '<label class="' + (r.mode === 'merge' ? 'on' : '') + '"><input type="radio" name="schMode" value="merge"' + (r.mode === 'merge' ? ' checked' : '') + ' /><div><b>Add to the schedule</b><span>Nothing is removed. Shifts in the file are added, and ones already on the schedule are updated.</span></div></label>'
        + '</div><label class="sch-check"><input type="checkbox" id="schNotify"' + (r.notify ? ' checked' : '') + ' />Send a notification to people whose shifts changed</label></div>';
    }

    const ready = n > 0 && !!r.matches && !r.busy;
    html += '<div class="sch-actions"><button class="btn" data-act="publish"' + (ready ? '' : ' disabled') + '>' + ico('upload') + (r.busy ? 'Publishing…' : n ? 'Publish ' + plural(n, 'shift') : 'Nothing to publish') + '</button>'
      + '<button class="btn ghost" data-act="cancel">Cancel</button><span class="note">Nothing changes for your team until you publish.</span></div>';

    const scroll = box.querySelectorAll('.sch-scroll');
    const tops = [...scroll].map((s) => s.scrollTop);
    box.innerHTML = html;
    box.querySelectorAll('.sch-scroll').forEach((s, i) => { if (tops[i]) s.scrollTop = tops[i]; });
  }

  function publish() {
    const r = S.review;
    if (!r || r.busy || !r.built.shifts.length || !r.matches) return;
    const built = r.built;
    if (r.mode === 'replace' && S.data && S.data.upcoming && !window.confirm('Replace the schedule ' + (built.range.from === built.range.to ? 'on ' + shortDate(built.range.from) : 'from ' + shortDate(built.range.from) + ' to ' + shortDate(built.range.to)) + '? Upcoming shifts in those dates that are not in this file will be removed.')) return;
    const rows = P.toInstants(built.shifts, S.tz).map((row, i) => {
      const userId = matchedUser(P.nameKey(built.shifts[i].name));
      return userId ? Object.assign(row, { userId }) : row;
    });
    r.busy = true;
    clearMsg('schUploadMsg');
    renderReview();
    api('import', { rows, mode: r.mode, tz: S.tz, fileName: r.fileName, notify: r.notify })
      .then((res) => {
        const parts = [plural(res.added || 0, 'shift') + ' added'];
        if (res.updated) parts.push(res.updated + ' updated');
        if (res.removed) parts.push(res.removed + ' removed');
        if (res.unchanged) parts.push(res.unchanged + ' unchanged');
        let text = 'Published. ' + parts.join(', ') + '.';
        if (res.notified) text += ' ' + plural(res.notified, 'person', 'people') + ' notified.';
        if (res.peopleUnmatched) text += ' ' + plural(res.peopleUnmatched, 'name') + ' still to match, below.';
        // Land on the first week the file covers (or this week, if it starts in the past).
        const first = built.range.from > todayKey() ? built.range.from : todayKey();
        S.week = weekOf(first);
        S.review = null;
        renderReview();
        el('schFile').value = '';
        flash('schUploadMsg', 'ok', text);
        return load();
      })
      .catch((e) => {
        r.busy = false;
        renderReview();
        flash('schUploadMsg', 'err', errorText(e));
      });
  }

  function onReviewChange(ev) {
    const r = S.review;
    const t = ev.target;
    if (!r || !t) return;
    if (t.id === 'schSheet') { r.sheet = +t.value; r.opts = {}; r.codes = {}; r.overrides.clear(); r.editing.clear(); return rebuild(); }
    if (t.id === 'schTz') { saveTz(t.value); renderReview(); if (S.data) { S.week = weekOf(todayKey()); load(); } return; }
    if (t.id === 'schOrder') { r.opts.order = t.value; return rebuild(); }
    if (t.id === 'schMonth') {
      const m = /^(\d{4})-(\d{2})$/.exec(t.value);
      r.opts.month = m ? { y: +m[1], m: +m[2] } : undefined;
      return rebuild();
    }
    if (t.id === 'schHeaderRow' || t.dataset.map) {
      const map = {};
      el('schReview').querySelectorAll('[data-map]').forEach((s) => { map[s.dataset.map] = +s.value; });
      if (t.id === 'schHeaderRow') {
        // A new header row: read its names again before trusting the old picks.
        r.opts = { order: r.opts.order, layout: 'list', headerRow: +t.value, map: { name: -1 } };
        const guess = P.buildShifts([reviewRows()[+t.value] || []].concat(reviewRows().slice(+t.value + 1, +t.value + 3)), { layout: 'list' });
        r.opts.map = Object.assign({ name: -1 }, guess.map || {});
      } else {
        r.opts.layout = 'list';
        r.opts.headerRow = +el('schHeaderRow').value;
        r.opts.map = map;
      }
      r.mapOpen = true;
      return rebuild();
    }
    if (t.dataset.code) {
      const code = t.dataset.code;
      const inputs = el('schReview').querySelectorAll('[data-code="' + (window.CSS && CSS.escape ? CSS.escape(code) : code) + '"]');
      let start = null;
      let hours = null;
      inputs.forEach((i) => {
        if (i.dataset.part === 'start') start = P.parseTime(i.value);
        else hours = parseFloat(i.value);
      });
      if (start != null && isFinite(hours) && hours > 0 && hours <= 168) { r.codes[code] = { start, hours }; return rebuild(); }
      if (r.codes[code] && (start == null || !isFinite(hours))) { delete r.codes[code]; return rebuild(); }
      return;
    }
    if (t.dataset.person) {
      r.overrides.set(t.dataset.person, t.value || '');
      r.editing.delete(t.dataset.person);
      return renderReview();
    }
    if (t.name === 'schMode') { r.mode = t.value === 'merge' ? 'merge' : 'replace'; return renderReview(); }
    if (t.id === 'schNotify') { r.notify = t.checked; }
  }

  function onReviewClick(ev) {
    const r = S.review;
    const t = ev.target.closest('[data-act]');
    if (!r || !t) return;
    const act = t.dataset.act;
    if (act === 'cancel') { S.review = null; el('schFile').value = ''; clearMsg('schUploadMsg'); return renderReview(); }
    if (act === 'publish') return publish();
    if (act === 'change') { r.editing.add(t.dataset.key); return renderReview(); }
    if (act === 'retry-match') return rebuild();
  }

  // ── add or edit one shift ──────────────────────────────────────────────────

  function findShift(id) {
    return ((S.data && S.data.shifts) || []).find((s) => s.id === id) || null;
  }
  function closeModal() {
    const m = el('schModal');
    if (m) m.remove();
    document.removeEventListener('keydown', onModalKey);
  }
  function onModalKey(ev) { if (ev.key === 'Escape') closeModal(); }

  function openModal(opts) {
    closeModal();
    const shift = opts.shift || null;
    const roster = (S.data && S.data.roster) || [];
    const start = shift ? wall(shift.startsAt, S.tz) : { key: opts.day || todayKey(), minutes: 420 };
    const hours = shift ? Math.round(((Date.parse(shift.endsAt) - Date.parse(shift.startsAt)) / HOUR) * 100) / 100 : 12;
    const userId = shift ? shift.userId : opts.userId || '';
    const other = shift ? !shift.userId : !!opts.name;
    const typed = shift && !shift.userId ? shift.name : opts.name || '';
    const stations = [...new Set(roster.map((m) => m.station).concat(((S.data && S.data.shifts) || []).map((s) => s.station)).filter(Boolean))].sort();

    const wrap = document.createElement('div');
    wrap.className = 'sch-modal';
    wrap.id = 'schModal';
    wrap.innerHTML = '<div class="box" role="dialog" aria-modal="true" aria-labelledby="schModalTitle"><div class="ttl" id="schModalTitle">' + (shift ? 'Edit shift' : 'Add a shift') + '</div>'
      + '<label for="schmWho">Who</label><select id="schmWho">' + roster.map((m) => '<option value="' + esc(m.userId) + '"' + (m.userId === userId ? ' selected' : '') + '>' + esc((m.name || m.email || 'Member') + (m.station ? ' · ' + m.station : '')) + '</option>').join('')
      + '<option value="__other"' + (other || !roster.length ? ' selected' : '') + '>Someone who isn’t on AfterCall yet…</option></select>'
      + '<div id="schmNameRow"' + (other || !roster.length ? '' : ' hidden') + '><label for="schmName">Their name</label><input id="schmName" maxlength="120" value="' + esc(typed) + '" placeholder="First and last name" /></div>'
      + '<div class="row"><div><label for="schmDate">Date</label><input type="date" id="schmDate" value="' + start.key + '" /></div><div><label for="schmStart">Starts</label><input type="time" id="schmStart" value="' + hhmm(start.minutes) + '" /></div></div>'
      + '<label for="schmHours">Length</label><div class="sch-len" id="schmLen">' + [8, 10, 12, 16, 24, 48].map((h) => '<button type="button" data-h="' + h + '">' + h + 'h</button>').join('') + '<input type="number" id="schmHours" min="0.25" max="168" step="0.25" value="' + hours + '" aria-label="Hours" /></div>'
      + '<div class="sch-ends" id="schmEnds"></div>'
      + '<div class="row"><div><label for="schmStation">Station</label><input id="schmStation" maxlength="80" list="schmStations" value="' + esc((shift && shift.station) || opts.station || '') + '" /><datalist id="schmStations">' + stations.map((s) => '<option value="' + esc(s) + '"></option>').join('') + '</datalist></div>'
      + '<div><label for="schmUnit">Unit</label><input id="schmUnit" maxlength="40" value="' + esc((shift && shift.unit) || '') + '" placeholder="Medic 12" /></div></div>'
      + '<label for="schmPosition">Position</label><input id="schmPosition" maxlength="60" value="' + esc((shift && shift.position) || '') + '" placeholder="Paramedic" />'
      + '<label class="check"><input type="checkbox" id="schmNotify" checked />Send them a notification</label>'
      + '<div id="schmMsg" class="msg"></div>'
      + '<div class="foot">' + (shift ? '<button class="btn danger" id="schmDelete">Remove</button>' : '') + '<span class="grow"></span><button class="btn ghost" id="schmCancel">Cancel</button><button class="btn" id="schmSave">' + (shift ? 'Save' : 'Add shift') + '</button></div></div>';
    document.body.appendChild(wrap);
    document.addEventListener('keydown', onModalKey);

    const q = (id) => wrap.querySelector('#' + id);
    const ends = () => {
      const startIso = P.zonedToUtc(q('schmDate').value + 'T' + q('schmStart').value, S.tz);
      const h = parseFloat(q('schmHours').value);
      q('schmLen').querySelectorAll('button').forEach((b) => b.classList.toggle('on', +b.dataset.h === h));
      if (!startIso || !isFinite(h) || h <= 0) { q('schmEnds').textContent = ''; return null; }
      const endIso = new Date(Date.parse(startIso) + h * HOUR).toISOString();
      const w = wall(endIso, S.tz);
      q('schmEnds').textContent = 'Ends ' + longDate(w.key) + ' at ' + hhmm(w.minutes) + ' (' + tzLabel(S.tz) + ')';
      return { startIso, endIso };
    };
    ends();
    ['schmDate', 'schmStart', 'schmHours'].forEach((id) => q(id).addEventListener('input', ends));
    q('schmLen').addEventListener('click', (ev) => { const b = ev.target.closest('button'); if (b) { q('schmHours').value = b.dataset.h; ends(); } });
    q('schmWho').addEventListener('change', () => {
      const isOther = q('schmWho').value === '__other';
      q('schmNameRow').hidden = !isOther;
      if (isOther) q('schmName').focus();
      else if (!shift && !q('schmStation').value) {
        const m = roster.find((x) => x.userId === q('schmWho').value);
        if (m && m.station) q('schmStation').value = m.station;
      }
    });
    wrap.addEventListener('mousedown', (ev) => { if (ev.target === wrap) closeModal(); });
    q('schmCancel').addEventListener('click', closeModal);
    const fail = (text) => { const m = q('schmMsg'); m.className = 'msg err'; m.textContent = text; };

    q('schmSave').addEventListener('click', () => {
      const times = ends();
      const who = q('schmWho').value;
      const name = q('schmName').value.trim();
      if (who === '__other' && !name) return fail(ERRORS.name_required);
      if (!times) return fail(ERRORS.bad_times);
      const payload = {
        startsAt: times.startIso, endsAt: times.endIso,
        station: q('schmStation').value.trim() || null, unit: q('schmUnit').value.trim() || null, position: q('schmPosition').value.trim() || null,
        notify: q('schmNotify').checked,
      };
      if (shift) payload.id = shift.id;
      if (who === '__other') { payload.name = name; payload.userId = null; } else payload.userId = who;
      q('schmSave').disabled = true;
      api('save_shift', payload)
        .then(() => {
          closeModal();
          flash('schMsg', 'ok', shift ? 'Shift updated.' : 'Shift added.');
          const day = wall(times.startIso, S.tz).key;
          if (weekOf(day) !== S.week) S.week = weekOf(day);
          return load();
        })
        .catch((e) => { q('schmSave').disabled = false; fail(errorText(e)); });
    });
    if (shift) {
      q('schmDelete').addEventListener('click', () => {
        if (!window.confirm('Remove this shift from the schedule? It also leaves their AfterCall calendar.')) return;
        q('schmDelete').disabled = true;
        api('delete', { ids: [shift.id], notify: q('schmNotify').checked })
          .then(() => { closeModal(); flash('schMsg', 'ok', 'Shift removed.'); return load(); })
          .catch((e) => { q('schmDelete').disabled = false; fail(errorText(e)); });
      });
    }
    (other || !roster.length ? q('schmName') : q('schmWho')).focus();
  }

  // ── wiring ─────────────────────────────────────────────────────────────────

  function goWeek(delta) {
    S.week = delta === 0 ? weekOf(todayKey()) : keyAdd(S.week, delta * 7);
    clearMsg('schMsg');
    renderGrid();
    load();
  }

  function wire() {
    if (S.wired) return;
    S.wired = true;
    const drop = el('schDrop');
    el('schFile').addEventListener('change', (ev) => readFile(ev.target.files && ev.target.files[0]));
    ['dragenter', 'dragover'].forEach((type) => drop.addEventListener(type, (ev) => { ev.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach((type) => drop.addEventListener(type, (ev) => { ev.preventDefault(); drop.classList.remove('over'); }));
    drop.addEventListener('drop', (ev) => readFile(ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0]));
    drop.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); el('schFile').click(); } });

    el('schReview').addEventListener('change', onReviewChange);
    el('schReview').addEventListener('click', onReviewClick);
    el('schReview').addEventListener('toggle', (ev) => { if (S.review && ev.target.classList && ev.target.classList.contains('sch-details')) S.review.mapOpen = ev.target.open; }, true);

    el('schPrev').addEventListener('click', () => goWeek(-1));
    el('schNext').addEventListener('click', () => goWeek(1));
    el('schToday').addEventListener('click', () => goWeek(0));
    el('schSearch').addEventListener('input', (ev) => { S.search = ev.target.value; renderGrid(); });
    el('schStation').addEventListener('change', (ev) => { S.station = ev.target.value; renderGrid(); });
    el('schAdd').addEventListener('click', () => openModal({ day: todayKey() > S.week && todayKey() <= keyAdd(S.week, 6) ? todayKey() : S.week }));

    el('schGrid').addEventListener('click', (ev) => {
      if (!isAdmin()) return;
      const chip = ev.target.closest('[data-shift]');
      if (chip) { const shift = findShift(chip.dataset.shift); if (shift) openModal({ shift }); return; }
      const cell = ev.target.closest('td[data-day]');
      if (!cell || ev.target.closest('.sch-chip')) return;
      const key = cell.dataset.person;
      const row = weekRows().rows.find((p) => p.key === key);
      openModal({ day: cell.dataset.day, userId: key.indexOf('n:') === 0 ? '' : key, name: key.indexOf('n:') === 0 && row ? row.fileName : '', station: row ? row.station : '' });
    });

    el('schUnmatched').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-assign]');
      if (!btn) return;
      const i = +btn.dataset.assign;
      const person = S.data.unmatched[i];
      const sel = el('schUnmatched').querySelector('select[data-i="' + i + '"]');
      if (!person || !sel || !sel.value) { if (sel) sel.focus(); return; }
      btn.disabled = true;
      api('assign', { name: person.name, userId: sel.value })
        .then((res) => { flash('schUnmatchedMsg', 'ok', person.name + ' is matched. ' + plural(res.changed || 0, 'shift') + ' will appear in their app.'); return load(); })
        .catch((e) => { btn.disabled = false; flash('schUnmatchedMsg', 'err', errorText(e)); });
    });

    el('schImports').addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-undo]');
      if (!btn) return;
      if (!window.confirm('Remove the shifts this upload added that haven’t started yet? Shifts it replaced are not brought back.')) return;
      btn.disabled = true;
      api('delete', { importId: btn.dataset.undo, notify: true })
        .then((res) => { flash('schImportsMsg', 'ok', plural(res.removed || 0, 'shift') + ' removed.'); return load(); })
        .catch((e) => { btn.disabled = false; flash('schImportsMsg', 'err', errorText(e)); });
    });
    el('schClearAll').addEventListener('click', () => {
      const n = (S.data && S.data.upcoming) || 0;
      if (!window.confirm('Remove all ' + plural(n, 'upcoming shift') + ' from the schedule? They also leave everyone’s AfterCall calendar. This can’t be undone.')) return;
      api('delete', { allUpcoming: true, notify: true })
        .then((res) => { flash('schImportsMsg', 'ok', plural(res.removed || 0, 'shift') + ' removed.'); return load(); })
        .catch((e) => flash('schImportsMsg', 'err', errorText(e)));
    });
  }

  function reset() {
    S.agencyId = AGENCY ? AGENCY.id : null;
    S.tz = loadTz(S.agencyId);
    S.week = weekOf(todayKey());
    S.data = null;
    S.dirty = true;
    S.review = null;
    S.search = '';
    S.station = '';
    S.unavailable = false;
    S.seq++;
    if (el('schSearch')) el('schSearch').value = '';
    if (el('schFile')) el('schFile').value = '';
    ['schUploadMsg', 'schMsg', 'schUnmatchedMsg', 'schImportsMsg'].forEach((id) => { if (el(id)) clearMsg(id); });
    renderReview();
    renderAll();
  }

  function pageActive() { return el('page-schedule') && el('page-schedule').classList.contains('active'); }

  window.TeamsSchedule = {
    /** The Schedule tab was opened. */
    show() {
      if (!P || !el('page-schedule') || !AGENCY) return;
      wire();
      if (S.agencyId !== AGENCY.id) reset();
      if (S.dirty || !S.data) load();
    },
    /** The dashboard's Refresh button, or a different agency was opened. */
    refresh() {
      if (!P || !el('page-schedule') || !AGENCY) return;
      wire();
      if (S.agencyId !== AGENCY.id) reset();
      S.dirty = true;
      if (pageActive()) load();
    },
  };

  // The dashboard can finish signing in before this file has loaded.
  if (pageActive() && AGENCY && el('app') && el('app').style.display !== 'none') window.TeamsSchedule.show();
})();
