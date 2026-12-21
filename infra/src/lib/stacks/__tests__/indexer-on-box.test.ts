import { mkdtempSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { beforeAll, expect, it } from 'vitest';

import type { BoxRoleConfig } from '../../box-roles.js';
import { createApp } from '../../app.js';
import type { EnvironmentConfig } from '../../types.js';

// One indexer at a time (task 0694): with the box's `serve` live, the Lambda's
// queue mapping is deployed disabled; before that the template says nothing
// about it, so a deploy leaves a mapping paused by hand alone.
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../../../..');
const require = createRequire(import.meta.url);
const production =
  require('../../../../envs/production.json') as EnvironmentConfig;

type Resource = { Type: string; Properties: Record<string, unknown> };

function compute(live: boolean): Resource[] {
  const out = mkdtempSync(join(tmpdir(), 'indexer-on-box-synth-'));
  process.env['CDK_OUTDIR'] = out;
  process.env['CDK_CONTEXT_JSON'] = JSON.stringify({
    'aws:cdk:bundling-stacks': [],
  });
  const indexerBox = { ...(production.indexerBox as BoxRoleConfig), live };
  createApp({
    // The worker's mapping is the control below. Production's number goes to 0,
    // which removes the mapping, when the worker moves to the box (task 0695).
    config: { ...production, enrichmentWorkerLambdaConcurrency: 1, indexerBox },
    cargoWorkspacePath: repo,
  });
  const file = join(out, 'Explorer-production-Compute.template.json');
  return Object.values(JSON.parse(readFileSync(file, 'utf8')).Resources);
}

/** `Enabled` of the mapping on the queue whose construct id contains `queue`. */
function enabled(resources: Resource[], queue: string): unknown {
  const [mapping, ...rest] = resources.filter(
    (r) =>
      r.Type === 'AWS::Lambda::EventSourceMapping' &&
      JSON.stringify(r.Properties['EventSourceArn']).includes(queue)
  );
  expect(mapping).toBeDefined();
  expect(rest).toEqual([]);
  return mapping?.Properties['Enabled'];
}

let onLambda: Resource[] = [];
let onBox: Resource[] = [];

beforeAll(() => {
  onLambda = compute(false);
  onBox = compute(true);
});

it("disables only the indexer's mapping, and only while the box is live", () => {
  expect(enabled(onLambda, 'LedgerIngestQueue')).toBeUndefined();
  expect(enabled(onBox, 'LedgerIngestQueue')).toBe(false);
  expect(enabled(onBox, 'EnrichmentQueue')).toBeUndefined();
});

// The passphrase goes into every contract id the indexer derives.
it('gives the container the network and environment the Lambda has', () => {
  const lambda = onLambda.find(
    (r) =>
      r.Properties['FunctionName'] === 'production-soroban-explorer-indexer'
  );
  const { Variables } = lambda?.Properties['Environment'] as {
    Variables: Record<string, string>;
  };
  const compose = readFileSync(
    join(repo, 'docker-compose.ingestion.yml'),
    'utf8'
  );
  expect(compose).toContain(`ENV_NAME: ${Variables['ENV_NAME']}\n`);
  expect(compose).toContain(
    `STELLAR_NETWORK_PASSPHRASE: '${Variables['STELLAR_NETWORK_PASSPHRASE']}'\n`
  );
});
