const fs = require('node:fs');
const test = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');

require.extensions['.ts'] = (module, filename) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }, fileName: filename,
  });
  module._compile(outputText, filename);
};
const { guidePixels, editGuide } = require('../src/guideGeometry.ts');

const size = { w: 240, h: 120 };
const guide = (shape, points) => ({ id: 'a', shape, name: 'g', color: '#fff', width: 3, points });
const close = (value, expected) => assert.ok(Math.abs(value - expected) < 1e-7, `${value} vs ${expected}`);
function checkPoints(result, expected) {
  assert.equal(result.length, expected.length);
  result.forEach(([x,y], i) => { close(x, expected[i][0]); close(y, expected[i][1]); });
}

test('a legacy rectangle rotates as a four-sided rectangle on a wide image', () => {
  const original = guide('rect', [[0.375, 0.375], [0.625, 0.625]]);
  const rotated = editGuide(original, size, 'rotate', [160, 60], [120, 100]);
  checkPoints(guidePixels(rotated, size), [[135,30], [135,90], [105,90], [105,30]]);
  assert.equal(rotated.shape, 'rect');
  assert.deepEqual(original.points, [[0.375,0.375],[0.625,0.625]]);
  const moved = editGuide(rotated, size, 'move', [200,100], [-100,-100]);
  checkPoints(guidePixels(moved, size), [[30,0], [30,60], [0,60], [0,0]]);
});

test('moving a triangle to an edge preserves all its lengths; editing a vertex preserves the others', () => {
  const tri = guide('triangle', [[0.2,0.2],[0.7,0.3],[0.5,0.8]]);
  const moved = editGuide(tri, size, 'move', [0,0], [999,999]);
  checkPoints(moved.points, [[0.5,0.4],[1,0.5],[0.8,1]]);
  const vertex = editGuide(tri, size, 'vertex', [0,0], [-999,999], 1);
  checkPoints(vertex.points, [[0.2,0.2],[0,1],[0.5,0.8]]);
});

test('rotation uses the circle radius in image pixels; translating and resizing keep its full outline inside', () => {
  const circle = guide('circle', [[0.5,0.5],[0.625,0.5]]);
  checkPoints(guidePixels(editGuide(circle, size, 'rotate', [150,60], [120,90]), size), [[120,60],[120,90]]);
  checkPoints(guidePixels(editGuide(circle, size, 'move', [100,50], [999,999]), size), [[210,90],[240,90]]);
  checkPoints(guidePixels(editGuide(circle, size, 'vertex', [150,60], [999,60], 1), size), [[120,60],[180,60]]);
  checkPoints(guidePixels(editGuide(circle, size, 'vertex', [120,60], [0,0], 0), size), [[30,30],[60,30]]);
});

test('a rotated rectangle resizes on its original axes and stops when another corner hits the image edge', () => {
  const original = guide('rect', [[0.375,0.375],[0.625,0.625]]);
  const rotated = editGuide(original, size, 'rotate', [150,60], [150,90]);
  const before = guidePixels(rotated, size);
  const resized = editGuide(rotated, size, 'vertex', before[0], [240,0], 0);
  const [a,b,c,d] = guidePixels(resized, size);
  checkPoints([c], [before[2]]);
  close((a[0]-b[0])*(c[0]-b[0])+(a[1]-b[1])*(c[1]-b[1]), 0);
  close(a[0]+c[0], b[0]+d[0]);
  close(a[1]+c[1], b[1]+d[1]);
  close(Math.min(a[1], b[1], d[1]), 0);
});

test('unreachable rotations, a missing vertex and zero-size images are ignored', () => {
  const line = guide('line', [[0,0.5],[1,0.5]]);
  assert.equal(editGuide(line,size,'rotate',[160,60],[120,100]), null);
  assert.equal(editGuide(line,size,'rotate',[120,60],[125,60]), null);
  assert.equal(editGuide(line,size,'vertex',[0,0],[100,25],9), null);
  assert.equal(editGuide(line,{w:0,h:0},'move',[0,0],[1,1]), null);
  assert.equal(editGuide(line,size,'move',[0,0],[0,0]), line);
});
