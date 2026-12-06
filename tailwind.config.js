/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    './*.html',
    './*.js',
    './**/*.{html,js}',
    '!./tailwind.config.js',
    '!./sw.js',
    '!./vendor/**',
    '!./.git/**'
  ],
  theme: {
    extend: {}
  },
  plugins: []
};
