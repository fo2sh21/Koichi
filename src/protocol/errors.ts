export const ERROR_CODES = {
  parse_error: -32700,
  invalid_request: -32600,
  method_not_found: -32601,
  invalid_params: -32602,
  internal_error: -32603,
  unauthorized: -32001,
  forbidden_scope: -32002,
  not_found: -32003,
  conflict: -32004,
  invalid_state: -32005,
  version_mismatch: -32006,
  rate_limited: -32007,
  internal: -32008,
} as const;

export type ErrorCodeName = keyof typeof ERROR_CODES;

export type ErrorCodeTable = Record<ErrorCodeName, number>;
