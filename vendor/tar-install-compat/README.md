# Install-time tar adapter

`sqlite3@6.0.1` and its optional `node-gyp@12` request vulnerable tar 7.
Simply overriding to tar 8 breaks both consumers: tar 8 splits out
`extractSync`, and its asynchronous `extract` returns a promise rather than a
Node writable stream.

The root `tar` dependency and `$tar` override route **both** consumers through
this small local package. `tar-engine` is an npm alias for the real, pinned
`tar@8.1.0`; npm audit still audits that engine. There is no tar 7 implementation
or advisory exception. Keep the alias in this package (not named `tar`) to avoid
an override cycle. npm installs this package before dependency install scripts;
no postinstall patch or manual edit to node_modules is needed.

Only these consumer APIs are supported:

- `extract({file, sync: true, ...options})` → `tar-engine.extractSync` (SQLite).
- `extract({file, ...options})` → `tar-engine.extract` (node-gyp local tarballs).
- `extract({...options})` → Node writable feeding an async iterable to the
  engine (node-gyp network headers). Backpressure is maintained, errors destroy
  the pipeline, and completion waits for extraction. No full-archive buffering
  or private parser/path-handling logic is added.

All parsing/decompression/path/link safety is provided by the patched engine.
Node-gyp's download SHA-256 verification remains untouched. This is not a
complete replacement for the public tar 7 API. New tar consumers require review
and tests; do not add them assuming full compatibility.

`tests/tar-install-compat.test.js` invokes SQLite's real extractor and node-gyp's
real header installer against a local HTTP archive/checksum fixture. CI also
checks native SQLite installation on Windows/Linux/macOS and source builds on
Node 24. A source build still requires Python and the platform C++ toolchain;
this adapter does not remove those existing requirements. The minimum Node
version remains 22.12.0.

Remove this adapter, its root dependency/override, and adapt the tests when
sqlite3 and node-gyp ship compatible patched tar dependencies upstream.
