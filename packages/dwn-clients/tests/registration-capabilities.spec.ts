import type { ServerInfo } from '../src/server-info-types.js';

import { describe, expect, it } from 'bun:test';

import {
  parseDwnRegistrationCapabilities,
  selectPreferredRegistrationMethod,
} from '../src/registration-capabilities.js';

function makeServerInfo(overrides: Partial<ServerInfo> = {}): ServerInfo {
  return {
    maxFileSize              : 10_000_000,
    registrationRequirements : [],
    sdkVersion               : '0.0.0',
    server                   : '@enbox/dwn-server',
    url                      : 'https://dwn.example.com',
    version                  : '0.0.0',
    webSocketSupport         : true,
    ...overrides,
  };
}

describe('parseDwnRegistrationCapabilities', () => {
  it('classifies empty registrationRequirements as hasNoAdvertisedRequirements and supported', () => {
    const capabilities = parseDwnRegistrationCapabilities(makeServerInfo({ registrationRequirements: [] }));

    expect(capabilities).toEqual({
      methods                     : [],
      requiresTermsOfService      : false,
      hasNoAdvertisedRequirements : true,
      unknownRequirements         : [],
      isSupported                 : true,
    });
  });

  it('parses proof-of-work-only servers', () => {
    const capabilities = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements: ['proof-of-work-sha256-v0'],
    }));

    expect(capabilities).toEqual({
      methods                     : ['proof-of-work'],
      requiresTermsOfService      : false,
      hasNoAdvertisedRequirements : false,
      unknownRequirements         : [],
      isSupported                 : true,
    });
  });

  it('parses proof-of-work paired with terms-of-service', () => {
    const capabilities = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements: ['proof-of-work-sha256-v0', 'terms-of-service'],
    }));

    expect(capabilities).toEqual({
      methods                     : ['proof-of-work'],
      requiresTermsOfService      : true,
      hasNoAdvertisedRequirements : false,
      unknownRequirements         : [],
      isSupported                 : true,
    });
  });

  it('marks terms-of-service-only servers as unsupported', () => {
    const capabilities = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements: ['terms-of-service'],
    }));

    expect(capabilities.isSupported).toBe(false);
    expect(capabilities.methods).toEqual([]);
    expect(capabilities.requiresTermsOfService).toBe(true);
    expect(capabilities.hasNoAdvertisedRequirements).toBe(false);
    expect(capabilities.unsupportedReason).toContain('terms-of-service');
  });

  it('parses provider-auth with valid URLs and terms-of-service', () => {
    const capabilities = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements : ['provider-auth-v0', 'terms-of-service'],
      providerAuth             : {
        authorizeUrl  : 'https://auth.example.com/authorize',
        tokenUrl      : 'https://auth.example.com/token',
        refreshUrl    : 'https://auth.example.com/refresh',
        managementUrl : 'https://auth.example.com/manage',
      },
    }));

    expect(capabilities).toEqual({
      methods                     : ['provider-auth'],
      requiresTermsOfService      : true,
      hasNoAdvertisedRequirements : false,
      providerAuth                : {
        authorizeUrl  : 'https://auth.example.com/authorize',
        tokenUrl      : 'https://auth.example.com/token',
        refreshUrl    : 'https://auth.example.com/refresh',
        managementUrl : 'https://auth.example.com/manage',
      },
      unknownRequirements : [],
      isSupported         : true,
    });
  });

  it('omits invalid optional providerAuth URLs while keeping valid required URLs', () => {
    const capabilities = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements : ['provider-auth-v0'],
      providerAuth             : {
        authorizeUrl  : 'https://auth.example.com/authorize',
        tokenUrl      : 'https://auth.example.com/token',
        refreshUrl    : 'javascript:alert(1)',
        managementUrl : '',
      },
    }));

    expect(capabilities.isSupported).toBe(true);
    expect(capabilities.methods).toEqual(['provider-auth']);
    expect(capabilities.providerAuth).toEqual({
      authorizeUrl : 'https://auth.example.com/authorize',
      tokenUrl     : 'https://auth.example.com/token',
    });
  });

  it('marks incomplete or invalid providerAuth metadata unsupported when no fallback method exists', () => {
    const invalidConfigs: unknown[] = [
      undefined,
      {},
      { authorizeUrl: 'https://auth.example.com/authorize' },
      { authorizeUrl: '', tokenUrl: 'https://auth.example.com/token' },
      { authorizeUrl: 'not-a-url', tokenUrl: 'https://auth.example.com/token' },
      { authorizeUrl: 'javascript:alert(1)', tokenUrl: 'https://auth.example.com/token' },
      { authorizeUrl: ' https://auth.example.com/authorize ', tokenUrl: 'https://auth.example.com/token' },
    ];

    for (const providerAuth of invalidConfigs) {
      const capabilities = parseDwnRegistrationCapabilities({
        ...makeServerInfo({ registrationRequirements: ['provider-auth-v0'] }),
        providerAuth,
      });

      expect(capabilities.isSupported).toBe(false);
      expect(capabilities.methods).toEqual([]);
      expect(capabilities.providerAuth).toBeUndefined();
      expect(capabilities.unsupportedReason).toContain('provider-auth-v0');
    }
  });

  it('stays supported when incomplete providerAuth metadata coexists with another supported method', () => {
    const capabilities = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements: ['provider-auth-v0', 'proof-of-work-sha256-v0'],
    }));

    expect(capabilities.isSupported).toBe(true);
    expect(capabilities.methods).toEqual(['proof-of-work']);
    expect(capabilities.providerAuth).toBeUndefined();
    expect(capabilities.unsupportedReason).toBeUndefined();
  });

  it('parses blind-token-v1 with and without blindToken metadata', () => {
    const blindTokenMeta = {
      audience        : 'dwn-east',
      issuerUrls      : ['https://mint.enbox.id'],
      registrationUrl : 'https://dwn.example.com/registration',
    };

    const withMeta = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements : ['blind-token-v1'],
      blindToken               : blindTokenMeta,
    }));
    expect(withMeta.isSupported).toBe(true);
    expect(withMeta.methods).toEqual(['blind-token']);
    expect(withMeta.blindToken).toEqual(blindTokenMeta);
    expect(withMeta.blindToken).not.toBe(blindTokenMeta);

    const withoutMeta = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements: ['blind-token-v1'],
    }));
    expect(withoutMeta.isSupported).toBe(true);
    expect(withoutMeta.methods).toEqual(['blind-token']);
    expect(withoutMeta.blindToken).toBeUndefined();
  });

  it('preserves multiple advertised methods in order and deduplicates repeated entries', () => {
    const capabilities = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements: [
        'blind-token-v1',
        'proof-of-work-sha256-v0',
        'provider-auth-v0',
        'proof-of-work-sha256-v0',
        'terms-of-service',
      ],
      providerAuth: {
        authorizeUrl : 'https://auth.example.com/authorize',
        tokenUrl     : 'https://auth.example.com/token',
      },
    }));

    expect(capabilities.methods).toEqual(['blind-token', 'proof-of-work', 'provider-auth']);
    expect(capabilities.requiresTermsOfService).toBe(true);
    expect(capabilities.isSupported).toBe(true);
  });

  it('marks unknown-only requirements unsupported and exposes unknownRequirements', () => {
    const capabilities = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements: ['l402-v1', 'custom-gate-v2', 'l402-v1'],
    }));

    expect(capabilities.isSupported).toBe(false);
    expect(capabilities.methods).toEqual([]);
    expect(capabilities.unknownRequirements).toEqual(['l402-v1', 'custom-gate-v2']);
    expect(capabilities.unsupportedReason).toContain('l402-v1, custom-gate-v2');
  });

  it('keeps isSupported true when unknown requirements coexist with a supported method', () => {
    const capabilities = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements: ['proof-of-work-sha256-v0', 'custom-gate-v1'],
    }));

    expect(capabilities.isSupported).toBe(true);
    expect(capabilities.methods).toEqual(['proof-of-work']);
    expect(capabilities.unknownRequirements).toEqual(['custom-gate-v1']);
    expect(capabilities.unsupportedReason).toBeUndefined();
  });

  it('rejects malformed ServerInfo payloads with TypeError', () => {
    const malformedPayloads: unknown[] = [
      null,
      undefined,
      'not-an-object',
      42,
      [],
      {},
      { registrationRequirements: 'proof-of-work-sha256-v0' },
      { registrationRequirements: null },
      { registrationRequirements: [123] },
      { registrationRequirements: [''] },
      { registrationRequirements: ['   '] },
      { registrationRequirements: ['proof-of-work-sha256-v0', null] },
    ];

    for (const payload of malformedPayloads) {
      expect(() => parseDwnRegistrationCapabilities(payload)).toThrow(TypeError);
    }
  });
});

