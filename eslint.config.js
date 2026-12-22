import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import tseslint from 'typescript-eslint';

// A child process is only ever started with an argument array. Building a command
// string, or calling exec/execSync, is a shell-injection bug.
const forbiddenExec = [
  {
    selector: "CallExpression[callee.name='exec'], CallExpression[callee.name='execSync']",
    message:
      'Run a child process with an argument array (spawnSync/spawn), never exec/execSync or a shell string.',
  },
  {
    selector: "MemberExpression[object.name='child_process'][property.name=/^(exec|execSync)$/]",
    message: 'child_process.exec/execSync build a shell string. Use an argument array instead.',
  },
  {
    selector: 'ImportSpecifier[imported.name=/^(exec|execSync)$/]',
    message: 'Do not import exec/execSync. Use spawnSync/spawn with an argument array.',
  },
  {
    selector: "Property[key.name='shell'] > Literal[value=true]",
    message: 'Do not pass shell: true; it turns the argument array back into a shell string.',
  },
];

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      '**/test/fixtures/**',
      'THIRD_PARTY_LICENSES.md',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    files: ['**/*.ts'],
    rules: {
      // TypeScript already reports undefined identifiers, and it knows about
      // node's globals without a runtime globals list.
      'no-undef': 'off',
      'no-restricted-syntax': ['error', ...forbiddenExec],
    },
  },
  {
    // CommonJS config files (PostCSS, tooling) use the module scope.
    files: ['**/*.cjs'],
    languageOptions: {
      globals: {
        module: 'writable',
        require: 'readonly',
        __dirname: 'readonly',
        process: 'readonly',
      },
    },
  },
  {
    // The one file allowed to run the docker CLI, and it still uses argument arrays.
    files: ['apps/agent/src/docker/compose.ts'],
    rules: {
      'no-restricted-syntax': 'off',
    },
  },
);
