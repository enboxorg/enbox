import type { LocalDwnPairingRecord } from '../../src/discovery.js';
import type { DwnRpcResponse, EnboxRpc, ServerInfo } from '@enbox/dwn-clients';

import { expect } from 'bun:test';
import { RecordsQuery } from '@enbox/dwn-sdk-js';

export function createLocalNodeServerInfo(endpoint = 'http://127.0.0.1:55500'): ServerInfo {
  return {
    localNode    : true,
    localPairing : {
      pairUrl         : `${endpoint}/local/pair`,
      pollUrlTemplate : `${endpoint}/local/pair/{requestId}`,
    },
    maxFileSize              : 10_000_000,
    registrationRequirements : [],
    server                   : '@enbox/dwn-server',
    sdkVersion               : '0.0.1',
    url                      : endpoint,
    version                  : '0.0.1',
    webSocketSupport         : true,
  };
}

type RpcCall = [route: string, url: string, authorization: string | null];

/** A setter-only transport must never receive the pairing credential, even temporarily. */
export class LocalDwnRpcFixture {
  private readonly _calls: RpcCall[] = [];
  public readonly tokens = new Map<string, string>();
  public readonly rpc: EnboxRpc = {
    transportProtocols        : ['http:', 'https:'],
    close                     : async (): Promise<void> => {},
    setDwnEndpointBearerToken : (url, token): void => { this.tokens.set(url, token); },
    applyReplicatedMessage    : async (): Promise<never> => { throw new Error('Unexpected replicated apply'); },
    getServerInfo             : async (url): Promise<ServerInfo> => {
      this._calls.push(['fallback-info', url, this.tokens.get(url) ?? null]);
      return createLocalNodeServerInfo(url);
    },
    sendDwnRequest: async ({ dwnUrl }): Promise<DwnRpcResponse> => {
      this._calls.push(['fallback', dwnUrl, this.tokens.get(dwnUrl) ?? null]);
      return { status: { code: 200, detail: 'Fallback' } };
    },
  };

  public constructor(private readonly _pairings: readonly LocalDwnPairingRecord[] = []) {}

  public readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    for (const [index, pairing] of this._pairings.entries()) {
      if (url === `${pairing.endpoint}/local/pair` && init?.method === 'POST') {
        return Response.json({ requestId: String(index), status: 'pending' });
      }
      if (url === `${pairing.endpoint}/local/pair/${index}`) {
        return Response.json({ origin: pairing.pairedOrigin, status: 'approved', token: pairing.token });
      }
    }
    this._calls.push(['fetch', url, new Headers(init?.headers).get('authorization')]);
    if (url.endsWith('/info')) {
      return Response.json(createLocalNodeServerInfo(url.slice(0, -5)));
    }
    return Response.json({ id: 'test', jsonrpc: '2.0', result: { reply: { status: { code: 202, detail: 'Accepted' } } } });
  }) as typeof fetch;

  public async checkRoute(client: EnboxRpc, endpoint: string, token?: string, checkInfo = false): Promise<void> {
    this._calls.length = 0;
    const { message } = await RecordsQuery.create({ filter: { published: true } });
    await client.sendDwnRequest({ dwnUrl: endpoint, targetDid: 'did:example:alice', message });
    if (checkInfo) {
      await client.getServerInfo(endpoint);
    }
    const expected: RpcCall[] = token === undefined
      ? [['fallback', endpoint, null]]
      : [['fetch', endpoint, `Bearer ${token}`]];
    if (checkInfo) {
      expected.push(token === undefined ? ['fallback-info', endpoint, null] : ['fetch', `${endpoint}/info`, null]);
    }
    expect(this._calls).toEqual(expected);
    expect(this.tokens.size).toBe(0);
  }
}
