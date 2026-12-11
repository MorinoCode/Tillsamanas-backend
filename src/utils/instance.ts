import os from 'node:os';

/**
 * Identity of this process, for routing and diagnostic checks.
 *
 * Compose sets INSTANCE_NAME per replica (`api-a`/`api-b` in the two-replica
 * test). The container hostname is the fallback, so an unset environment still
 * distinguishes replicas without exposing anything secret.
 */
export const INSTANCE_ID = process.env.INSTANCE_NAME?.trim() || os.hostname();
