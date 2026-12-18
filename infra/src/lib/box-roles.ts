/**
 * An IAM Roles Anywhere role for one service on ch-prod-01: Galexie's (task
 * 0687) or the indexer's (task 0692). Each trusts one client certificate CN
 * signed by `infra-hetzner/ca`, and only calls from the box's IP.
 */
export interface BoxRoleConfig {
  /** CN of the service's client certificate, signed by `infra-hetzner/ca`. */
  readonly certificateCn: string;
  /** SSM parameter holding the box's IP; every allowed call must come from it. */
  readonly boxIpParameter: string;
  /**
   * The container on the box does this service's work, not its Lambda (task
   * 0694). Read for the indexer: the Compute stack then keeps the Lambda's
   * queue mapping disabled. It starts nothing on the box.
   */
  readonly live?: boolean;
}

/** What is wrong with the box roles, for `validateConfig`. */
export function boxRoleErrors(roles: {
  readonly galexieBox?: BoxRoleConfig;
  readonly indexerBox?: BoxRoleConfig;
}): string[] {
  const { galexieBox, indexerBox } = roles;
  const errors: string[] = [];
  for (const [key, box] of [
    ['galexieBox', galexieBox],
    ['indexerBox', indexerBox],
  ] as const) {
    if (!box) continue;
    if (!/^\/[A-Za-z0-9_.\-/]+$/.test(box.boxIpParameter)) {
      errors.push(
        `${key}.boxIpParameter must be an SSM parameter name starting with "/", not the IP.`
      );
    }
    if (!box.certificateCn.trim()) {
      errors.push(`${key}.certificateCn is empty.`);
    }
  }
  if (
    galexieBox &&
    indexerBox &&
    galexieBox.certificateCn === indexerBox.certificateCn
  ) {
    errors.push(
      `indexerBox.certificateCn must differ from galexieBox's: the CN is what keeps each from taking the other's role.`
    );
  }
  return errors;
}
