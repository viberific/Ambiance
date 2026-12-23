// BUILD-07: the repo had no linting at all.
import js from '@eslint/js';
import tseslint from '@typescript-eslint/eslint-plugin';
import tsparser from '@typescript-eslint/parser';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';

/*
 * BUILD-09: `globals` was a hand-maintained list of about twenty browser names.
 * Every DOM type the code actually uses — File, KeyboardEvent, HTMLElement,
 * AbortSignal, URLSearchParams, React — was missing from it, so `npm run lint`
 * failed with 33 no-undef errors and `npm run verify` could never pass.
 *
 * The list is not the fix. `no-undef` is the wrong rule for TypeScript: tsc
 * already rejects undefined identifiers, with the real lib.dom.d.ts to check
 * against, and typescript-eslint's own docs say to switch it off. Keeping both
 * means maintaining a shadow copy of the DOM by hand forever.
 */
export default [
  {
    ignores: ['dist/**', 'android/**', 'node_modules/**', 'firmware/**', 'coverage/**'],
  },
  js.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        ecmaFeatures: { jsx: true },
      },
    },
    plugins: {
      '@typescript-eslint': tseslint,
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...tseslint.configs.recommended.rules,
      ...reactHooks.configs.recommended.rules,

      // See BUILD-09 above. tsc owns undefined-identifier checking.
      'no-undef': 'off',

      // L71: the base rule does not understand types, enums or overloads, and
      // running it beside the TypeScript version reports the same variable
      // twice. Off here, explicitly, so a future preset cannot turn it back on.
      'no-unused-vars': 'off',

      // L71: the plugin was loaded but no rule was on. A file that exports a
      // component AND something else (a hook, a helper) silently loses Fast
      // Refresh, so every edit to it reloads the page and drops state. Constant
      // exports are harmless, hence allowConstantExport.
      'react-refresh/only-export-components': ['error', { allowConstantExport: true }],

      // WEB-04/WEB-06/WEB-12: every one of those bugs was a stale-closure or
      // missing-cleanup problem in a useEffect. This rule is the single highest
      // value lint rule for this codebase, so it is an error, not a warning.
      'react-hooks/exhaustive-deps': 'error',

      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'error',
      'no-console': ['warn', { allow: ['warn', 'error'] }],
      eqeqeq: ['error', 'always'],
      'no-alert': 'error', // WEB-17
    },
  },
  {
    /*
     * L71: type-aware rules. A promise nobody awaits or catches fails silently,
     * and an async function handed to something that expects a plain callback
     * (onClick, setInterval, addEventListener) has its rejection swallowed.
     * On a TV that runs unattended for weeks, a swallowed rejection is a
     * feature that just stops working with nothing in any log. These rules
     * need type information, so they run on src/ only, through the project
     * service (it reads tsconfig.json, which already includes src/).
     */
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
    },
  },
  {
    // Developer tooling that runs in Node and is expected to talk to a terminal.
    files: ['mock/**/*.ts', 'server.ts', 'vite.config.ts', 'capacitor.config.ts'],
    rules: {
      'no-console': 'off',
    },
  },
];
