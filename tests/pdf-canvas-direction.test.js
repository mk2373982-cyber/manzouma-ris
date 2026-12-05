const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const code = fs.readFileSync(path.join(__dirname, '../public/common.js'), 'utf8')
  .replace("import('/vendor/pdfjs/pdf.min.mjs')", 'Promise.resolve(window.testPdfjs)');

test('attachment PDF canvases and drawing contexts stay LTR inside an Arabic RTL interface', async t => {
  const dom = new JSDOM('<!doctype html><html dir="rtl"><body></body></html>', { url: 'http://example.test/', runScripts: 'outside-only' });
  t.after(() => dom.window.close());
  const w = dom.window, contexts = [], rendered = [];
  let destroyed = false;
  w.HTMLCanvasElement.prototype.getContext = function () {
    const context = { direction: 'inherit', canvas: this };
    contexts.push(context);
    return context;
  };
  w.fetch = async () => ({ status: 200, arrayBuffer: async () => new ArrayBuffer(0) });
  w.testPdfjs = { GlobalWorkerOptions: {}, getDocument: () => ({
    promise: Promise.resolve({ numPages: 2, getPage: async number => ({
      getViewport: () => ({ width: 595, height: 842 }),
      cleanup() {},
      render: ({ canvasContext }) => {
        assert.equal(canvasContext.direction, 'ltr');
        assert.equal(canvasContext.canvas.dir, 'ltr');
        rendered.push(number);
        return { promise: Promise.resolve() };
      }
    }) }), destroy: async () => { destroyed = true; }
  }) };
  w.eval(code);
  const canvases = await w.RIS.renderPdfPages('/api/studies/7/images/report.pdf');
  assert.equal(w.document.documentElement.dir, 'rtl'); // The interface was not flipped.
  assert.equal(canvases.length, 2);
  assert.equal(contexts.length, 2);
  assert.deepEqual(rendered, [1, 2]);
  assert.ok([...canvases].every(canvas => canvas.dir === 'ltr'));
  assert.equal(destroyed, true);
});
