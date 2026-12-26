import { afterEach, describe, expect, it, spyOn } from 'bun:test';

import { probeWalletWellKnown, WALLET_WELL_KNOWN_PATH } from '../src/ui/wallet-well-known.js';

const ORIGIN = 'https://wallet.example.com';

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status  : 200,
    headers : { 'content-type': 'application/json' },
  });
}

describe('wallet well-known discovery', () => {
  let fetchSpy: ReturnType<typeof spyOn> | undefined;

  afterEach(() => {
    fetchSpy?.mockRestore();
    fetchSpy = undefined;
  });

  it('probeWalletWellKnown resolves true only for valid http(s) well-known documents', async () => {
    fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ connectServerUrl: 'https://relay.example.com/connect' }),
    );
    expect(await probeWalletWellKnown(ORIGIN)).toBe(true);
    expect(String(fetchSpy.mock.calls[0][0])).toBe(`${ORIGIN}${WALLET_WELL_KNOWN_PATH}`);

    fetchSpy.mockResolvedValue(jsonResponse({ connectServerUrl: 'javascript:alert(1)' }));
    expect(await probeWalletWellKnown(ORIGIN)).toBe(false);

    fetchSpy.mockResolvedValue(jsonResponse({}));
    expect(await probeWalletWellKnown(ORIGIN)).toBe(false);

    fetchSpy.mockResolvedValue(new Response('not found', { status: 404 }));
    expect(await probeWalletWellKnown(ORIGIN)).toBe(false);
  });
});
