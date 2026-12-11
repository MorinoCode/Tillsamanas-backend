const tsParser = require('@typescript-eslint/parser');

module.exports = [
  {
    ignores: ['dist/**', 'node_modules/**', 'backups/**']
  },
  {
    files: ['src/**/*.ts', 'scripts/**/*.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module'
      }
    },
    rules: {
      // These catch accidental dynamic execution and unreachable/duplicate
      // code without turning a mature codebase into a style-only rewrite.
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-debugger': 'error',
      'no-dupe-keys': 'error',
      'no-unreachable': 'error',
      'valid-typeof': 'error',
      'no-unsafe-finally': 'error'
    }
  },
  {
    // The E2E suite deliberately parses the console bundle in-process to prove
    // it is syntactically valid; that is not production dynamic execution.
    files: ['scripts/e2e/**/*.ts'],
    rules: {
      'no-new-func': 'off',
      'no-eval': 'off',
      'no-implied-eval': 'off'
    }
  }
];
