/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: ['class'],
  // The light screens are built on their own, with tailwind.screens.config.mjs
  content: ['./src/**/*.{js,jsx,ts,tsx}', '!./src/webview/screens/**'],
  prefix: '',
  theme: {
    extend: {}
  },
  plugins: []
};
