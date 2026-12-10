// node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');
const P = require('../teams-schedule-parse.js');

const today = new Date(2026, 11, 10); // Dec 10, 2026
const build = (text, opts) => P.buildShifts(P.parseDelimited(text), Object.assign({ today }, opts || {}));

test('csv: quotes, doubled quotes, newlines in a field, semicolons, a BOM', () => {
  assert.deepEqual(P.parseDelimited('﻿Name,Note\r\n"Lee, Dana","said ""hi""\nthere"\r\n\r\n'), [
    ['Name', 'Note'],
    ['Lee, Dana', 'said "hi" there'],
  ]);
  assert.deepEqual(P.parseDelimited('a;b;c\n1;2;3'), [['a', 'b', 'c'], ['1', '2', '3']]);
  assert.deepEqual(P.parseDelimited('a\tb\n1\t2'), [['a', 'b'], ['1', '2']]);
});

test('list: the shipped template reads cleanly', () => {
  const out = build(fs.readFileSync(path.join(__dirname, '../downloads/teams-schedule-template.csv'), 'utf8'));
  assert.equal(out.layout, 'list');
  assert.equal(out.shifts.length, 3);
  assert.deepEqual(out.shifts[0], {
    name: 'Dana Lee', email: 'dana.lee@example.org', start: '2026-12-14T07:00', end: '2026-12-14T19:00',
    station: 'Station 2', unit: 'Medic 12', position: 'Paramedic', row: 2,
  });
  // 19:00 to 07:00 ends the next morning; 07:00 to 07:00 is a 24.
  assert.equal(out.shifts[1].end, '2026-12-15T07:00');
  assert.equal(out.shifts[2].end, '2026-12-16T07:00');
  assert.equal(out.people.length, 3);
  assert.deepEqual(out.range, { from: '2026-12-14', to: '2026-12-15' });
});

test('list: other spellings of the same columns', () => {
  const out = build(
    [
      'Agency schedule export,,,,,',
      'Employee,Shift Date,Time In,Hours,Truck,Role,Home phone,Notes',
      '"Ortiz, Sam",Mon 12/14,1900,12,M12,EMT,555-0100,likes nights',
      'Dana Lee,"December 15, 2026",7:00 AM,24,M7,Medic,555-0101,',
      'Riley Chen,2026-12-16,7a,10.5,,,,',
    ].join('\n'),
  );
  assert.equal(out.layout, 'list');
  assert.equal(out.headerRow, 1);
  assert.deepEqual(
    out.shifts.map((s) => [s.name, s.start, s.end, s.unit, s.position]),
    [
      ['Sam Ortiz', '2026-12-14T19:00', '2026-12-15T07:00', 'M12', 'EMT'],
      ['Dana Lee', '2026-12-15T07:00', '2026-12-16T07:00', 'M7', 'Medic'],
      ['Riley Chen', '2026-12-16T07:00', '2026-12-16T17:30', null, null],
    ],
  );
  // Columns that are not part of a schedule never make it into a shift.
  assert.ok(!JSON.stringify(out.shifts).includes('555-'));
  assert.ok(!JSON.stringify(out.shifts).includes('likes nights'));
});

test('list: start and end as date-times, first and last name, a shift code column', () => {
  const a = build('First Name,Last Name,Start,End\nDana,Lee,12/31/2026 19:00,1/1/2027 07:00\n');
  assert.deepEqual([a.shifts[0].name, a.shifts[0].start, a.shifts[0].end], ['Dana Lee', '2026-12-31T19:00', '2027-01-01T07:00']);
  const b = build('Name,Date,Shift\nDana Lee,12/14,D\nDana Lee,12/15,N\nDana Lee,12/16,OFF\nDana Lee,12/17,B\n');
  assert.deepEqual(b.shifts.map((s) => s.start), ['2026-12-14T07:00', '2026-12-15T19:00']);
  assert.deepEqual(b.unknownCodes, { b: 1 });
  const c = build('Name,Date,Shift\nDana Lee,12/17,B\n', { codes: { B: { start: 8 * 60, hours: 24 } } });
  assert.deepEqual([c.shifts[0].start, c.shifts[0].end], ['2026-12-17T08:00', '2026-12-18T08:00']);
});

test('list: rows that cannot be a shift are skipped with a reason', () => {
  const out = build(
    ['Name,Date,Start,End', 'Dana Lee,,07:00,19:00', 'Sam Ortiz,12/14,,', 'Riley Chen,12/14,07:00,', 'Old Timer,6/1/2026,07:00,19:00', ',12/14,07:00,19:00'].join('\n'),
  );
  assert.equal(out.shifts.length, 0);
  assert.deepEqual(out.warningCounts, { no_date: 1, no_start: 1, no_end: 1, too_old: 1 });
});

