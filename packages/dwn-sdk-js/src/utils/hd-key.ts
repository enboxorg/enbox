import type { PrivateKeyJwk } from '../types/jose-types.js';

import { Hkdf } from '@enbox/crypto';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';

export enum KeyDerivationScheme {
  ModulePath = 'modulePath',
}

export type DerivedPrivateJwk = {
  rootKeyId: string,
  keyId?: string,
  derivationScheme: KeyDerivationScheme;
  derivationPath?: string[];
  derivedPrivateKey: PrivateKeyJwk,
};

/**
 * Class containing hierarchical deterministic key related utility methods used by the DWN.
 */
export class HdKey {
  /**
   * Derives a hardened hierarchical deterministic private key.
   */
  public static async derivePrivateKeyBytes(privateKey: Uint8Array, relativePath: string[]): Promise<Uint8Array> {
    HdKey.validateKeyDerivationPath(relativePath);

    let currentPrivateKey = privateKey;
    for (const segment of relativePath) {
      currentPrivateKey = await Hkdf.deriveKeyBytes({
        baseKeyBytes : currentPrivateKey,
        hash         : 'SHA-256',
        info         : segment, // use the segment as the application specific info for key derivation
        length       : 256, // 32 bytes = 256 bits
        salt         : new Uint8Array(0), // `info` should be sufficient in our use case
      });
    }

    return currentPrivateKey;
  }

  /**
   * Validates that no empty strings exist within the derivation path segments array.
   * @throws {DwnError} with `DwnErrorCode.HdKeyDerivationPathInvalid` if derivation path fails validation.
   */
  private static validateKeyDerivationPath(pathSegments: string[]): void {
    if (pathSegments.includes('')) {
      throw new DwnError(DwnErrorCode.HdKeyDerivationPathInvalid, `Invalid key derivation path: ${pathSegments}`);
    }
  }
}
