/**
 * Custom error classes for local-secret.
 */

/**
 * Error thrown when master.key is corrupt (invalid size) or decryption fails
 * (tampered ciphertext or a mismatched key).
 */
export class CryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CryptoError';
  }
}

/**
 * Error thrown when SecretStore#get is called with a key that is not registered.
 */
export class SecretNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretNotFoundError';
  }
}

/**
 * Error thrown for store persistence failures or pending rotation recovery.
 */
export class StoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StoreError';
  }
}