describe('selectPreferredRegistrationMethod', () => {
  it('returns undefined when no requirements or no supported method exist', () => {
    const empty = parseDwnRegistrationCapabilities(makeServerInfo({ registrationRequirements: [] }));
    const unsupported = parseDwnRegistrationCapabilities(makeServerInfo({ registrationRequirements: ['terms-of-service'] }));

    expect(selectPreferredRegistrationMethod(empty)).toBeUndefined();
    expect(selectPreferredRegistrationMethod(unsupported)).toBeUndefined();
  });

  it('prefers non-credit methods (provider-auth, proof-of-work) over blind-token by default', () => {
    const providerAndBlind = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements : ['blind-token-v1', 'provider-auth-v0'],
      providerAuth             : {
        authorizeUrl : 'https://auth.example.com/authorize',
        tokenUrl     : 'https://auth.example.com/token',
      },
    }));
    const powAndBlind = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements: ['blind-token-v1', 'proof-of-work-sha256-v0'],
    }));
    const allThree = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements : ['blind-token-v1', 'proof-of-work-sha256-v0', 'provider-auth-v0'],
      providerAuth             : {
        authorizeUrl : 'https://auth.example.com/authorize',
        tokenUrl     : 'https://auth.example.com/token',
      },
    }));

    expect(selectPreferredRegistrationMethod(providerAndBlind)).toBe('provider-auth');
    expect(selectPreferredRegistrationMethod(powAndBlind)).toBe('proof-of-work');
    expect(selectPreferredRegistrationMethod(allThree)).toBe('provider-auth');
  });

  it('selects blind-token when it is the only advertised method', () => {
    const blindOnly = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements: ['blind-token-v1'],
    }));

    expect(selectPreferredRegistrationMethod(blindOnly)).toBe('blind-token');
  });

  it('selects blind-token over non-credit methods only when preferBlindToken is true', () => {
    const combined = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements : ['provider-auth-v0', 'proof-of-work-sha256-v0', 'blind-token-v1'],
      providerAuth             : {
        authorizeUrl : 'https://auth.example.com/authorize',
        tokenUrl     : 'https://auth.example.com/token',
      },
    }));
    const powOnly = parseDwnRegistrationCapabilities(makeServerInfo({
      registrationRequirements: ['proof-of-work-sha256-v0'],
    }));

    expect(selectPreferredRegistrationMethod(combined, { preferBlindToken: true })).toBe('blind-token');
    expect(selectPreferredRegistrationMethod(powOnly, { preferBlindToken: true })).toBe('proof-of-work');
  });
});
