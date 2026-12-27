/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    './*.html',
    './*.js',
    './**/*.{html,js}',
    '!./tailwind.config.js',
    '!./sw.js',
    '!./vendor/**',
    '!./tests/**',
    '!./.git/**'
  ],
  theme: {
    extend: {}
  },
  plugins: []
};
