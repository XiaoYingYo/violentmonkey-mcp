export const PROTOCOL_VERSION = 2;

/**
 * Handshake encoding (protocol 2). Nonces, proofs and pairing keys are 32 bytes encoded as
 * unpadded base64url, i.e. exactly 43 characters matching `SECRET_PATTERN`.
 *
 * proof = base64url(HMAC-SHA256(key = UTF-8(S), message = UTF-8(label + nonceC + nonceS)))
 *
 * where S is the connect token (mode `pair`) or the pairing key K (mode `resume`), and label
 * is `ProofLabel.Server` or `ProofLabel.Client`. Labels have the same length and nonces are
 * fixed-length, so the concatenation is unambiguous.
 */
export const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const SECRET_BYTES = 32;

export const ProofLabel = { Server: 'server', Client: 'client' } as const;
export type ProofLabel = (typeof ProofLabel)[keyof typeof ProofLabel];

export function proofMessage(label: ProofLabel, nonceC: string, nonceS: string) {
  return label + nonceC + nonceS;
}

export const ErrorCode = {
  InvalidParams: 400,
  Denied: 403,
  NotFound: 404,
  Internal: 500,
  BadResponse: 502,
  NotConnected: 503,
  Timeout: 504,
} as const;

export const CloseCode = {
  Malformed: 4000,
  Replaced: 4001,
  Closed: 4002,
  Unauthorized: 4003,
  UnsupportedVersion: 4004,
  /** `resume` failed: the server holds no pairing key or a different one. Pair again. */
  PairingInvalid: 4005,
  /**
   * Sent by the client, never by the server: the server failed to prove it knows the secret
   * (wrong token or pairing key, or an impostor holds the port).
   */
  ServerUnauthenticated: 4006,
} as const;

export class ToolCallError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message);
    this.name = 'ToolCallError';
  }
}
