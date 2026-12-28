import { defineConfig } from 'vitest/config';

// Suíte de testes do RiDisc. Executa em Node 20+ (Web Crypto Ed25519 nativo).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
    reporters: ['default'],
  },
});
