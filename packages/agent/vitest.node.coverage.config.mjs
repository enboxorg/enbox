import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

const configDirectory = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      'bun:test': resolve(configDirectory, '../../testing/bun-test-shim.ts'),
    },
  },
  test: {
    include: [
      'tests/anonymous-dwn-api.spec.ts',
      'tests/hd-identity-vault.spec.ts',
      'tests/permissions-api.spec.ts',
      'tests/public-audience-reader.spec.ts',
      'tests/public-audience-writers.spec.ts',
      'tests/remote-dwn-response.spec.ts',
      'tests/sync-admit-closure.spec.ts',
      'tests/sync-durable-feed-reconciler.spec.ts',
      'tests/sync-followed-modules.spec.ts',
      'tests/sync-followed-source.spec.ts',
      'tests/sync-link-recovery-coordinator.spec.ts',
      'tests/sync-next-progress-store.spec.ts',
      'tests/sync-next-pull-page-integration.spec.ts',
      'tests/sync-next-pull-page.spec.ts',
      'tests/sync-next-push-page-integration.spec.ts',
      'tests/sync-next-quarantine-retry.spec.ts',
      'tests/sync-next-runner.spec.ts',
      'tests/sync-messages.spec.ts',
      'tests/sync-online-wake.spec.ts',
      'tests/sync-push-checkpoint-seam.spec.ts',
      'tests/sync-role-replication-support.spec.ts',
      'tests/sync-target-planner.spec.ts',
      'tests/sync-target-resolver.spec.ts',
    ],
    pool        : 'threads',
    testTimeout : 10_000,
    coverage: {
      include: [
        'src/anonymous-dwn-api.ts',
        'src/dwn-api.ts',
        'src/dwn-encryption.ts',
        'src/hd-identity-vault.ts',
        'src/permissions-api.ts',
        'src/remote-dwn-response.ts',
        'src/followed-sync-module.ts',
        'src/followed-sync-source.ts',
        'src/sync-admit-closure.ts',
        'src/sync-durable-feed-reconciler.ts',
        'src/sync-engine-level.ts',
        'src/sync-link-recovery-coordinator.ts',
        'src/sync-next/progress-key.ts',
        'src/sync-next/progress-store.ts',
        'src/sync-next/pull-page.ts',
        'src/sync-next/quarantine-retry.ts',
        'src/sync-next/runner.ts',
        'src/sync-request-runner.ts',
        'src/sync-role-replication-support.ts',
        'src/sync-messages.ts',
        'src/sync-target-planner.ts',
        'src/sync-target-resolver.ts',
      ],
      provider         : 'istanbul',
      reporter         : ['text', 'lcov'],
      reportsDirectory : 'coverage-branches',
    },
  },
});
