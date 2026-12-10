import { defineConfig } from 'vitest/config';

// unit tests are *.spec.ts; *.test.tsx are the engine's own, run by claude plugin test
export default defineConfig({ test: { include: ['tests/**/*.spec.ts'] } });
