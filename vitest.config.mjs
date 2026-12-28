import { defineConfig } from 'vitest/config';

// Next.js needs `jsx: preserve` in tsconfig.json, so tests that render a
// component have to compile JSX here.
export default defineConfig({
  oxc: { jsx: { runtime: 'automatic' } },
});
