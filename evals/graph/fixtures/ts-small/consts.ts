export const MAX_RETRIES = 3;

export const DEFAULT_TIMEOUT = 5000;

const INTERNAL_SEED = 42;

export const makeId = (prefix: string): string => `${prefix}-${INTERNAL_SEED}`;
