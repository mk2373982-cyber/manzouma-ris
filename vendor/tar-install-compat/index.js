'use strict';

// Only the extraction API used by sqlite3/deps/extract.js and node-gyp is
// supported. Parsing, decompression and path/link safety belong entirely to
// tar 8; never reimplement them here or fall back to the vulnerable tar 7.
const { PassThrough, Writable } = require('node:stream');
const engine = require('tar-engine');

function extract(options = {}) {
  const { sync, ...opts } = options;
  if (sync) {
    if (!opts.file) throw new TypeError('Synchronous extraction requires a file');
    return engine.extractSync(opts);
  }
  if (opts.file) return engine.extract(opts);

  // tar 8 takes an AsyncIterable instead of returning a Node writable. Keep
  // node-gyp's pipeline/checksum path intact, including bounded backpressure.
  const input = new PassThrough();
  const extraction = engine.extract({ ...opts, input });
  const sink = new Writable({
    write(chunk, encoding, callback) {
      input.write(chunk, encoding, callback);
    },
    final(callback) {
      input.end();
      // pipeline must not resolve before extraction has actually completed.
      extraction.then(() => callback(), callback);
    },
    destroy(error, callback) {
      input.destroy();
      extraction.then(() => callback(error), failure => callback(error || failure));
    }
  });
  // Surface early parse/filesystem failures even while the source is writing.
  extraction.catch(error => sink.destroy(error));
  return sink;
}

module.exports = { extract, x: extract };
