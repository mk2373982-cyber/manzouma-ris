// ESLint cannot discover inline script tags on its own. Parse HTML with source
// locations, then lint every non-external script using the browser configuration.
const fs = require('node:fs');
const path = require('node:path');
const parse5 = require('parse5');
const { ESLint } = require('eslint');

async function main() {
  const eslint = new ESLint();
  const modules = new ESLint({ overrideConfig: { languageOptions: { sourceType: 'module' } } });
  const dir = path.resolve(__dirname, '../public');
  function htmlFiles(folder, prefix = '') {
    return fs.readdirSync(folder, { withFileTypes: true }).flatMap(entry => {
      if (entry.isDirectory() && !['vendor', 'uploads'].includes(entry.name)) {
        return htmlFiles(path.join(folder, entry.name), path.join(prefix, entry.name));
      }
      return entry.isFile() && entry.name.endsWith('.html') ? [path.join(prefix, entry.name)] : [];
    }).sort();
  }
  const files = htmlFiles(dir);
  let errors = 0, warnings = 0, scripts = 0;
  for (const name of files) {
    const html = fs.readFileSync(path.join(dir, name), 'utf8');
    const document = parse5.parse(html, { sourceCodeLocationInfo: true });
    const visit = async node => {
      if (node.tagName === 'script' && !node.attrs.some(attr => attr.name === 'src')) {
        const type = node.attrs.find(attr => attr.name === 'type')?.value;
        if (!type || /^(?:text|application)\/(?:java|ecma)script$/i.test(type) || type === 'module') {
          const location = node.sourceCodeLocation;
          if (!location?.startTag || !location?.endTag) throw new Error(`Unclosed inline script in ${name}`);
          const source = html.slice(location.startTag.endOffset, location.endTag.startOffset);
          const results = await (type === 'module' ? modules : eslint).lintText(source, { filePath: path.join(dir, '__inline__', `${name}.${scripts++}.js`) });
          for (const result of results) for (const message of result.messages) {
            const line = location.startTag.endLine + (message.line || 1) - 1;
            const column = message.line === 1 ? location.startTag.endCol + (message.column || 1) - 1 : message.column;
            console.error(`${name}:${line}:${column} ${message.severity === 2 ? 'error' : 'warning'} ${message.message} (${message.ruleId || 'parse'})`);
            if (message.severity === 2) errors++; else warnings++;
          }
        }
      }
      for (const child of node.childNodes || []) await visit(child);
    };
    await visit(document);
  }
  if (errors || warnings) {
    console.error(`${errors} errors and ${warnings} warnings in inline scripts`);
    process.exitCode = 1;
  } else console.log(`Linted ${scripts} inline scripts in ${files.length} HTML files.`);
}
main().catch(err => { console.error(err); process.exitCode = 1; });
