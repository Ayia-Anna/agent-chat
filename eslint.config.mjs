import parser from '@typescript-eslint/parser';

export default [
  { ignores: ['**/dist/**', '**/vendor/**', '**/node_modules/**', '**/build/**'] },
  {
    files: ['**/*.{ts,tsx,js,mjs}'],
    languageOptions: { parser, ecmaVersion: 'latest', sourceType: 'module' },
    rules: {
      'no-async-promise-executor': 'error',
      'no-cond-assign': ['error', 'except-parens'],
      'no-constant-binary-expression': 'error',
      'no-dupe-else-if': 'error',
      'no-dupe-keys': 'error',
      'no-duplicate-case': 'error',
      'no-fallthrough': 'error',
      'no-unreachable': 'error',
      'no-unsafe-finally': 'error',
      'no-unsafe-optional-chaining': 'error',
      'use-isnan': 'error',
      'valid-typeof': 'error',
    },
  },
];
