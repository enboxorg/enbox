import type { BearerDid } from '@enbox/dids';
import type { MessageSigner } from '@enbox/dwn-sdk-js';

/** Builds a DWN `MessageSigner` backed by the first verification method of a `BearerDid`. */
export async function signerForDid(did: BearerDid): Promise<MessageSigner> {
  const vm = did.document.verificationMethod![0];
  const signer = await did.getSigner({ methodId: vm.id });
  return {
    algorithm : signer.algorithm,
    keyId     : vm.id.startsWith('#') ? `${did.uri}${vm.id}` : vm.id,
    sign      : async (data: Uint8Array): Promise<Uint8Array> => signer.sign({ data }),
  };
}