test('list: the same person and start twice keeps the later row', () => {
  const out = build('Name,Date,Start,End\nDana Lee,12/14,07:00,19:00\ndana lee,12/14,07:00,17:00\n');
  assert.equal(out.shifts.length, 1);
  assert.equal(out.shifts[0].end, '2026-12-14T17:00');
  assert.equal(out.duplicates, 1);
});

test('grid: the shipped template reads cleanly', () => {
  const out = build(fs.readFileSync(path.join(__dirname, '../downloads/teams-schedule-grid-template.csv'), 'utf8'));
  assert.equal(out.layout, 'grid');
  assert.equal(out.people.length, 4);
  const dana = out.shifts.filter((s) => s.name === 'Dana Lee');
  assert.deepEqual(dana.map((s) => [s.start, s.end, s.station]), [
    ['2026-12-14T07:00', '2026-12-14T19:00', 'Station 2'],
    ['2026-12-15T07:00', '2026-12-15T19:00', 'Station 2'],
    ['2026-12-18T19:00', '2026-12-19T07:00', 'Station 2'],
    ['2026-12-19T19:00', '2026-12-20T07:00', 'Station 2'],
  ]);
  const riley = out.shifts.filter((s) => s.name === 'Riley Chen');
  assert.deepEqual(riley.map((s) => s.end), ['2026-12-15T07:00', '2026-12-18T07:00', '2026-12-21T07:00']);
  assert.equal(out.shifts.filter((s) => s.name === 'Jordan Kim')[0].end, '2026-12-14T17:00');
});

test('grid: weekday headers, a weekday row, time ranges with a unit, unknown codes', () => {
  const out = build(
    [
      'Crew,Mon 12/14,Tue 12/15,Wed 12/16',
      ',Mon,Tue,Wed',
      'Dana Lee,7a-7p M12,X,1900-0700',
      'Sam Ortiz,A,PTO,',
      'Totals,2,0,1',
    ].join('\n'),
  );
  assert.equal(out.layout, 'grid');
  assert.deepEqual(out.shifts.map((s) => [s.name, s.start, s.end, s.unit]), [
    ['Dana Lee', '2026-12-14T07:00', '2026-12-14T19:00', 'M12'],
    ['Dana Lee', '2026-12-16T19:00', '2026-12-17T07:00', null],
  ]);
  assert.deepEqual(out.unknownCodes, { a: 1 });
});

test('grid: day numbers under a month title, running into the next month', () => {
  const out = build(['December 2026', 'Name,28,29,30,31,1,2,3', 'Dana Lee,D,,,N,D,,'].join('\n'));
  assert.equal(out.layout, 'grid');
  assert.deepEqual(out.shifts.map((s) => s.start), ['2026-12-28T07:00', '2026-12-31T19:00', '2027-01-01T07:00']);
  const noTitle = build(['Name,1,2,3,4,5,6,7', 'Dana Lee,D,,,N,D,,'].join('\n'));
  assert.equal(noTitle.needsMonth, true);
  const told = build(['Name,1,2,3,4,5,6,7', 'Dana Lee,D,,,N,D,,'].join('\n'), { month: { y: 2027, m: 1 } });
  assert.deepEqual(told.shifts.map((s) => s.start), ['2027-01-01T07:00', '2027-01-04T19:00', '2027-01-05T07:00']);
});

test('dates: day-first files are noticed, a year is inferred, names are not months', () => {
  const out = build('Name,Date,Start,End\nDana Lee,25/12/2026,07:00,19:00\nDana Lee,03/01/2027,07:00,19:00\n');
  assert.equal(out.order, 'dmy');
  assert.deepEqual(out.shifts.map((s) => s.start), ['2026-12-25T07:00', '2027-01-03T07:00']);
  assert.deepEqual(P.parseDate('1/3', { today }), { y: 2027, m: 1, d: 3, rest: '' });
  assert.deepEqual(P.parseDate('11/28', { today }), { y: 2026, m: 11, d: 28, rest: '' });
  assert.equal(P.parseDate('Mary 5', { today }), null);
  assert.equal(P.parseDate('2/30/2027', { today }), null);
});

test('times and ranges', () => {
  assert.deepEqual(['0700', '7:00 AM', '7a', '19:00:00', '7p', '1900 hrs', '12:00 am', '12pm', 'noon', '2400'].map(P.parseTime), [420, 420, 420, 1140, 1140, 1140, 0, 720, 720, 0]);
  assert.deepEqual(['25:00', '7', 'day', '13pm', ''].map(P.parseTime), [null, null, null, null, null]);
  assert.deepEqual(P.parseTimeRange('7:00 PM to 7:00 AM'), { start: 1140, end: 420 });
  assert.equal(P.parseTimeRange('Station 2'), null);
});

