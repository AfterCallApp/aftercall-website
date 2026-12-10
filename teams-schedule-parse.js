/*
 * AfterCall Teams: reads a schedule file in the browser.
 *
 * A spreadsheet (.xlsx) or a .csv goes in; a list of shifts comes out:
 *   { name, email, start: 'YYYY-MM-DDTHH:MM', end: 'YYYY-MM-DDTHH:MM', station, unit, position, row }
 * (wall-clock times; toInstants() turns them into UTC for one time zone).
 *
 * Two layouts are understood:
 *   list : one row per shift, with a header row (Name, Date, Start, End, Station, Unit, Position ...)
 *   grid : one row per person, one column per day, a shift code or a time range in each cell
 *
 * Only the columns named above are read. Every other column in the file is
 * ignored and never leaves the browser.
 *
 * No dependencies, no DOM: the same file runs in Node for the tests
 * (tests/teams-schedule-parse.test.js).
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AfterCallScheduleParse = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_SHIFTS = 5000;
  const MAX_ROWS = 20000;
  const MAX_SHIFT_MINUTES = 7 * 24 * 60;

  // ── text helpers ───────────────────────────────────────────────────────────

  function clean(v) {
    return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f​-‏﻿]/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function norm(v) {
    return clean(v).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }
  function pad(n) {
    return String(n).padStart(2, '0');
  }
  function nameKey(v) {
    return clean(v).toLowerCase();
  }
  /** "Lee, Dana" -> "Dana Lee". Anything else is left as written. */
  function tidyName(v) {
    const s = clean(v);
    const parts = s.split(',').map((p) => p.trim()).filter(Boolean);
    if (parts.length === 2 && !/\d/.test(s)) return (parts[1] + ' ' + parts[0]).slice(0, 120);
    return s.slice(0, 120);
  }

  // ── delimited text (.csv, .tsv, pasted) ────────────────────────────────────

  function sniffDelimiter(text) {
    const sample = text.slice(0, 8000);
    let best = ',';
    let bestScore = -1;
    for (const d of [',', ';', '\t', '|']) {
      const lines = sample.split(/\r?\n/).filter((l) => l.trim()).slice(0, 12);
      if (!lines.length) continue;
      const counts = lines.map((l) => {
        let n = 0;
        let quoted = false;
        for (const ch of l) {
          if (ch === '"') quoted = !quoted;
          else if (ch === d && !quoted) n++;
        }
        return n;
      });
      const min = Math.min.apply(null, counts);
      const score = min > 0 ? min * 100 - (Math.max.apply(null, counts) - min) : 0;
      if (score > bestScore) {
        bestScore = score;
        best = d;
      }
    }
    return best;
  }

  /** RFC 4180-ish: quoted fields, doubled quotes, newlines inside quotes. */
  function parseDelimited(text, delimiter) {
    let src = String(text == null ? '' : text);
    if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
    const d = delimiter || sniffDelimiter(src);
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (quoted) {
        if (ch === '"') {
          if (src[i + 1] === '"') {
            field += '"';
            i++;
          } else quoted = false;
        } else field += ch;
      } else if (ch === '"' && field === '') quoted = true;
      else if (ch === d) {
        row.push(field);
        field = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && src[i + 1] === '\n') i++;
        row.push(field);
        field = '';
        rows.push(row);
        row = [];
        if (rows.length >= MAX_ROWS) break;
      } else field += ch;
    }
    if (field !== '' || row.length) {
      row.push(field);
      rows.push(row);
    }
    return rows.map((r) => r.map(clean)).filter((r) => r.some((c) => c !== ''));
  }

  // ── .xlsx (a zip of XML): read without a library ───────────────────────────

  function u16(b, o) {
    return b[o] | (b[o + 1] << 8);
  }
  function u32(b, o) {
    return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  }

  async function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'undefined') throw new Error('unsupported_browser');
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  /** Every entry of a zip, by name, as a function that returns its text. */
  function zipEntries(bytes) {
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
      if (u32(bytes, i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('not_a_spreadsheet');
    const count = u16(bytes, eocd + 10);
    let p = u32(bytes, eocd + 16);
    const out = {};
    const decoder = new TextDecoder('utf-8');
    for (let n = 0; n < count && p + 46 <= bytes.length; n++) {
      if (u32(bytes, p) !== 0x02014b50) break;
      const method = u16(bytes, p + 10);
      const csize = u32(bytes, p + 20);
      const nameLen = u16(bytes, p + 28);
      const extraLen = u16(bytes, p + 30);
      const commentLen = u16(bytes, p + 32);
      const local = u32(bytes, p + 42);
      const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
      p += 46 + nameLen + extraLen + commentLen;
      out[name] = async function () {
        const dataStart = local + 30 + u16(bytes, local + 26) + u16(bytes, local + 28);
        const data = bytes.subarray(dataStart, dataStart + csize);
        if (method === 0) return decoder.decode(data);
        if (method === 8) return decoder.decode(await inflateRaw(data));
        throw new Error('not_a_spreadsheet');
      };
    }
    return out;
  }

  function xmlText(s) {
    return String(s)
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(parseInt(n, 10)))
      .replace(/&amp;/g, '&');
  }
  function attr(tag, name) {
    const m = new RegExp('(?:^|\\s)' + name + '="([^"]*)"').exec(tag);
    return m ? xmlText(m[1]) : null;
  }
  /** The text of every <t> inside a shared string or an inline string. */
  function richText(xml) {
    let out = '';
    const re = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    let m;
    // Phonetic runs (<rPh>) repeat the text in another script; leave them out.
    const body = xml.replace(/<rPh[\s\S]*?<\/rPh>/g, '');
    while ((m = re.exec(body))) out += xmlText(m[1]);
    return out;
  }

  const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
  function isDateFormatCode(code) {
    const bare = String(code).replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '');
    return /[dmyhs]/i.test(bare) && !/general/i.test(bare);
  }

  /** An Excel serial day number as the text a person would have typed. */
  function serialToText(serial, date1904) {
    if (!isFinite(serial)) return '';
    const whole = Math.floor(serial + 1e-9);
    let minutes = Math.round((serial - whole) * 1440);
    let day = whole;
    if (minutes >= 1440) {
      minutes -= 1440;
      day += 1;
    }
    const time = pad(Math.floor(minutes / 60)) + ':' + pad(minutes % 60);
    if (day === 0) return time;
    const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
    const d = new Date(epoch + day * 86400000);
    const date = d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
    return minutes ? date + ' ' + time : date;
  }

  function colIndex(ref) {
    let n = 0;
    for (const ch of ref) {
      const c = ch.charCodeAt(0);
      if (c < 65 || c > 90) break;
      n = n * 26 + (c - 64);
    }
    return n - 1;
  }

  function sheetRows(xml, shared, dateStyles, date1904) {
    const rows = [];
    const rowRe = /<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g;
    let rm;
    while ((rm = rowRe.exec(xml)) && rows.length < MAX_ROWS) {
      const cells = [];
      const body = rm[1] || '';
      const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cm;
      let next = 0;
      while ((cm = cellRe.exec(body))) {
        const tag = cm[1];
        const inner = cm[2] || '';
        const ref = attr(tag, 'r');
        const col = ref ? colIndex(ref) : next;
        next = col + 1;
        if (col < 0 || col > 400) continue;
        const type = attr(tag, 't');
        const vm = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner);
        const raw = vm ? xmlText(vm[1]) : '';
        let value = '';
        if (type === 's') value = shared[parseInt(raw, 10)] || '';
        else if (type === 'inlineStr') value = richText(inner);
        else if (type === 'b') value = raw === '1' ? 'TRUE' : 'FALSE';
        else if (type === 'str' || type === 'e') value = raw;
        else if (raw !== '') {
          const style = parseInt(attr(tag, 's') || '0', 10);
          const num = Number(raw);
          value = dateStyles.has(style) && isFinite(num) ? serialToText(num, date1904) : String(isFinite(num) ? +num.toFixed(10) : raw);
        }
        while (cells.length < col) cells.push('');
        cells[col] = clean(value);
      }
      if (cells.some((c) => c !== '')) rows.push(cells);
    }
    return rows;
  }

  /** Every sheet of an .xlsx as rows of text: [{ name, rows }]. */
  async function readXlsx(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const zip = zipEntries(bytes);
    if (!zip['xl/workbook.xml']) throw new Error('not_a_spreadsheet');
    const workbook = await zip['xl/workbook.xml']();
    const date1904 = /<workbookPr\b[^>]*date1904="(?:1|true)"/.test(workbook);

    const shared = [];
    if (zip['xl/sharedStrings.xml']) {
      const xml = await zip['xl/sharedStrings.xml']();
      const re = /<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g;
      let m;
      while ((m = re.exec(xml))) shared.push(richText(m[1] || ''));
    }

    const dateStyles = new Set();
    if (zip['xl/styles.xml']) {
      const xml = await zip['xl/styles.xml']();
      const custom = {};
      const fmtRe = /<numFmt\b([^>]*)\/?>/g;
      let m;
      while ((m = fmtRe.exec(xml))) {
        const id = parseInt(attr(m[1], 'numFmtId') || '', 10);
        if (isFinite(id)) custom[id] = attr(m[1], 'formatCode') || '';
      }
      const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml);
      if (xfs) {
        const xfRe = /<xf\b([^>]*?)\/?>/g;
        let i = 0;
        while ((m = xfRe.exec(xfs[1]))) {
          const id = parseInt(attr(m[1], 'numFmtId') || '0', 10);
          if (BUILTIN_DATE_FORMATS.has(id) || (custom[id] != null && isDateFormatCode(custom[id]))) dateStyles.add(i);
          i++;
        }
      }
    }

    const targets = {};
    if (zip['xl/_rels/workbook.xml.rels']) {
      const rels = await zip['xl/_rels/workbook.xml.rels']();
      const re = /<Relationship\b([^>]*)\/?>/g;
      let m;
      while ((m = re.exec(rels))) {
        const id = attr(m[1], 'Id');
        let target = attr(m[1], 'Target') || '';
        target = target.replace(/^\/?(xl\/)?/, 'xl/');
        if (id) targets[id] = target;
      }
    }
    const sheets = [];
    const sheetRe = /<sheet\b([^>]*)\/?>/g;
    let sm;
    let n = 0;
    while ((sm = sheetRe.exec(workbook)) && sheets.length < 12) {
      n++;
      const name = attr(sm[1], 'name') || 'Sheet ' + n;
      const rid = attr(sm[1], 'r:id');
      const path = (rid && targets[rid]) || 'xl/worksheets/sheet' + n + '.xml';
      if (attr(sm[1], 'state') === 'hidden' || !zip[path]) continue;
      const rows = sheetRows(await zip[path](), shared, dateStyles, date1904);
      if (rows.length) sheets.push({ name, rows });
    }
    if (!sheets.length) throw new Error('empty_file');
    return sheets;
  }

  // ── dates and times ────────────────────────────────────────────────────────

  const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
  const WEEKDAY_RE = /\b(mon|tue|tues|wed|weds|thu|thur|thurs|fri|sat|sun)(?:day|sday|nesday|rsday|urday)?\b\.?,?/gi;

  /** "Dec", "Sept", "December" -> 12, 9, 12. "Mary" and "Medic" are not months. */
  function monthOf(word) {
    const w = String(word).toLowerCase();
    if (MONTHS[w]) return MONTHS[w];
    return /^(january|february|march|april|june|july|august|september|october|november|december)$/.test(w) ? MONTHS[w.slice(0, 3)] : 0;
  }
  function validDate(y, m, d) {
    if (!(y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
    const t = new Date(Date.UTC(y, m - 1, d));
    if (t.getUTCMonth() !== m - 1) return null;
    return { y, m, d };
  }
  /** The year that puts a month/day nearest to today: last two months stay this year. */
  function inferYear(m, d, today) {
    const ref = today || new Date();
    const y = ref.getFullYear();
    const candidate = Date.UTC(y, m - 1, d);
    const now = Date.UTC(y, ref.getMonth(), ref.getDate());
    if (candidate < now - 60 * 86400000) return y + 1;
    if (candidate > now + 305 * 86400000) return y - 1;
    return y;
  }
  function fullYear(y) {
    return y < 100 ? 2000 + y : y;
  }

  /**
   * A calendar date out of a cell: "2026-12-14", "12/14/2026", "12/14", "Mon 12/14",
   * "Dec 14", "14 Dec 2026", "December 14, 2026". opts.order = 'mdy' (default) | 'dmy'.
   * Returns { y, m, d, rest } (rest = what was left, e.g. a time) or null.
   */
  function parseDate(text, opts) {
    const o = opts || {};
    let s = clean(text).replace(WEEKDAY_RE, ' ').replace(/\s+/g, ' ').trim();
    if (!s) return null;
    let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s]+(.*))?$/.exec(s);
    if (m) {
      const v = validDate(+m[1], +m[2], +m[3]);
      return v ? Object.assign(v, { rest: clean(m[4] || '') }) : null;
    }
    m = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2}|\d{4}))?(?:\s+(.*))?$/.exec(s);
    if (m) {
      const a = +m[1];
      const b = +m[2];
      const dmy = o.order === 'dmy';
      const month = dmy ? b : a;
      const day = dmy ? a : b;
      const year = m[3] ? fullYear(+m[3]) : inferYear(month, day, o.today);
      const v = validDate(year, month, day);
      return v ? Object.assign(v, { rest: clean(m[4] || '') }) : null;
    }
    m = /^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:,?\s+(.*))?$/i.exec(s);
    if (m && monthOf(m[1])) {
      const month = monthOf(m[1]);
      const year = m[3] ? +m[3] : inferYear(month, +m[2], o.today);
      const v = validDate(year, month, +m[2]);
      return v ? Object.assign(v, { rest: clean(m[4] || '') }) : null;
    }
    m = /^(\d{1,2})(?:st|nd|rd|th)?[\s-]+([a-z]{3,9})\.?(?:[\s,-]+(\d{2}|\d{4}))?(?:\s+(.*))?$/i.exec(s);
    if (m && monthOf(m[2])) {
      const month = monthOf(m[2]);
      const year = m[3] ? fullYear(+m[3]) : inferYear(month, +m[1], o.today);
      const v = validDate(year, month, +m[1]);
      return v ? Object.assign(v, { rest: clean(m[4] || '') }) : null;
    }
    return null;
  }

  /** Minutes after midnight out of "0700", "07:00", "7:00 AM", "7a", "19:00:00", "7p". Or null. */
  function parseTime(text) {
    const s = clean(text).toLowerCase().replace(/\s*(hrs?|hours|h)\.?$/, '').replace(/\./g, '');
    if (!s) return null;
    if (s === 'noon') return 720;
    if (s === 'midnight') return 0;
    let m = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*(a|am|p|pm)?$/.exec(s);
    if (m) return clockMinutes(+m[1], +m[2], m[3]);
    m = /^(\d{1,2})\s*(a|am|p|pm)$/.exec(s);
    if (m) return clockMinutes(+m[1], 0, m[2]);
    m = /^(\d{2})(\d{2})\s*(a|am|p|pm)?$/.exec(s);
    if (m) return clockMinutes(+m[1], +m[2], m[3]);
    m = /^(\d)(\d{2})$/.exec(s);
    if (m) return clockMinutes(+m[1], +m[2], null);
    return null;
  }
  function clockMinutes(h, min, ampm) {
    if (min > 59) return null;
    if (ampm) {
      if (h < 1 || h > 12) return null;
      const pm = ampm[0] === 'p';
      h = (h % 12) + (pm ? 12 : 0);
    } else if (h === 24 && min === 0) h = 0;
    else if (h > 23) return null;
    return h * 60 + min;
  }

  /** "0700-1900", "7a-7p", "07:00 – 19:00", "7:00 AM to 7:00 PM" -> { start, end } in minutes. */
  function parseTimeRange(text) {
    const s = clean(text);
    const m = /^(.+?)\s*(?:-|–|—|\bto\b|\buntil\b|\bthru\b|>)\s*(.+)$/i.exec(s);
    if (!m) return null;
    const start = parseTime(m[1]);
    const end = parseTime(m[2]);
    if (start == null || end == null) return null;
    // "7-7p": the first half borrows nothing; "7-7" alone is too vague to guess.
    return { start, end };
  }

  function localString(date, minutes) {
    const extraDays = Math.floor(minutes / 1440);
    const t = new Date(Date.UTC(date.y, date.m - 1, date.d + extraDays));
    const mm = ((minutes % 1440) + 1440) % 1440;
    return t.getUTCFullYear() + '-' + pad(t.getUTCMonth() + 1) + '-' + pad(t.getUTCDate()) + 'T' + pad(Math.floor(mm / 60)) + ':' + pad(mm % 60);
  }

  // ── time zones ─────────────────────────────────────────────────────────────

  function offsetMinutes(utcMs, tz) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(utcMs));
    const v = {};
    for (const p of parts) v[p.type] = parseInt(p.value, 10);
    const asUtc = Date.UTC(v.year, v.month - 1, v.day, v.hour % 24, v.minute, v.second);
    return Math.round((asUtc - utcMs) / 60000);
  }
  /** 'YYYY-MM-DDTHH:MM' on the wall in `tz` -> ISO UTC. */
  function zonedToUtc(local, tz) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);
    if (!m) return null;
    const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    let t = guess - offsetMinutes(guess, tz) * 60000;
    const again = offsetMinutes(t, tz);
    t = guess - again * 60000;
    return new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }

  // ── headers ────────────────────────────────────────────────────────────────

  const SYNONYMS = {
    name: ['name', 'employee', 'employee name', 'staff', 'staff name', 'staff member', 'member', 'member name', 'provider', 'crew member', 'crew', 'full name', 'person', 'team member', 'personnel', 'assigned to', 'assigned', 'who'],
    first: ['first name', 'first', 'given name', 'fname', 'firstname'],
    last: ['last name', 'last', 'surname', 'family name', 'lname', 'lastname'],
    email: ['email', 'e mail', 'email address', 'work email', 'mail'],
    date: ['date', 'shift date', 'start date', 'day', 'work date', 'scheduled date', 'date worked'],
    start: ['start', 'start time', 'shift start', 'time in', 'in', 'begin', 'begins', 'from', 'on duty', 'start datetime', 'start date time', 'starts', 'starts at', 'clock in'],
    end: ['end', 'end time', 'shift end', 'time out', 'out', 'finish', 'to', 'off duty', 'end datetime', 'end date time', 'ends', 'ends at', 'until', 'clock out'],
    endDate: ['end date'],
    hours: ['hours', 'hrs', 'length', 'duration', 'shift length', 'total hours', 'scheduled hours'],
    time: ['time', 'times', 'shift time', 'shift times', 'shift hours'],
    shift: ['shift', 'shift type', 'shift code', 'code', 'shift name', 'schedule'],
    station: ['station', 'base', 'location', 'post', 'house', 'quarters', 'site', 'division'],
    unit: ['unit', 'truck', 'rig', 'apparatus', 'vehicle', 'ambulance', 'medic unit', 'unit number', 'unit id', 'car'],
    position: ['position', 'role', 'title', 'rank', 'cert', 'certification', 'level', 'job', 'job title', 'crew position', 'seat'],
  };
  const FIELDS = Object.keys(SYNONYMS);

  function fieldOfHeader(cell) {
    const h = norm(cell);
    if (!h) return null;
    for (const f of FIELDS) if (SYNONYMS[f].includes(h)) return f;
    return null;
  }

  /** The header row of a list file and which column is which. */
  function detectList(rows) {
    let best = null;
    for (let r = 0; r < Math.min(rows.length, 20); r++) {
      const map = {};
      rows[r].forEach((cell, c) => {
        const f = fieldOfHeader(cell);
        if (f && map[f] == null) map[f] = c;
      });
      const hasWho = map.name != null || (map.first != null && map.last != null);
      const hasWhen = map.date != null || map.start != null;
      const score = Object.keys(map).length + (hasWho ? 2 : 0) + (hasWhen ? 2 : 0);
      if (hasWho && hasWhen && (!best || score > best.score)) best = { headerRow: r, map, score };
    }
    return best;
  }

  /** A grid: a row where several cells in a row are dates (or the day numbers of one month). */
  function detectGrid(rows, opts) {
    for (let r = 0; r < Math.min(rows.length, 20); r++) {
      const row = rows[r];
      const dates = [];
      row.forEach((cell, c) => {
        const d = parseDate(cell, opts);
        if (d && !d.rest) dates.push({ col: c, date: d });
      });
      if (dates.length >= 3) {
        const first = dates[0].col;
        return { headerRow: r, dates, nameCol: nameColumn(rows, r, first), emailCol: emailColumn(rows, r, first) };
      }
      // "1 2 3 ... 31" under a "December 2026" title.
      const nums = [];
      row.forEach((cell, c) => {
        if (/^\d{1,2}$/.test(cell) && +cell >= 1 && +cell <= 31) nums.push({ col: c, day: +cell });
      });
      if (nums.length >= 7 && nums.every((n, i) => i === 0 || n.day === nums[i - 1].day + 1 || n.day === 1)) {
        const month = (opts && opts.month) || monthAbove(rows, r, opts);
        if (!month) return { headerRow: r, dates: [], needsMonth: true, nameCol: 0, emailCol: -1 };
        let y = month.y;
        let m = month.m;
        const out = [];
        nums.forEach((n, i) => {
          if (i > 0 && n.day < nums[i - 1].day) {
            m++;
            if (m > 12) {
              m = 1;
              y++;
            }
          }
          const v = validDate(y, m, n.day);
          if (v) out.push({ col: n.col, date: v });
        });
        const first = nums[0].col;
        return { headerRow: r, dates: out, nameCol: nameColumn(rows, r, first), emailCol: emailColumn(rows, r, first) };
      }
    }
    return null;
  }
  function monthAbove(rows, headerRow, opts) {
    for (let r = headerRow; r >= 0; r--) {
      for (const cell of rows[r]) {
        const m = /\b([a-z]{3,9})\.?,?\s+(\d{4})\b/i.exec(cell);
        if (m && monthOf(m[1])) return { y: +m[2], m: monthOf(m[1]) };
        const n = /^(\d{1,2})[/-](\d{4})$/.exec(cell);
        if (n && +n[1] >= 1 && +n[1] <= 12) return { y: +n[2], m: +n[1] };
      }
    }
    return null;
  }
  function nameColumn(rows, headerRow, firstDateCol) {
    for (let c = 0; c < firstDateCol; c++) if (fieldOfHeader(rows[headerRow][c]) === 'name') return c;
    // Otherwise the left-most column that mostly holds words.
    let best = 0;
    let bestScore = -1;
    for (let c = 0; c < firstDateCol; c++) {
      let score = 0;
      for (let r = headerRow + 1; r < Math.min(rows.length, headerRow + 40); r++) {
        const v = rows[r][c] || '';
        if (/[a-z]{2,}/i.test(v) && !/@/.test(v)) score++;
      }
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
    return best;
  }
  function emailColumn(rows, headerRow, firstDateCol) {
    for (let c = 0; c < firstDateCol; c++) {
      if (fieldOfHeader(rows[headerRow][c]) === 'email') return c;
      let hits = 0;
      for (let r = headerRow + 1; r < Math.min(rows.length, headerRow + 20); r++) if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rows[r][c] || '')) hits++;
      if (hits >= 2) return c;
    }
    return -1;
  }

  // ── shift codes (grid cells and a "Shift" column) ──────────────────────────

  const DEFAULT_CODES = {
    d: { start: 420, hours: 12 },
    day: { start: 420, hours: 12 },
    days: { start: 420, hours: 12 },
    am: { start: 420, hours: 12 },
    n: { start: 1140, hours: 12 },
    night: { start: 1140, hours: 12 },
    nights: { start: 1140, hours: 12 },
    pm: { start: 1140, hours: 12 },
    '24': { start: 420, hours: 24 },
    '24h': { start: 420, hours: 24 },
    '48': { start: 420, hours: 48 },
    '48h': { start: 420, hours: 48 },
    '8': { start: 420, hours: 8 },
    '10': { start: 420, hours: 10 },
    '12': { start: 420, hours: 12 },
    '16': { start: 420, hours: 16 },
  };
  const OFF_WORDS = new Set(['', 'off', 'x', '-', '--', '—', '–', 'o', 'rdo', 'pto', 'vac', 'vacation', 'sick', 'leave', 'holiday', 'kelly', 'kelly day', 'k', 'n/a', 'na', 'none', 'day off', 'loa', 'fmla', 'comp', 'trade off']);

  function codeKey(v) {
    return clean(v).toLowerCase().replace(/\s+shift$/, '');
  }

  /**
   * One grid cell (or one "Shift" value): a time range, a known code, or off.
   * -> { off: true } | { start, minutes, extra } | { unknown: code }
   */
  function parseCell(text, codes) {
    const raw = clean(text);
    if (OFF_WORDS.has(raw.toLowerCase())) return { off: true };
    const table = codes || DEFAULT_CODES;
    const whole = table[codeKey(raw)];
    if (whole) return { start: whole.start, minutes: Math.round(whole.hours * 60), extra: '', code: codeKey(raw) };
    const range = parseTimeRange(raw);
    if (range) return fromRange(range, '');
    // "0700-1900 Medic 12", "D / M12", "N St 2": a shift first, a short label after it.
    const parts = raw.split(/\s*[/|\n,;]\s*|\s{2,}/).filter(Boolean);
    const words = raw.split(' ');
    const tries = [];
    if (parts.length > 1) tries.push([parts[0], parts.slice(1).join(' ')]);
    if (words.length > 1) tries.push([words[0], words.slice(1).join(' ')]);
    for (const pair of tries) {
      const r = parseTimeRange(pair[0]);
      if (r) return fromRange(r, pair[1]);
      const c = table[codeKey(pair[0])];
      if (c) return { start: c.start, minutes: Math.round(c.hours * 60), extra: pair[1].slice(0, 40), code: codeKey(pair[0]) };
    }
    return { unknown: codeKey(raw).slice(0, 24) };
  }
  function fromRange(range, extra) {
    let minutes = range.end - range.start;
    if (minutes <= 0) minutes += 1440;
    return { start: range.start, minutes, extra: clean(extra).slice(0, 40) };
  }

  // ── build the shifts ───────────────────────────────────────────────────────

  function text(v, max) {
    const s = clean(v);
    return s ? s.slice(0, max) : null;
  }
  function emailOf(v) {
    const s = clean(v).toLowerCase();
    return /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(s) && s.length <= 254 ? s : null;
  }

  function finishShift(out, shift, today) {
    const minutes = shift.minutes;
    if (!(minutes >= 15 && minutes <= MAX_SHIFT_MINUTES)) return out.warn(shift.row, 'bad_length', shift.name);
    const startDay = Date.UTC(shift.date.y, shift.date.m - 1, shift.date.d);
    const ref = today || new Date();
    const now = Date.UTC(ref.getFullYear(), ref.getMonth(), ref.getDate());
    if (startDay < now - 45 * 86400000) return out.warn(shift.row, 'too_old', shift.name);
    if (startDay > now + 400 * 86400000) return out.warn(shift.row, 'too_far', shift.name);
    if (out.shifts.length >= MAX_SHIFTS) {
      out.truncated = true;
      return;
    }
    out.shifts.push({
      name: shift.name,
      email: shift.email || null,
      start: localString(shift.date, shift.start),
      end: localString(shift.date, shift.start + minutes),
      station: shift.station || null,
      unit: shift.unit || null,
      position: shift.position || null,
      row: shift.row,
    });
  }

  function listShifts(rows, found, opts, out) {
    const map = Object.assign({}, found.map, opts.map || {});
    const col = (r, f) => (map[f] != null && map[f] >= 0 ? r[map[f]] || '' : '');
    for (let i = found.headerRow + 1; i < rows.length; i++) {
      const r = rows[i];
      const rowNo = i + 1;
      const name = tidyName(col(r, 'name') || [col(r, 'first'), col(r, 'last')].filter(Boolean).join(' '));
      if (!name) continue;

      // When: a date column, or a start column that carries its own date.
      const startCell = col(r, 'start');
      let date = parseDate(col(r, 'date'), opts);
      let startText = startCell;
      if (date && date.rest && !startText) startText = date.rest;
      if (!date) {
        const fromStart = parseDate(startCell, opts);
        if (fromStart) {
          date = fromStart;
          startText = fromStart.rest;
        }
      }
      if (!date) {
        out.warn(rowNo, 'no_date', name);
        continue;
      }

      let start = parseTime(startText);
      let minutes = null;
      let extra = '';
      const range = parseTimeRange(col(r, 'time')) || parseTimeRange(startText);
      if (start == null && range) {
        start = range.start;
        minutes = range.end - range.start;
        if (minutes <= 0) minutes += 1440;
      }
      const shiftCode = col(r, 'shift');
      if (start == null && shiftCode) {
        const cell = parseCell(shiftCode, opts.codes);
        if (cell.off) continue;
        if (cell.unknown != null) {
          out.unknownCodes[cell.unknown] = (out.unknownCodes[cell.unknown] || 0) + 1;
          out.warn(rowNo, 'unknown_code', name);
          continue;
        }
        start = cell.start;
        minutes = cell.minutes;
        extra = cell.extra;
        if (cell.code) out.codesUsed[cell.code] = true;
      }
      if (start == null) {
        out.warn(rowNo, 'no_start', name);
        continue;
      }

      if (minutes == null) {
        const endCell = col(r, 'end');
        const endAsDate = parseDate(endCell, opts);
        const endDate = parseDate(col(r, 'endDate'), opts) || (endAsDate && endAsDate.rest ? endAsDate : null);
        const end = parseTime(endAsDate && endAsDate.rest ? endAsDate.rest : endCell);
        const hours = parseFloat(String(col(r, 'hours')).replace(',', '.'));
        if (end != null) {
          if (endDate) {
            const days = Math.round((Date.UTC(endDate.y, endDate.m - 1, endDate.d) - Date.UTC(date.y, date.m - 1, date.d)) / 86400000);
            minutes = days * 1440 + end - start;
          } else {
            minutes = end - start;
            if (minutes <= 0) minutes += 1440;
          }
        } else if (isFinite(hours) && hours > 0) minutes = Math.round(hours * 60);
        else {
          out.warn(rowNo, 'no_end', name);
          continue;
        }
      }

      finishShift(
        out,
        {
          name,
          email: emailOf(col(r, 'email')),
          date,
          start,
          minutes,
          station: text(col(r, 'station'), 80),
          unit: text(col(r, 'unit'), 40) || text(extra, 40),
          position: text(col(r, 'position'), 60),
          row: rowNo,
        },
        opts.today,
      );
    }
  }

  function gridShifts(rows, grid, opts, out) {
    // Optional Station / Unit / Position columns to the left of the days.
    const side = {};
    const firstDateCol = grid.dates.length ? grid.dates[0].col : 0;
    for (let c = 0; c < firstDateCol; c++) {
      const f = fieldOfHeader(rows[grid.headerRow][c]);
      if (f === 'station' || f === 'unit' || f === 'position') side[f] = c;
    }
    for (let i = grid.headerRow + 1; i < rows.length; i++) {
      const r = rows[i];
      const name = tidyName(r[grid.nameCol] || '');
      if (!name || /^(total|totals|notes?|legend|key|coverage|open|vacant|unfilled)\b/i.test(name)) continue;
      // A second header row (weekday names under the dates) is not a person.
      if (grid.dates.every((d) => !r[d.col] || WEEKDAY_ONLY.test(r[d.col]))) continue;
      const email = grid.emailCol >= 0 ? emailOf(r[grid.emailCol]) : null;
      for (const d of grid.dates) {
        const cell = parseCell(r[d.col] || '', opts.codes);
        if (cell.off) continue;
        if (cell.unknown != null) {
          out.unknownCodes[cell.unknown] = (out.unknownCodes[cell.unknown] || 0) + 1;
          continue;
        }
        if (cell.code) out.codesUsed[cell.code] = true;
        finishShift(
          out,
          {
            name,
            email,
            date: d.date,
            start: cell.start,
            minutes: cell.minutes,
            station: side.station != null ? text(r[side.station], 80) : null,
            unit: (side.unit != null ? text(r[side.unit], 40) : null) || text(cell.extra, 40),
            position: side.position != null ? text(r[side.position], 60) : null,
            row: i + 1,
          },
          opts.today,
        );
      }
    }
  }
  const WEEKDAY_ONLY = /^(mon|tue|tues|wed|weds|thu|thur|thurs|fri|sat|sun)(day|sday|nesday|rsday|urday)?\.?$/i;

  /** Are the day/month numbers in this file clearly day-first? ("25/12/2026") */
  function looksDayFirst(rows) {
    let dayFirst = 0;
    let monthFirst = 0;
    for (const r of rows.slice(0, 400)) {
      for (const cell of r) {
        const m = /^(?:[a-z]+\.?,?\s+)?(\d{1,2})[/.-](\d{1,2})(?:[/.-]\d{2,4})?(?:\s|$)/i.exec(cell);
        if (!m) continue;
        if (+m[1] > 12 && +m[2] <= 12) dayFirst++;
        else if (+m[2] > 12 && +m[1] <= 12) monthFirst++;
      }
    }
    return dayFirst > 0 && monthFirst === 0;
  }

  /**
   * rows (arrays of text) -> shifts.
   * opts: { order?: 'mdy'|'dmy', layout?: 'list'|'grid', headerRow?: number, map?: {field: col},
   *         codes?: {code: {start, hours}}, month?: {y, m}, today?: Date }
   */
  function buildShifts(rows, options) {
    const opts = Object.assign({}, options || {});
    const codes = Object.assign({}, DEFAULT_CODES);
    for (const k of Object.keys(opts.codes || {})) {
      const c = opts.codes[k];
      if (c && isFinite(c.start) && isFinite(c.hours) && c.hours > 0) codes[codeKey(k)] = { start: c.start, hours: c.hours };
    }
    opts.codes = codes;
    if (!opts.order) opts.order = looksDayFirst(rows) ? 'dmy' : 'mdy';

    const out = {
      layout: null,
      shifts: [],
      warnings: [],
      warningCounts: {},
      unknownCodes: {},
      codesUsed: {},
      truncated: false,
      order: opts.order,
      warn(row, reason, name) {
        this.warningCounts[reason] = (this.warningCounts[reason] || 0) + 1;
        if (this.warnings.length < 200) this.warnings.push({ row, reason, name: name || null });
      },
    };

    // opts.headerRow + opts.map: the person told us which column is which.
    const forced = opts.headerRow != null && opts.map && (opts.map.name != null || opts.map.first != null) ? { headerRow: opts.headerRow, map: {} } : null;
    const list = opts.layout === 'grid' ? null : forced || detectList(rows);
    const grid = opts.layout === 'list' ? null : detectGrid(rows, opts);
    // A grid whose first column is headed "Name" also looks like a list with no dates; dates in the header win.
    const useGrid = grid && (!list || grid.needsMonth || grid.dates.length >= 3) && !(list && list.map.date != null);

    if (useGrid) {
      out.layout = 'grid';
      out.grid = { headerRow: grid.headerRow, nameCol: grid.nameCol, days: grid.dates.length };
      if (grid.needsMonth) out.needsMonth = true;
      else gridShifts(rows, grid, opts, out);
    } else if (list) {
      out.layout = 'list';
      out.headerRow = list.headerRow;
      out.headers = rows[list.headerRow];
      out.map = Object.assign({}, list.map, opts.map || {});
      listShifts(rows, list, opts, out);
    } else {
      out.layout = 'unknown';
      out.headers = rows[0] || [];
    }

    // One row per person and start, the later row in the file winning (as the server does).
    const seen = new Map();
    for (const s of out.shifts) seen.set(nameKey(s.name) + '|' + s.start, s);
    out.duplicates = out.shifts.length - seen.size;
    out.shifts = [...seen.values()].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.name.localeCompare(b.name)));

    const people = new Map();
    for (const s of out.shifts) {
      const key = nameKey(s.name);
      const p = people.get(key) || { name: s.name, email: null, shifts: 0 };
      p.shifts++;
      p.email = p.email || s.email;
      people.set(key, p);
    }
    out.people = [...people.values()].sort((a, b) => a.name.localeCompare(b.name));
    out.range = out.shifts.length ? { from: out.shifts[0].start.slice(0, 10), to: out.shifts[out.shifts.length - 1].start.slice(0, 10) } : null;
    delete out.warn;
    return out;
  }

  /** Wall-clock shifts -> what the server takes, for one time zone. */
  function toInstants(shifts, tz) {
    return shifts.map((s) => ({
      name: s.name,
      email: s.email,
      startsAt: zonedToUtc(s.start, tz),
      endsAt: zonedToUtc(s.end, tz),
      station: s.station,
      unit: s.unit,
      position: s.position,
    }));
  }

  return {
    MAX_SHIFTS,
    DEFAULT_CODES,
    FIELDS,
    parseDelimited,
    readXlsx,
    parseDate,
    parseTime,
    parseTimeRange,
    parseCell,
    zonedToUtc,
    buildShifts,
    toInstants,
    tidyName,
    nameKey,
    serialToText,
  };
});
