const fs = require('node:fs');
const test = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

// Compile the actual components with the existing TypeScript dependency.
for (const extension of ['.ts', '.tsx']) {
  require.extensions[extension] = (module, filename) => {
    const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 },
      fileName: filename,
    });
    module._compile(outputText, filename);
  };
}
const { DataPanel } = require('../src/components/DataPanel.tsx');

const field = (type, dataLabel, visible = true) => ({
  id: dataLabel, type, dataLabel, label: `Template ${dataLabel}`, visible, standard: false,
  choices: ['A', 'B'], includeEmptyChoice: true,
});
function render({ controls, items, values = {}, bulkCount = 0, locked = new Set(), pinnedFields = [], readOnly = false }) {
  return renderToStaticMarkup(React.createElement(DataPanel, {
    controls, palette: { items, single: false }, row: { id: 1, values }, bulkCount, locked,
    pinnedFields, readOnly, onChange: async () => {}, onCopyPrevious: () => {}, canCopyPrevious: false,
  }));
}

test('unselected and selected species retain their counter input with its template label', () => {
  const controls = [field('Flag', 'Deer'), field('Counter', 'DeerCount')];
  const items = [{ flag: 'Deer', counter: 'DeerCount', key: '1' }];
  for (const selected of ['false', 'true']) {
    const html = render({ controls, items, values: { Deer: selected, DeerCount: '0' } });
    assert.match(html, /<label[^>]*>Template DeerCount<\/label>/);
    assert.equal((html.match(/id="f-DeerCount"/g) || []).length, 1);
    assert.match(html, /aria-label="Template DeerCount \+1"/);
  }
  const bulk = render({ controls, items, bulkCount: 2 });
  assert.match(bulk, /id="f-DeerCount"/);
  assert.doesNotMatch(bulk, /aria-label="Template DeerCount \+1"/);
});

test('stale palette references cannot hide notes or locked fields, and hidden fields stay hidden', () => {
  const controls = [field('Flag', 'Deer'), field('Note', 'Notes'), field('Counter', 'Hidden', false),
    field('Flag', 'HiddenFlag', false), field('Flag', 'EventFlag')];
  const html = render({ controls, items: [
    { flag: 'Deer', counter: 'Notes' }, { flag: 'HiddenFlag', counter: 'Hidden' },
    { flag: 'EventFlag', counter: null }, { flag: 'Missing', counter: 'Notes' },
  ], locked: new Set(['EventFlag']) });
  assert.match(html, /id="f-Notes"/);
  assert.match(html, /id="f-EventFlag" disabled=""/);
  assert.doesNotMatch(html, /Template Hidden/);
});

test('every visible user field type appears in the input panel', () => {
  const types = ['Counter', 'FixedChoice', 'MultiChoice', 'Flag', 'Note', 'MultiLine', 'AlphaNumeric',
    'IntegerAny', 'IntegerPositive', 'DecimalAny', 'DecimalPositive', 'DateTime_', 'Date_', 'Time_'];
  const html = render({ controls: types.map((type, i) => field(type, `Column${i}`)), items: [] });
  types.forEach((_, i) => assert.match(html, new RegExp(`Template Column${i}<`)));
});

test('linked counts stay inside the folded all-fields section, with the selected count at its species', () => {
  const html = render({
    controls: [field('Flag', 'Deer'), field('Counter', 'DeerCount'), field('Note', 'Memo')],
    items: [{ flag: 'Deer', counter: 'DeerCount', key: '1' }],
    values: { Deer: 'true', DeerCount: '2' },
  });
  const details = html.match(/<details>([\s\S]*?)<\/details>/)?.[1];
  assert.ok(details);
  assert.match(details, /id="f-DeerCount"/);
  assert.doesNotMatch(details, /id="f-Memo"/);
  assert.match(html, /<output aria-label="Template DeerCount">2<\/output>/);
  assert.doesNotMatch(html, /<details open/);
});

test('without buttons, editable project fields come before button setup and pinning promotes a field', () => {
  const controls = [field('Note', 'Observer'), field('FixedChoice', 'Condition')];
  const html = render({ controls, items: [], pinnedFields: ['Condition'] });
  const visible = html.split('<details>')[0];
  assert.ok(visible.includes('id="f-Observer"') && visible.includes('id="f-Condition"'));
  assert.ok(visible.indexOf('id="f-Condition"') < visible.indexOf('id="f-Observer"'));
  assert.ok(visible.indexOf('id="f-Observer"') < visible.indexOf('data.configureButtons'));
  assert.doesNotMatch(visible, /class="pal"/);
  const readOnly = render({ controls, items: [], readOnly: true });
  assert.match(readOnly, /id="f-Observer" disabled/);
  assert.doesNotMatch(readOnly, /data.configureButtons/);
});

test('pinning a counter keeps it accessible once per record and during bulk editing', () => {
  const controls = [field('Flag', 'Flower'), field('Counter', 'Petals')];
  const items = [{ flag: 'Flower', counter: 'Petals', key: '1' }];
  for (const [value, bulkCount, inline] of [['true', 0, true], ['false', 0, false], ['true', 3, false]]) {
    const html = render({ controls, items, pinnedFields: ['Petals'], values: { Flower: value, Petals: '4' }, bulkCount });
    const visible = html.split('<details>')[0];
    assert.equal(visible.includes('id="f-Petals"'), !inline);
    assert.equal(visible.includes('<output aria-label="Template Petals">4</output>'), inline);
    assert.equal((html.match(/id="f-Petals"/g) || []).length, 1);
  }
});

test('the input button and its steppers use the display name while the stored field retains its label', () => {
  const html = render({
    controls: [field('Flag', 'Movement'), field('Counter', 'Total')],
    items: [{ flag: 'Movement', counter: 'Total', key: '1', displayName: '走行' }],
    values: { Movement: 'true', Total: '2' },
  });
  assert.match(html, /<span>走行<\/span>/);
  assert.match(html, /aria-label="走行 ＋"/);
  assert.match(html, /aria-label="走行 −"/);
  assert.match(html, /<label[^>]*>Template Total<\/label>/);
});
