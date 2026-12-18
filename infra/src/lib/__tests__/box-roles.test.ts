import { expect, it } from 'vitest';

import { boxRoleErrors } from '../box-roles.js';

const galexieBox = {
  certificateCn: 'galexie-box-production',
  boxIpParameter: '/soroban/production/ch-ip',
};

it('box roles with their own CNs pass', () => {
  expect(
    boxRoleErrors({
      galexieBox,
      indexerBox: { ...galexieBox, certificateCn: 'indexer-box-production' },
      enrichmentBox: {
        ...galexieBox,
        certificateCn: 'enrichment-box-production',
      },
    })
  ).toEqual([]);
});

// The CN is what keeps each service from taking the other's role.
it("a CN shared with Galexie's role is an error", () => {
  expect(boxRoleErrors({ galexieBox, indexerBox: galexieBox })).toEqual([
    expect.stringContaining('indexerBox.certificateCn'),
  ]);
});

it("a CN shared with the indexer's role is an error", () => {
  const indexerBox = { ...galexieBox, certificateCn: 'indexer-box-production' };
  expect(boxRoleErrors({ indexerBox, enrichmentBox: indexerBox })).toEqual([
    expect.stringContaining(
      "enrichmentBox.certificateCn must differ from indexerBox's"
    ),
  ]);
});

it('an IP in place of the SSM parameter name is an error', () => {
  expect(
    boxRoleErrors({ indexerBox: { ...galexieBox, boxIpParameter: '10.0.0.1' } })
  ).toEqual([expect.stringContaining('indexerBox.boxIpParameter')]);
});
