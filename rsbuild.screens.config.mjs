// Builds the light webview screens in src/webview/screens, apart from the full webview app: each
// entry becomes exactly dist/screens/<screen>.js and <screen>.css, which is what
// WebviewHelper.getHtmlForScreen loads. None of the full app's plugins, aliases or shims apply.
import { defineConfig } from '@rsbuild/core';
import { pluginReact } from '@rsbuild/plugin-react';

export default defineConfig({
  plugins: [pluginReact()],
  source: {
    entry: {
      'global-environments': './src/webview/screens/global-environments/index.tsx'
    }
  },
  output: {
    distPath: {
      root: 'dist/screens',
      js: '',
      css: ''
    },
    filename: {
      js: '[name].js',
      css: '[name].css'
    },
    cleanDistPath: true,
    legalComments: 'none'
  },
  // The host writes a screen's HTML itself, under its content security policy
  tools: {
    htmlPlugin: false
  },
  performance: {
    chunkSplit: {
      strategy: 'all-in-one'
    }
  }
});
