import { mkdtempSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

import { createApp } from '../lib/app.js';
import { validateConfig, type EnvironmentConfig } from '../lib/types.js';
import { isAccountAddress, x402Errors } from '../lib/x402.js';

// The paid routes under /x402/ (tasks 0682 and 0701): testnet sells for testnet
// USDC and production for mainnet USDC, behind a request limit of their own.
const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const production = require('../../envs/production.json') as EnvironmentConfig;
const testnet = require('../../envs/testnet.json') as EnvironmentConfig;

type Resource = { Type: string; Properties: Record<string, unknown> };

function stack(config: EnvironmentConfig, name: string): Resource[] {
  return Object.values(template(config, name));
}

function template(
  config: EnvironmentConfig,
  name: string
): Record<string, Resource> {
  const out = mkdtempSync(join(tmpdir(), 'x402-'));
  process.env['CDK_OUTDIR'] = out;
  process.env['CDK_CONTEXT_JSON'] = JSON.stringify({
    'aws:cdk:bundling-stacks': [],
  });
  createApp({ config, cargoWorkspacePath: resolve(here, '../../..') });
  const template = readFileSync(
    join(out, `Explorer-${config.envName}-${name}.template.json`),
    'utf8'
  );
  return JSON.parse(template).Resources as Record<string, Resource>;
}

const pathParts = (resources: Resource[]) =>
  resources
    .filter((r) => r.Type === 'AWS::ApiGateway::Resource')
    .map((r) => r.Properties['PathPart']);

const methodSettings = (resources: Resource[]) =>
  resources
    .filter((r) => r.Type === 'AWS::ApiGateway::Stage')
    .flatMap(
      (r) => r.Properties['MethodSettings'] as Record<string, unknown>[]
    );

const apiLambdaEnv = (resources: Resource[]) =>
  resources
    .filter((r) => r.Type === 'AWS::Lambda::Function')
    .map(
      (r) =>
        (r.Properties['Environment'] as { Variables?: Record<string, unknown> })
          ?.Variables ?? {}
    )
    .find((variables) => 'API_BASE_URL' in variables);

describe('paid routes under /x402/', () => {
  it('testnet maps them with their own request limit and tells the Lambda who is paid', () => {
    const gateway = stack(testnet, 'ApiGateway');
    expect(pathParts(gateway)).toContain('x402');
    expect(methodSettings(gateway)).toContainEqual(
      expect.objectContaining({
        // CloudFormation's spelling of `/x402/{proxy+}`.
        ResourcePath: '/~1x402~1{proxy+}',
        HttpMethod: 'GET',
        ThrottlingRateLimit: 10,
        ThrottlingBurstLimit: 20,
      })
    );
    // The rest of the API keeps its own limit.
    expect(methodSettings(gateway)).toContainEqual(
      expect.objectContaining({
        ResourcePath: '/*',
        HttpMethod: '*',
        ThrottlingRateLimit: testnet.apiGatewayThrottleRate,
      })
    );
    // `GET` on `/x402/{proxy+}` goes to the same Lambda as `ANY /{proxy+}`,
    // and the Lambda lets the gateway call it for that path.
    const resources = template(testnet, 'ApiGateway');
    const ref = (match: (r: Resource) => boolean) => ({
      Ref: Object.keys(resources).find((id) => match(resources[id])),
    });
    const isResource = (part: string) => (r: Resource) =>
      r.Type === 'AWS::ApiGateway::Resource' &&
      r.Properties['PathPart'] === part;
    const x402 = ref(isResource('x402'));
    const paidProxy = ref(
      (r) =>
        isResource('{proxy+}')(r) &&
        JSON.stringify(r.Properties['ParentId']) === JSON.stringify(x402)
    );
    const methodsOn = (resource: unknown) =>
      Object.values(resources).filter(
        (r) =>
          r.Type === 'AWS::ApiGateway::Method' &&
          JSON.stringify(r.Properties['ResourceId']) ===
            JSON.stringify(resource)
      );
    const paid = methodsOn(paidProxy);
    expect(paid.map((m) => m.Properties['HttpMethod']).sort()).toEqual([
      'GET',
      'OPTIONS',
    ]);
    const integration = (m: Resource | undefined) =>
      m?.Properties['Integration'] as Record<string, unknown> | undefined;
    const get = paid.find((m) => m.Properties['HttpMethod'] === 'GET');
    const any = Object.values(resources).find(
      (r) =>
        r.Type === 'AWS::ApiGateway::Method' &&
        r.Properties['HttpMethod'] === 'ANY' &&
        JSON.stringify(r.Properties['ResourceId']) !==
          JSON.stringify(paidProxy) &&
        'Ref' in (r.Properties['ResourceId'] as object)
    );
    expect(integration(get)).toMatchObject({ Type: 'AWS_PROXY' });
    expect(integration(get)?.['Uri']).toEqual(integration(any)?.['Uri']);
    expect(
      Object.values(resources).some(
        (r) =>
          r.Type === 'AWS::Lambda::Permission' &&
          JSON.stringify(r.Properties['SourceArn']).includes('"/GET/x402/*"')
      )
    ).toBe(true);
    expect(apiLambdaEnv(stack(testnet, 'Compute'))).toMatchObject({
      X402_PAY_TO: testnet.x402?.payTo,
      X402_NETWORK: 'stellar:testnet',
      X402_PRICE_USD: '0.001',
    });
  });

  it('gives the Lambda the name of the facilitator key, and read access to it, never the key', () => {
    const resources = stack(testnet, 'Compute');
    const env = apiLambdaEnv(resources);
    expect(env).toHaveProperty(
      'X402_API_KEY_SECRET_NAME',
      'soroban/testnet/x402/api-key'
    );
    expect(env).not.toHaveProperty('X402_API_KEY');
    const policies = JSON.stringify(
      resources.filter((r) => r.Type === 'AWS::IAM::Policy')
    );
    expect(policies).toContain(':secret:soroban/testnet/x402/api-key-*');
  });

  it('production sells on mainnet, with a request limit and a key of its own', () => {
    const gateway = stack(production, 'ApiGateway');
    expect(pathParts(gateway)).toContain('x402');
    expect(methodSettings(gateway)).toContainEqual(
      expect.objectContaining({
        ResourcePath: '/~1x402~1{proxy+}',
        HttpMethod: 'GET',
        ThrottlingRateLimit: 10,
        ThrottlingBurstLimit: 20,
      })
    );
    expect(apiLambdaEnv(stack(production, 'Compute'))).toMatchObject({
      X402_PAY_TO: production.x402?.payTo,
      X402_NETWORK: 'stellar:pubnet',
      X402_PRICE_USD: '0.001',
      X402_API_KEY_SECRET_NAME: 'soroban/production/x402/api-key',
    });
  });

  it('an environment without x402 sells nothing', () => {
    const unset = { ...production, x402: undefined };
    expect(pathParts(stack(unset, 'ApiGateway'))).not.toContain('x402');
    expect(apiLambdaEnv(stack(unset, 'Compute'))).not.toHaveProperty(
      'X402_PAY_TO'
    );
  });

  it('refuses to sell one network’s data for the other’s USDC', () => {
    const x402 = testnet.x402;
    if (!x402) throw new Error('testnet.json sells nothing');
    const forPubnetUsdc = { ...x402, network: 'stellar:pubnet' } as const;
    expect(() => validateConfig({ ...production, x402 })).toThrow(
      /x402\.network must be "stellar:pubnet"/
    );
    expect(() => validateConfig({ ...testnet, x402: forPubnetUsdc })).toThrow(
      /x402\.network must be "stellar:testnet"/
    );
    expect(() =>
      validateConfig({ ...production, x402: forPubnetUsdc })
    ).not.toThrow();
    // A network x402 has no name for sells nothing.
    expect(x402Errors(x402, 'Test SDF Future Network ; October 2022')).toEqual([
      expect.stringMatching(/no x402 network for the passphrase/),
    ]);
  });

  it('refuses an address with a typo', () => {
    const x402 = testnet.x402;
    if (!x402) throw new Error('testnet.json sells nothing');
    const typo =
      x402.payTo.slice(0, -1) + (x402.payTo.endsWith('A') ? 'B' : 'A');
    expect(() =>
      validateConfig({ ...testnet, x402: { ...x402, payTo: typo } })
    ).toThrow(/x402\.payTo must be a Stellar account address/);
  });

  it('checks an address as the Lambda does: length, version byte, checksum', () => {
    expect(isAccountAddress(testnet.x402?.payTo)).toBe(true);
    // SEP-23's muxed example.
    expect(
      isAccountAddress(
        'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAAAJLK'
      )
    ).toBe(true);
    for (const bad of [
      'GAE63ENKLHRYHJP4V3PYYSPIAKW7DLZ3JOYGS6TQSSJGDH5MGQFVZFVD',
      'GAE63ENKLHRYHJP4V3PYYSPIAKW7DLZ3JOYGS6TQSSJGDH5MGQFVZFV',
      'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA',
      '',
      null,
    ]) {
      expect(isAccountAddress(bad), String(bad)).toBe(false);
    }
  });
});
