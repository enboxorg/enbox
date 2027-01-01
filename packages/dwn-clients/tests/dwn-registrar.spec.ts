import type { ServerInfo } from '../src/server-info-types.js';
import type { TokenExchangeResponse } from '../src/registration-types.js';

import sinon from 'sinon';

import { afterAll, beforeEach, describe, expect, it } from 'bun:test';

import { DwnRegistrar } from '../src/dwn-registrar.js';

describe('DwnRegistrar', () => {
  beforeEach(() => {
    sinon.restore();
  });

  afterAll(() => {
    sinon.restore();
  });

  describe('hashAsHexString', () => {
    it('should return the correct SHA-256 hex for a known input', async () => {
      // SHA-256 of empty string is well-known
      const hash = await DwnRegistrar.hashAsHexString('');
      expect(hash).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    });

    it('should return a 64-character lowercase hex string', async () => {
      const hash = await DwnRegistrar.hashAsHexString('hello world');
      expect(hash).toHaveLength(64);
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('should return different hashes for different inputs', async () => {
      const hash1 = await DwnRegistrar.hashAsHexString('input-a');
      const hash2 = await DwnRegistrar.hashAsHexString('input-b');
      expect(hash1).not.toBe(hash2);
    });
  });

  describe('generateNonce', () => {
    it('should return a 64-character uppercase hex string', async () => {
      const nonce = await DwnRegistrar.generateNonce();
      expect(nonce).toHaveLength(64);
      expect(nonce).toMatch(/^[0-9A-F]{64}$/);
    });

    it('should return different values on successive calls', async () => {
      const nonce1 = await DwnRegistrar.generateNonce();
      const nonce2 = await DwnRegistrar.generateNonce();
      expect(nonce1).not.toBe(nonce2);
    });
  });

  describe('findQualifiedResponseNonce', () => {
    it('should observe timer cancellation during difficult proof of work', async () => {
      const controller = new AbortController();
      const reason = new Error('Proof of work cancelled');
      const nonce = sinon.spy(DwnRegistrar, 'generateNonce');
      const timer = setTimeout((): void => { controller.abort(reason); }, 0);

      try {
        await expect(DwnRegistrar.findQualifiedResponseNonce({
          maximumAllowedHashValue : '0',
          challengeNonce          : 'challenge',
          requestData             : 'data',
          signal                  : controller.signal,
        })).rejects.toBe(reason);
        expect(nonce.callCount).toBeGreaterThan(0);
      } finally {
        clearTimeout(timer);
      }
    });

    it('should return a nonce that satisfies the difficulty requirement', async () => {
      // Use a very high maximum (easiest difficulty) so it resolves quickly.
      const maximumAllowedHashValue = 'f'.repeat(64);

      const nonce = await DwnRegistrar.findQualifiedResponseNonce({
        maximumAllowedHashValue,
        challengeNonce : 'challenge-nonce',
        requestData    : 'request-data',
      });

      expect(nonce).toHaveLength(64);
      expect(nonce).toMatch(/^[0-9A-F]{64}$/);
    });

    it('should produce a hash within the difficulty bound', async () => {
      const maximumAllowedHashValue = 'f'.repeat(64);
      const challengeNonce = 'test-challenge';
      const requestData = 'test-request';

      const responseNonce = await DwnRegistrar.findQualifiedResponseNonce({
        maximumAllowedHashValue,
        challengeNonce,
        requestData,
      });

      // Verify the proof-of-work contract: hash(challenge + response + data) <= maximum
      const computedHash = await DwnRegistrar.hashAsHexString(
        challengeNonce + responseNonce + requestData
      );
      const computedBigInt = BigInt(`0x${computedHash}`);
      const maximumBigInt = BigInt(`0x${maximumAllowedHashValue}`);

      expect(computedBigInt <= maximumBigInt).toBe(true);
    });

    it('should find a nonce even with moderate difficulty', async () => {
      // Set a maximum that's roughly half the hash space — should resolve within a few iterations.
      const maximumAllowedHashValue = '7' + 'f'.repeat(63);

      const nonce = await DwnRegistrar.findQualifiedResponseNonce({
        maximumAllowedHashValue,
        challengeNonce : 'moderate-challenge',
        requestData    : 'moderate-data',
      });

      // Verify the result satisfies the constraint.
      const computedHash = await DwnRegistrar.hashAsHexString(
        'moderate-challenge' + nonce + 'moderate-data'
      );
      const computedBigInt = BigInt(`0x${computedHash}`);
      const maximumBigInt = BigInt(`0x${maximumAllowedHashValue}`);

      expect(computedBigInt <= maximumBigInt).toBe(true);
    });

    it('should start from a fresh random counter across calls to avoid replay collisions', async () => {
      const maximumAllowedHashValue = 'f'.repeat(64);

      const first = await DwnRegistrar.findQualifiedResponseNonce({
        maximumAllowedHashValue,
        challengeNonce : 'same-challenge',
        requestData    : 'same-data',
      });
      const second = await DwnRegistrar.findQualifiedResponseNonce({
        maximumAllowedHashValue,
        challengeNonce : 'same-challenge',
        requestData    : 'same-data',
      });

      expect(first).toMatch(/^[0-9A-F]{64}$/);
      expect(second).toMatch(/^[0-9A-F]{64}$/);
      expect(first).not.toBe(second);
    });

    it('should increment the 64-char hex counter cleanly across 9->A and F->0 carries and solve 12-bit difficulty', async () => {
      // Seed at ...9FF so early increments exercise both 'F'->'0' carry and '9'->'A' transitions,
      // and also test wraparound at 'F'.repeat(64).
      const max12Bit = '000' + 'F'.repeat(61);
      sinon.stub(DwnRegistrar, 'generateNonce')
        .onFirstCall().resolves('0'.repeat(61) + '9FF')
        .onSecondCall().resolves('F'.repeat(64));

      for (const label of ['carry', 'wraparound']) {
        const challengeNonce = `challenge-${label}`;
        const requestData = `{"did":"did:example:${label}"}`;
        const nonce = await DwnRegistrar.findQualifiedResponseNonce({
          maximumAllowedHashValue: max12Bit,
          challengeNonce,
          requestData,
        });

        expect(nonce).toMatch(/^[0-9A-F]{64}$/);
        const computedHash = await DwnRegistrar.hashAsHexString(challengeNonce + nonce + requestData);
        expect(BigInt(`0x${computedHash}`) <= BigInt(`0x${max12Bit}`)).toBe(true);
      }
    });

    it('should reject invalid difficulty targets or malformed initial nonces', async () => {
      await expect(DwnRegistrar.findQualifiedResponseNonce({
        maximumAllowedHashValue : 'not-hex',
        challengeNonce          : 'challenge',
        requestData             : 'data',
      })).rejects.toThrow(SyntaxError);

      sinon.stub(DwnRegistrar, 'generateNonce').resolves('not-hex');
      await expect(DwnRegistrar.findQualifiedResponseNonce({
        maximumAllowedHashValue : 'f'.repeat(64),
        challengeNonce          : 'challenge',
        requestData             : 'data',
      })).rejects.toThrow('Invalid proof-of-work nonce');
    });
  });

  describe('registerTenant', () => {
    it('should preserve a pre-aborted reason before any network or nonce work', async () => {
      const controller = new AbortController();
      const reason = new Error('Registration cancelled');
      controller.abort(reason);
      const fetchStub = sinon.stub(globalThis, 'fetch');
      const nonce = sinon.spy(DwnRegistrar, 'generateNonce');

      await expect(DwnRegistrar.registerTenant('https://dwn.example.com', 'did:example:alice', { signal: controller.signal }))
        .rejects.toBe(reason);
      await expect(DwnRegistrar.findQualifiedResponseNonce({
        maximumAllowedHashValue : 'f'.repeat(64),
        challengeNonce          : 'challenge',
        requestData             : 'data',
        signal                  : controller.signal,
      })).rejects.toBe(reason);

      expect(fetchStub.called).toBe(false);
      expect(nonce.called).toBe(false);
    });

    for (const abortedBy of ['caller', 'timeout'] as const) {
      it(`should combine caller cancellation with the existing HTTP timeout (aborted by ${abortedBy})`, async () => {
        const caller = new AbortController();
        const timeout = new AbortController();
        const reason = new Error(`${abortedBy} cancelled the request`);
        const timeoutSignal = sinon.stub(AbortSignal, 'timeout').returns(timeout.signal);
        const fetchStub = sinon.stub(globalThis, 'fetch').callsFake((_url, options): Promise<Response> => new Promise((_resolve, reject) => {
          options!.signal!.addEventListener('abort', (): void => { reject(options!.signal!.reason); }, { once: true });
        }));
        const registration = DwnRegistrar.registerTenant('https://dwn.example.com', 'did:example:alice', { signal: caller.signal });
        const combinedSignal = fetchStub.firstCall.args[1]!.signal!;
        expect(timeoutSignal.calledOnceWithExactly(30_000)).toBe(true);
        expect(combinedSignal).not.toBe(caller.signal);
        expect(combinedSignal).not.toBe(timeout.signal);

        (abortedBy === 'caller' ? caller : timeout).abort(reason);

        await expect(registration).rejects.toBe(reason);
        expect(combinedSignal.aborted).toBe(true);
        expect(fetchStub.callCount).toBe(1);
      });
    }

    for (const stage of ['terms', 'challenge'] as const) {
      it(`should stop after cancellation while reading the ${stage} response body`, async () => {
        const controller = new AbortController();
        const reason = new Error('Registration cancelled during response body');
        let entered!: () => void;
        let release!: () => void;
        const reading = new Promise<void>((resolve): void => { entered = resolve; });
        const released = new Promise<void>((resolve): void => { release = resolve; });
        const terms = new Response('Terms');
        const challenge = { challengeNonce: 'challenge', maximumAllowedHashValue: 'f'.repeat(64) };
        const challengeResponse = Response.json(challenge);
        if (stage === 'terms') {
          sinon.stub(terms, 'text').callsFake(async (): Promise<string> => { entered(); await released; return 'Terms'; });
        } else {
          sinon.stub(challengeResponse, 'json').callsFake(async (): Promise<typeof challenge> => { entered(); await released; return challenge; });
        }
        const fetchStub = sinon.stub(globalThis, 'fetch');
        fetchStub.onFirstCall().resolves(terms);
        fetchStub.onSecondCall().resolves(challengeResponse);
        const registration = DwnRegistrar.registerTenant('https://dwn.example.com', 'did:example:alice', { signal: controller.signal });
        await reading;

        controller.abort(reason);
        release();

        await expect(registration).rejects.toBe(reason);
        expect(fetchStub.callCount).toBe(stage === 'terms' ? 1 : 2);
      });
    }

    it('should stop after cancellation during the terms hash', async () => {
      const controller = new AbortController();
      const reason = new Error('Registration cancelled during terms hashing');
      let entered!: () => void;
      let release!: () => void;
      const hashing = new Promise<void>((resolve): void => { entered = resolve; });
      const released = new Promise<void>((resolve): void => { release = resolve; });
      const hash = DwnRegistrar.hashAsHexString;
      sinon.stub(DwnRegistrar, 'hashAsHexString').callsFake(async (input): Promise<string> => {
        entered();
        await released;
        return hash(input);
      });
      const nonce = sinon.spy(DwnRegistrar, 'generateNonce');
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.onFirstCall().resolves(new Response('Terms'));
      fetchStub.onSecondCall().resolves(Response.json({ challengeNonce: 'challenge', maximumAllowedHashValue: 'f'.repeat(64) }));
      const registration = DwnRegistrar.registerTenant('https://dwn.example.com', 'did:example:alice', { signal: controller.signal });
      await hashing;

      controller.abort(reason);
      release();

      await expect(registration).rejects.toBe(reason);
      expect(fetchStub.callCount).toBe(2);
      expect(nonce.callCount).toBe(0);
    });

    it('should stop after cancellation during proof-of-work solving before dispatching registration POST', async () => {
      const controller = new AbortController();
      const reason = new Error('Registration cancelled during proof-of-work');
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.onFirstCall().resolves(new Response('Terms'));
      fetchStub.onSecondCall().resolves(Response.json({ challengeNonce: 'challenge', maximumAllowedHashValue: '0' }));
      const timer = setTimeout((): void => { controller.abort(reason); }, 10);

      try {
        await expect(
          DwnRegistrar.registerTenant('https://dwn.example.com', 'did:example:alice', { signal: controller.signal }),
        ).rejects.toBe(reason);
        expect(fetchStub.callCount).toBe(2);
      } finally {
        clearTimeout(timer);
      }
    });

    it('should make three fetch calls with correct URLs', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');

      // Stub the terms-of-service GET
      fetchStub.onFirstCall().resolves(new Response('Terms of Service text', { status: 200 }));

      // Stub the proof-of-work GET
      fetchStub.onSecondCall().resolves(new Response(JSON.stringify({
        challengeNonce          : 'test-challenge-nonce',
        maximumAllowedHashValue : 'f'.repeat(64), // easiest difficulty
      }), {
        status  : 200,
        headers : { 'Content-Type': 'application/json' },
      }));

      // Stub the registration POST
      fetchStub.onThirdCall().resolves(new Response('OK', { status: 200 }));

      await DwnRegistrar.registerTenant('https://dwn.example.com', 'did:example:alice');

      expect(fetchStub.callCount).toBe(3);

      // Verify the URLs
      expect(fetchStub.firstCall.args[0]).toBe('https://dwn.example.com/registration/terms-of-service');
      expect(fetchStub.secondCall.args[0]).toBe('https://dwn.example.com/registration/proof-of-work');
      expect(fetchStub.thirdCall.args[0]).toBe('https://dwn.example.com/registration');
    });

    it('should POST the correct registration request body', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');

      const termsOfServiceText = 'You agree to our terms.';
      const did = 'did:example:bob';

      // Stub the terms-of-service GET
      fetchStub.onFirstCall().resolves(new Response(termsOfServiceText, { status: 200 }));

      // Stub the proof-of-work GET
      fetchStub.onSecondCall().resolves(new Response(JSON.stringify({
        challengeNonce          : 'fixed-challenge',
        maximumAllowedHashValue : 'f'.repeat(64),
      }), {
        status  : 200,
        headers : { 'Content-Type': 'application/json' },
      }));

      // Stub the registration POST
      fetchStub.onThirdCall().resolves(new Response('OK', { status: 200 }));

      await DwnRegistrar.registerTenant('https://dwn.example.com', did);

      // Verify the POST request body shape
      const postCallArgs = fetchStub.thirdCall.args[1];
      expect(postCallArgs!.method).toBe('POST');
      expect(postCallArgs!.headers).toEqual({ 'Content-Type': 'application/json' });

      const requestBody = JSON.parse(postCallArgs!.body as string);
      expect(requestBody.registrationData.did).toBe(did);
      expect(requestBody.registrationData.termsOfServiceHash).toBe(
        await DwnRegistrar.hashAsHexString(termsOfServiceText)
      );
      expect(requestBody.proofOfWork.challengeNonce).toBe('fixed-challenge');
      expect(typeof requestBody.proofOfWork.responseNonce).toBe('string');
      expect(requestBody.proofOfWork.responseNonce).toHaveLength(64);
    });

    it('should throw when terms-of-service fetch returns non-200', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');

      fetchStub.onFirstCall().resolves(new Response('Not Found', {
        status     : 404,
        statusText : 'Not Found',
      }));

      await expect(
        DwnRegistrar.registerTenant('https://dwn.example.com', 'did:example:alice')
      ).rejects.toThrow('Failed fetching terms-of-service: 404 Not Found: Not Found');
    });

    it('should throw when registration POST returns non-200', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');

      // Stub the terms-of-service GET — success
      fetchStub.onFirstCall().resolves(new Response('Terms', { status: 200 }));

      // Stub the proof-of-work GET — success
      fetchStub.onSecondCall().resolves(new Response(JSON.stringify({
        challengeNonce          : 'challenge',
        maximumAllowedHashValue : 'f'.repeat(64),
      }), {
        status  : 200,
        headers : { 'Content-Type': 'application/json' },
      }));

      // Stub the registration POST — failure
      fetchStub.onThirdCall().resolves(new Response('Server Error', {
        status     : 500,
        statusText : 'Internal Server Error',
      }));

      await expect(
        DwnRegistrar.registerTenant('https://dwn.example.com', 'did:example:alice')
      ).rejects.toThrow('Registration failed: 500 Internal Server Error: Server Error');
    });

    it('should handle endpoint URLs with trailing slashes', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');

      fetchStub.onFirstCall().resolves(new Response('Terms', { status: 200 }));
      fetchStub.onSecondCall().resolves(new Response(JSON.stringify({
        challengeNonce          : 'challenge',
        maximumAllowedHashValue : 'f'.repeat(64),
      }), {
        status  : 200,
        headers : { 'Content-Type': 'application/json' },
      }));
      fetchStub.onThirdCall().resolves(new Response('OK', { status: 200 }));

      await DwnRegistrar.registerTenant('https://dwn.example.com/', 'did:example:alice');

      // Should not have double slashes in URLs
      expect(fetchStub.firstCall.args[0]).toBe('https://dwn.example.com/registration/terms-of-service');
      expect(fetchStub.secondCall.args[0]).toBe('https://dwn.example.com/registration/proof-of-work');
      expect(fetchStub.thirdCall.args[0]).toBe('https://dwn.example.com/registration');
    });

    it('should skip terms-of-service fetch and omit termsOfServiceHash when requireTermsOfService is false', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.onFirstCall().resolves(Response.json({
        challengeNonce          : 'pow-only-challenge',
        maximumAllowedHashValue : 'f'.repeat(64),
      }));
      fetchStub.onSecondCall().resolves(new Response('OK', { status: 200 }));

      await DwnRegistrar.registerTenant('https://dwn.example.com', 'did:example:powonly', {
        requireTermsOfService: false,
      });

      expect(fetchStub.callCount).toBe(2);
      expect(fetchStub.firstCall.args[0]).toBe('https://dwn.example.com/registration/proof-of-work');
      expect(fetchStub.secondCall.args[0]).toBe('https://dwn.example.com/registration');

      const requestBody = JSON.parse(fetchStub.secondCall.args[1]!.body as string);
      expect(requestBody.registrationData).toEqual({ did: 'did:example:powonly' });
      expect('termsOfServiceHash' in requestBody.registrationData).toBe(false);
    });

    it('should skip terms-of-service fetch when serverInfo omits terms-of-service', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.onFirstCall().resolves(Response.json({
        challengeNonce          : 'server-info-challenge',
        maximumAllowedHashValue : 'f'.repeat(64),
      }));
      fetchStub.onSecondCall().resolves(new Response('OK', { status: 200 }));

      const powOnlyInfo: ServerInfo = {
        maxFileSize              : 10_000_000,
        registrationRequirements : ['proof-of-work-sha256-v0'],
        sdkVersion               : '0.0.0',
        server                   : '@enbox/dwn-server',
        url                      : 'https://dwn.example.com',
        version                  : '0.0.0',
        webSocketSupport         : true,
      };

      await DwnRegistrar.registerTenant('https://dwn.example.com', 'did:example:alice', {
        serverInfo: powOnlyInfo,
      });

      expect(fetchStub.callCount).toBe(2);
      expect(fetchStub.firstCall.args[0]).toBe('https://dwn.example.com/registration/proof-of-work');

      const requestBody = JSON.parse(fetchStub.secondCall.args[1]!.body as string);
      expect(requestBody.registrationData).toEqual({ did: 'did:example:alice' });
    });

    it('should fetch terms-of-service when serverInfo includes terms-of-service', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.onFirstCall().resolves(new Response('Server ToS', { status: 200 }));
      fetchStub.onSecondCall().resolves(Response.json({
        challengeNonce          : 'pow-tos-challenge',
        maximumAllowedHashValue : 'f'.repeat(64),
      }));
      fetchStub.onThirdCall().resolves(new Response('OK', { status: 200 }));

      const powWithTosInfo: ServerInfo = {
        maxFileSize              : 10_000_000,
        registrationRequirements : ['proof-of-work-sha256-v0', 'terms-of-service'],
        sdkVersion               : '0.0.0',
        server                   : '@enbox/dwn-server',
        url                      : 'https://dwn.example.com',
        version                  : '0.0.0',
        webSocketSupport         : true,
      };

      await DwnRegistrar.registerTenant('https://dwn.example.com', 'did:example:alice', {
        serverInfo: powWithTosInfo,
      });

      expect(fetchStub.callCount).toBe(3);
      expect(fetchStub.firstCall.args[0]).toBe('https://dwn.example.com/registration/terms-of-service');

      const requestBody = JSON.parse(fetchStub.thirdCall.args[1]!.body as string);
      expect(requestBody.registrationData.termsOfServiceHash).toBe(
        await DwnRegistrar.hashAsHexString('Server ToS'),
      );
    });

    it('should bind an explicit termsOfServiceHash without fetching terms-of-service', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.onFirstCall().resolves(Response.json({
        challengeNonce          : 'explicit-tos-challenge',
        maximumAllowedHashValue : 'f'.repeat(64),
      }));
      fetchStub.onSecondCall().resolves(new Response('OK', { status: 200 }));

      const acceptedHash = await DwnRegistrar.hashAsHexString('Accepted terms v2');
      await DwnRegistrar.registerTenant('https://dwn.example.com', 'did:example:alice', {
        termsOfServiceHash: acceptedHash,
      });

      expect(fetchStub.callCount).toBe(2);
      expect(fetchStub.firstCall.args[0]).toBe('https://dwn.example.com/registration/proof-of-work');

      const requestBody = JSON.parse(fetchStub.secondCall.args[1]!.body as string);
      expect(requestBody.registrationData).toEqual({
        did                : 'did:example:alice',
        termsOfServiceHash : acceptedHash,
      });
    });

    it('should throw when proof-of-work challenge fetch returns non-200', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.onFirstCall().resolves(new Response('Unavailable', {
        status     : 503,
        statusText : 'Service Unavailable',
      }));

      await expect(
        DwnRegistrar.registerTenant('https://dwn.example.com', 'did:example:alice', {
          requireTermsOfService: false,
        }),
      ).rejects.toThrow('Failed fetching proof-of-work challenge: 503 Service Unavailable: Unavailable');
    });

    it('should reject empty termsOfServiceHash or malformed serverInfo before fetching', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');

      await expect(
        DwnRegistrar.registerTenant('https://dwn.example.com', 'did:example:alice', {
          termsOfServiceHash: '   ',
        }),
      ).rejects.toThrow(TypeError);

      await expect(
        DwnRegistrar.registerTenant('https://dwn.example.com', 'did:example:alice', {
          serverInfo: { registrationRequirements: 'invalid' } as unknown as ServerInfo,
        }),
      ).rejects.toThrow(TypeError);

      expect(fetchStub.called).toBe(false);
    });
  });

  describe('exchangeAuthCode', () => {
    it('should POST to the token URL with correct body and return the response', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');

      const tokenResponse: TokenExchangeResponse = {
        registrationToken : 'reg-token-123',
        refreshToken      : 'refresh-456',
        expiresIn         : 3600,
        tokenType         : 'bearer',
      };
      fetchStub.resolves(new Response(JSON.stringify(tokenResponse), {
        status  : 200,
        headers : { 'Content-Type': 'application/json' },
      }));

      const result = await DwnRegistrar.exchangeAuthCode(
        'https://auth.example.com/token',
        'auth-code-xyz',
        'https://app.example.com/callback',
      );

      expect(fetchStub.callCount).toBe(1);
      expect(fetchStub.firstCall.args[0]).toBe('https://auth.example.com/token');

      const requestInit = fetchStub.firstCall.args[1]!;
      expect(requestInit.method).toBe('POST');
      expect(requestInit.headers).toEqual({ 'Content-Type': 'application/json' });

      const body = JSON.parse(requestInit.body as string);
      expect(body.grantType).toBe('authorization_code');
      expect(body.code).toBe('auth-code-xyz');
      expect(body.redirectUri).toBe('https://app.example.com/callback');

      expect(result.registrationToken).toBe('reg-token-123');
      expect(result.refreshToken).toBe('refresh-456');
      expect(result.expiresIn).toBe(3600);
      expect(result.tokenType).toBe('bearer');
    });

    it('should throw when the token endpoint returns non-200', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.resolves(new Response('invalid_grant', { status: 400 }));

      await expect(
        DwnRegistrar.exchangeAuthCode(
          'https://auth.example.com/token',
          'bad-code',
          'https://app.example.com/callback',
        )
      ).rejects.toThrow('DwnRegistrar: Token exchange failed (400): invalid_grant');
    });
  });

  describe('refreshRegistrationToken', () => {
    it('should POST to the refresh URL with correct body and return the response', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');

      const tokenResponse: TokenExchangeResponse = {
        registrationToken : 'new-reg-token',
        refreshToken      : 'new-refresh',
        expiresIn         : 7200,
        tokenType         : 'bearer',
      };
      fetchStub.resolves(new Response(JSON.stringify(tokenResponse), {
        status  : 200,
        headers : { 'Content-Type': 'application/json' },
      }));

      const result = await DwnRegistrar.refreshRegistrationToken(
        'https://auth.example.com/refresh',
        'old-refresh-token',
      );

      expect(fetchStub.callCount).toBe(1);
      expect(fetchStub.firstCall.args[0]).toBe('https://auth.example.com/refresh');

      const requestInit = fetchStub.firstCall.args[1]!;
      expect(requestInit.method).toBe('POST');

      const body = JSON.parse(requestInit.body as string);
      expect(body.grantType).toBe('refresh_token');
      expect(body.refreshToken).toBe('old-refresh-token');

      expect(result.registrationToken).toBe('new-reg-token');
      expect(result.refreshToken).toBe('new-refresh');
      expect(result.expiresIn).toBe(7200);
    });

    it('should throw when the refresh endpoint returns non-200', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.resolves(new Response('token_expired', { status: 401 }));

      await expect(
        DwnRegistrar.refreshRegistrationToken(
          'https://auth.example.com/refresh',
          'expired-refresh',
        )
      ).rejects.toThrow('DwnRegistrar: Token refresh failed (401): token_expired');
    });
  });

  describe('registerTenantWithToken', () => {
    it('should POST to the registration endpoint with provider auth token', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.resolves(new Response(JSON.stringify({ success: true }), { status: 200 }));

      await DwnRegistrar.registerTenantWithToken(
        'https://dwn.example.com',
        'did:key:z6Mk...',
        'my-registration-token',
      );

      expect(fetchStub.callCount).toBe(1);
      expect(fetchStub.firstCall.args[0]).toBe('https://dwn.example.com/registration');

      const requestInit = fetchStub.firstCall.args[1]!;
      expect(requestInit.method).toBe('POST');

      const body = JSON.parse(requestInit.body as string);
      expect(body.providerAuth.registrationToken).toBe('my-registration-token');
      expect(body.registrationData.did).toBe('did:key:z6Mk...');
      expect(body.registrationData.termsOfServiceHash).toBeUndefined();
    });

    it('should include termsOfServiceHash when provided', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.resolves(new Response(JSON.stringify({ success: true }), { status: 200 }));

      await DwnRegistrar.registerTenantWithToken(
        'https://dwn.example.com',
        'did:key:z6Mk...',
        'my-token',
        'tos-hash-abc',
      );

      const body = JSON.parse(fetchStub.firstCall.args[1]!.body as string);
      expect(body.registrationData.termsOfServiceHash).toBe('tos-hash-abc');
    });

    it('should throw when the registration endpoint returns non-200', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.resolves(new Response('Invalid token', { status: 400 }));

      await expect(
        DwnRegistrar.registerTenantWithToken(
          'https://dwn.example.com',
          'did:key:z6Mk...',
          'bad-token',
        )
      ).rejects.toThrow('DwnRegistrar: Provider auth registration failed (400): Invalid token');
    });

    it('should handle endpoint URLs with trailing slashes', async () => {
      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.resolves(new Response(JSON.stringify({ success: true }), { status: 200 }));

      await DwnRegistrar.registerTenantWithToken(
        'https://dwn.example.com/',
        'did:key:z6Mk...',
        'token',
      );

      expect(fetchStub.firstCall.args[0]).toBe('https://dwn.example.com/registration');
    });
  });
});