test('time zones: wall-clock stays wall-clock across a clock change', () => {
  const [s] = P.toInstants([{ name: 'A', email: null, start: '2027-03-13T19:00', end: '2027-03-14T07:00', station: null, unit: null, position: null }], 'America/Chicago');
  assert.equal(s.startsAt, '2027-03-14T01:00:00Z'); // CST, UTC-6
  assert.equal(s.endsAt, '2027-03-14T12:00:00Z'); // CDT, UTC-5: an 11-hour night
  assert.equal(P.zonedToUtc('2026-07-01T19:00', 'America/New_York'), '2026-07-01T23:00:00Z');
  assert.equal(P.zonedToUtc('2026-12-14T07:00', 'America/Phoenix'), '2026-12-14T14:00:00Z');
});

// ── .xlsx ────────────────────────────────────────────────────────────────────

function zip(files, deflate) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    const body = deflate ? zlib.deflateRawSync(data) : data;
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, body);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(deflate ? 8 : 0, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...chunks, cdBuf, end]));
}

function workbook() {
  // 46370 = 2026-12-14. Style 1 = date, 2 = time, 3 = date-time (custom format).
  return {
    'xl/workbook.xml': '<workbook xmlns:r="x"><sheets><sheet name="Notes" sheetId="1" r:id="rId1"/><sheet name="December" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/styles.xml': '<styleSheet><numFmts count="1"><numFmt numFmtId="164" formatCode="m/d/yyyy\\ h:mm"/></numFmts><cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="20"/><xf numFmtId="164"/></cellXfs></styleSheet>',
    'xl/sharedStrings.xml': '<sst><si><t>Name</t></si><si><t>Date</t></si><si><t>Start</t></si><si><t>End</t></si><si><r><t>Dana </t></r><r><t>Lee &amp; Co</t></r></si><si><t>Station</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml':
      '<worksheet><sheetData>' +
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="F1" t="s"><v>5</v></c></row>' +
      '<row r="2"><c r="A2" t="s"><v>4</v></c><c r="B2" s="1"><v>46370</v></c><c r="C2" s="2"><v>0.2916666667</v></c><c r="D2" s="2"><v>0.7916666667</v></c><c r="F2"><v>2</v></c></row>' +
      '<row r="3"><c r="A3" t="inlineStr"><is><t>Sam Ortiz</t></is></c><c r="C3" s="3"><v>46370.7916666667</v></c><c r="D3" s="3"><v>46371.2916666667</v></c></row>' +
      '</sheetData></worksheet>',
  };
}

for (const deflate of [false, true]) {
  test(`xlsx (${deflate ? 'deflated' : 'stored'}): dates, times, shared and inline strings, the first sheet with rows`, async () => {
    const sheets = await P.readXlsx(zip(workbook(), deflate));
    assert.equal(sheets.length, 1);
    assert.equal(sheets[0].name, 'December');
    assert.deepEqual(sheets[0].rows, [
      ['Name', 'Date', 'Start', 'End', '', 'Station'],
      ['Dana Lee & Co', '2026-12-14', '07:00', '19:00', '', '2'],
      ['Sam Ortiz', '', '2026-12-14 19:00', '2026-12-15 07:00'],
    ]);
    const out = P.buildShifts(sheets[0].rows, { today });
    assert.deepEqual(out.shifts.map((s) => [s.name, s.start, s.end, s.station]), [
      ['Dana Lee & Co', '2026-12-14T07:00', '2026-12-14T19:00', '2'],
      ['Sam Ortiz', '2026-12-14T19:00', '2026-12-15T07:00', null],
    ]);
  });
}

test('xlsx: a file that is not a spreadsheet says so', async () => {
  await assert.rejects(() => P.readXlsx(new Uint8Array([1, 2, 3, 4])), /not_a_spreadsheet/);
});

test('list: columns the reader could not name can be pointed out by hand', () => {
  const rows = P.parseDelimited('Who is on,When,Clock on,Clock off\nDana Lee,12/14,07:00,19:00\n');
  assert.equal(P.buildShifts(rows, { today }).layout, 'unknown');
  const out = P.buildShifts(rows, { today, layout: 'list', headerRow: 0, map: { name: 0, date: 1, start: 2, end: 3 } });
  assert.deepEqual([out.shifts[0].name, out.shifts[0].start, out.shifts[0].end], ['Dana Lee', '2026-12-14T07:00', '2026-12-14T19:00']);
});
