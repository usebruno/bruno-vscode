import { defineConfig } from '@rsbuild/core';
import { pluginReact } from '@rsbuild/plugin-react';
import { pluginBabel } from '@rsbuild/plugin-babel';
import { pluginStyledComponents } from '@rsbuild/plugin-styled-components';
import { pluginSass } from '@rsbuild/plugin-sass';
import { pluginNodePolyfill } from '@rsbuild/plugin-node-polyfill';

export default defineConfig({
  plugins: [
    pluginNodePolyfill(),
    pluginReact(),
    pluginStyledComponents(),
    pluginSass(),
    pluginBabel({
      include: /\.(?:jsx?|tsx?)$/
    })
  ],
  source: {
    entry: {
      index: './src/webview/index.tsx'
    }
  },
  resolve: {
    alias: {
      // Code shared with the extension host
      '@bruno-utils': './src/utils',
      // Webview path aliases
      '@bruno-types': './src/bruno-types',
      components: './src/webview/components',
      providers: './src/webview/providers',
      hooks: './src/webview/hooks',
      utils: './src/webview/utils',
      themes: './src/webview/themes',
      assets: './src/webview/assets',
      selectors: './src/webview/selectors',
      ui: './src/webview/ui',
      views: './src/webview/views',
      // @usebruno package shims for browser compatibility
      '@usebruno/common/utils': './src/webview/shims/bruno-common-utils.ts',
      '@usebruno/converters': './src/webview/shims/bruno-converters.ts',
      '@usebruno/graphql-docs': './src/webview/shims/bruno-graphql-docs.tsx'
    }
  },
  output: {
    distPath: {
      root: 'dist/webview'
    },
    assetPrefix: 'auto',
    cleanDistPath: true,
    filename: {
      js: '[name].js',
      css: '[name].css'
    },
    cssModules: {
      localIdentName: '[local]'
    }
  },
  html: {
    template: './src/webview/index.html'
  },
  dev: {
    port: 3000
  },
  performance: {
    chunkSplit: {
      strategy: 'split-by-experience'
    }
  },
  tools: {
    rspack: (_config, { addRules }) => {
      // The webview CSP has no `blob:`/`data:` in connect-src, so a wasm module cannot be fetched at
      // runtime — inline it as a data URI and instantiate from bytes instead.
      addRules([{ test: /\.wasm$/, type: 'asset/inline' }]);
    }
  }
});
