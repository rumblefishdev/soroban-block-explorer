/**
 * The paid routes under `/x402/v1/` (task 0682): a caller with no key and no
 * browser pays USDC for one request. Unset = no paid routes, in the Lambda or
 * on the gateway.
 *
 * Testnet only: testnet data for testnet USDC. Pubnet is stage 2 (0682's
 * Future Work); it needs one deadline for the whole paid request, which does
 * not exist yet.
 */
export interface X402Config {
  /** The Stellar account that is paid. The service holds no key for it. */
  readonly payTo: string;
  readonly network: 'stellar:testnet' | 'stellar:pubnet';
  /** USD for one request, as a decimal: `"0.001"`. */
  readonly priceUsd: string;
  /**
   * The name of the Secrets Manager secret that holds our API key for the
   * facilitator, as plain text, e.g. `soroban/testnet/x402/api-key`. Created by
   * hand and before this is set: a deploy that names a missing secret fails.
   * Unset = the Lambda sends no key. After the value changes, raise
   * `SECRETS_REVISION` in `compute-stack.ts`.
   */
  readonly apiKeySecretName?: string;
}

const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';

/**
 * What is wrong with `x402`, for `validateConfig`. The Lambda checks the same
 * (`crates/api/src/x402.rs`) and serves no paid route when one is wrong;
 * failing the synth says so before a deploy does.
 */
export function x402Errors(x402: unknown, passphrase: string): string[] {
  if (x402 === undefined) return [];
  if (x402 === null || typeof x402 !== 'object') {
    return [`x402 must be an object or absent, got: ${JSON.stringify(x402)}`];
  }
  const { payTo, network, priceUsd, apiKeySecretName } =
    x402 as Partial<X402Config>;
  const errors: string[] = [];
  if (!isAccountAddress(payTo)) {
    errors.push(
      `x402.payTo must be a Stellar account address (G… or M…, checksum ` +
        `included), got: "${payTo}"`
    );
  }
  if (network !== 'stellar:testnet') {
    errors.push(
      `x402.network must be "stellar:testnet" until stage 2 (0682's Future ` +
        `Work), got: "${network}"`
    );
  }
  // Data of one network is never sold for the other's USDC. Compared exactly,
  // as the Lambda does: futurenet's passphrase also starts with "Test SDF".
  if (passphrase !== TESTNET_PASSPHRASE) {
    errors.push(
      `x402 sells testnet data for testnet USDC only: stellarNetworkPassphrase ` +
        `must be "${TESTNET_PASSPHRASE}", got: "${passphrase}"`
    );
  }
  if (
    typeof priceUsd !== 'string' ||
    !/^\d+(\.\d{1,7})?$/.test(priceUsd) ||
    Number(priceUsd) <= 0
  ) {
    errors.push(
      `x402.priceUsd must be a positive decimal with at most 7 decimals, ` +
        `as a string, got: ${JSON.stringify(priceUsd)}`
    );
  }
  if (
    apiKeySecretName !== undefined &&
    (typeof apiKeySecretName !== 'string' || !apiKeySecretName.trim())
  ) {
    errors.push(`x402.apiKeySecretName must be a secret's name or absent.`);
  }
  return errors;
}

/**
 * Whether `value` is a Stellar account address: `G…` (56 characters) or a
 * muxed `M…` (69), with its version byte and CRC16 checksum right, as the
 * crate's `Strkey::from_string` checks it.
 */
export function isAccountAddress(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const kind = (
    {
      G: { length: 56, version: 6 << 3 },
      M: { length: 69, version: 12 << 3 },
    } as const
  )[value[0] as 'G' | 'M'];
  if (!kind || value.length !== kind.length || !/^[A-Z2-7]+$/.test(value)) {
    return false;
  }
  const bytes = base32(value);
  const crc = crc16xmodem(bytes.subarray(0, bytes.length - 2));
  return (
    bytes[0] === kind.version &&
    bytes[bytes.length - 2] === (crc & 0xff) &&
    bytes[bytes.length - 1] === crc >> 8
  );
}

function base32(text: string): Uint8Array {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const c of text) {
    value = (value << 5) | alphabet.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
      value &= (1 << bits) - 1;
    }
  }
  return Uint8Array.from(out);
}

function crc16xmodem(bytes: Uint8Array): number {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}
