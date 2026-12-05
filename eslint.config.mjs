import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts', 'webview-ui/src/**/*.{ts,tsx}'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            { from: 'package', name: ['test', 'it', 'describe', 'before', 'after', 'beforeEach', 'afterEach'], package: 'node:test' },
          ],
        },
      ],
      '@typescript-eslint/no-misused-promises': [
        'error',
        {
          checksVoidReturn: {
            attributes: false,
            arguments: false,
          },
        },
      ],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // Code the CI runner shares with the extension must run without VS Code (docs/design/ci-precompute.md).
    files: ['src/core/**/*.ts', 'src/logic/**/*.ts', 'src/metrics/**/*.ts', 'src/shared/**/*.ts', 'src/cli/**/*.ts', 'src/ci/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { paths: [{ name: 'vscode', message: 'Shared with the CI runner, which runs without VS Code.' }] }],
    },
  },
  {
    ignores: ['dist/**', 'dist-test/**', 'node_modules/**', 'esbuild.mjs', 'eslint.config.mjs', 'webview-ui/vite.config.mts'],
  },
);
