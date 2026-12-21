import type { EnvironmentConfig } from './types.js';

/**
 * The enrichment queue's name. Compute creates the queue; the stall alarm and
 * the box roles name it by this instead of taking it from Compute, where a
 * cross-stack reference would make Compute export it (task 0695).
 */
export function enrichmentQueueName(config: EnvironmentConfig): string {
  return `${config.envName}-enrichment`;
}
