import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ledgerRows,
  markersIn,
  staleRows,
  unledgeredMarkers,
} from './check-marker-ledger.mjs';

// Built from parts so this spec does not itself carry a marker the ledger
// would have to record.
const TOKEN = ['pony', 'tail'].join('');
const OTHER_TOKEN = ['short', 'cut'].join('');
const LONG_TEXT = `${TOKEN}: process-local fair share, like the adaptive limit it divides; share it through Redis when Production runs several instances.`;

void test('finds a marker and keeps the text from the token', () => {
  const markers = markersIn(`const a = 1;\n// ${LONG_TEXT}\n`);

  assert.deepEqual(markers, [{ line: 2, text: LONG_TEXT }]);
});

void test('ignores a marker token with no text and the convention wording', () => {
  assert.deepEqual(markersIn(`// ${OTHER_TOKEN}:`), []);
  assert.deepEqual(
    markersIn(`// the \`${TOKEN}:\` note names the ceiling`),
    [],
  );
});

void test('reads table rows and skips the header', () => {
  const rows = ledgerRows(
    [
      '| Marker | Outcome |',
      '| --- | --- |',
      `| src/a.ts:10 ${LONG_TEXT} | accepted: it is bounded. |`,
    ].join('\n'),
  );

  assert.deepEqual(rows, [
    { path: 'src/a.ts', text: LONG_TEXT, outcome: 'accepted: it is bounded.' },
  ]);
});

void test('reads a row whose marker text contains a colon', () => {
  const rows = ledgerRows(
    `| src/a.ts:3 ${OTHER_TOKEN}: note: two colons | accepted |`,
  );

  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.path, 'src/a.ts');
});

void test('reports a marker with no row and accepts a covered one', () => {
  const shortText = `${OTHER_TOKEN}: scans without deduplication.`;
  const files = [
    { path: 'src/a.ts', text: LONG_TEXT },
    { path: 'src/b.ts', text: shortText },
  ];
  const rows = [{ path: 'src/a.ts', text: LONG_TEXT, outcome: 'accepted' }];

  assert.deepEqual(unledgeredMarkers(files, rows), [`src/b.ts ${shortText}`]);
});

void test('a row for another file does not cover the marker', () => {
  const files = [{ path: 'src/b.ts', text: LONG_TEXT }];
  const rows = [{ path: 'src/a.ts', text: LONG_TEXT, outcome: 'accepted' }];

  assert.equal(unledgeredMarkers(files, rows).length, 1);
});

void test('a reworded marker is not covered by the old row', () => {
  const files = [
    {
      path: 'src/a.ts',
      text: `${TOKEN}: one Redis client is kept for compatibility reasons and the probes still construct it directly.`,
    },
  ];
  const rows = [{ path: 'src/a.ts', text: LONG_TEXT, outcome: 'accepted' }];

  assert.equal(unledgeredMarkers(files, rows).length, 1);
});

void test('reports a row whose marker is gone', () => {
  const rows = [{ path: 'src/a.ts', text: LONG_TEXT, outcome: 'accepted' }];

  assert.deepEqual(staleRows([], rows), [`src/a.ts ${LONG_TEXT.slice(0, 40)}`]);
});
