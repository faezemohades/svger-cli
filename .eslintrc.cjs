module.exports = {
  parser: '@typescript-eslint/parser',
  parserOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
  },
  plugins: ['@typescript-eslint', 'prettier'],
  extends: ['eslint:recommended', 'prettier'],
  rules: {
    // Disable base rule as it can report incorrect errors
    'no-unused-vars': 'off',

    // TypeScript specific rules
    '@typescript-eslint/no-unused-vars': [
      'error',
      { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
    ],
    '@typescript-eslint/no-explicit-any': 'warn',

    // General JavaScript rules
    'no-console': 'warn',
    'no-debugger': 'error',
    'prefer-const': 'error',
    'no-var': 'error',

    // Code style
    'prettier/prettier': 'error',
  },
  env: {
    node: true,
    es2022: true,
    jest: true,
  },
  ignorePatterns: [
    'dist/',
    'dist-tests/',
    'node_modules/',
    '*.js',
    'coverage/',
    'docs/',
    // Generated test/e2e/config artifacts (products of `npm run build`/test,
    // never authored source). Mirror the repo's testPathIgnorePatterns so a
    // repo-wide `eslint .` sees the same scope CI's `lint:budget`/`lint` gate
    // uses (src only) instead of flagging build outputs.
    'test-output/',
    'test-config-output/',
    'test-e2e-complete/',
    '**/test-output/',
    '**/test-config-output/',
    '**/test-e2e-complete/',
    // Sealed Phase-0 baselines and experimental scaffolds are frozen evidence,
    // not maintained TypeScript.
    'baselines/',
    'experiments/',
    // Golden framework-generation fixtures: regression *data* captured from an
    // accepted revision and compared byte-for-byte (see
    // src/__tests__/g1-generation-compatibility.test.ts). Must not be reformatted.
    'tests/__fixtures__/',
  ],
  overrides: [
    {
      files: ['**/*.test.ts', '**/*.test.tsx'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'off',
        'no-console': 'off',
      },
    },
    {
      files: [
        'src/builder.ts',
        'src/clean.ts',
        'src/lock.ts',
        'src/watch.ts',
        'src/optimizers/**/*.ts',
        'src/utils/visual-diff.ts',
        'src/services/config.ts',
      ],
      rules: {
        'no-console': 'off',
      },
    },
    {
      files: ['src/types/**/*.ts', 'src/integrations/**/*.ts'],
      rules: {
        '@typescript-eslint/no-explicit-any': 'off',
      },
    },
  ],
};
