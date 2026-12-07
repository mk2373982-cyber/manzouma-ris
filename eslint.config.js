const globals = require('globals');

module.exports = [
  { ignores: ['**/node_modules/**', 'dist/**', 'desktop-listener/dist/**', 'public/vendor/**', 'public/uploads/**'] },
  {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 'latest' },
    rules: {
      'no-undef': 'error',
      'no-unreachable': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'no-unsafe-finally': 'error',
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', varsIgnorePattern: '^_', ignoreRestSiblings: true }]
    }
  },
  {
    files: ['**/*.js'],
    ignores: ['public/**', 'vendor-portal/public/**'],
    languageOptions: { sourceType: 'commonjs', globals: globals.node }
  },
  {
    files: ['public/**/*.js', 'vendor-portal/public/**/*.js'],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser } }
  },
  {
    // common.js installs this public API before the inline page scripts run.
    files: ['public/__inline__/**/*.js'],
    languageOptions: { globals: { RIS: 'readonly' } }
  }
];
