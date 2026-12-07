// The same sources are used for both CSS generation and the drift check.
module.exports = {
  content: [
    './public/**/*.{html,js}',
    './vendor-portal/public/**/*.{html,js}',
    '!./public/uploads/**',
    '!./public/vendor/**'
  ],
  theme: { extend: {} },
  plugins: []
};
