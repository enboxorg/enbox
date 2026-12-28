import { randomUUID } from 'node:crypto';

import { config } from '../../src/config.js';
import { ConnectServer } from '../../src/connect/connect-server.js';
import { DwnServer } from '../../src/dwn-server.js';
import { Poller } from '@enbox/dwn-sdk-js/testing';
import sinon from 'sinon';
import { useFakeTimers } from 'sinon';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

describe('Connect scenarios', () => {
  let connectBaseUrl: string;

  let clock: sinon.SinonFakeTimers;
  let dwnServer: DwnServer;
  const dwnServerConfig = { ...config, port: 0 }; // not touching the original config

  beforeAll(async () => {
    // NOTE: using SQL to workaround an issue where multiple instances of DwnServer cannot be started using LevelDB in the same test run,
    // and dwn-server.spec.ts already uses LevelDB.
    dwnServerConfig.messageStore = 'sqlite://';
    dwnServerConfig.dataStore = 'sqlite://';
    dwnServerConfig.resumableTaskStore = 'sqlite://';

    dwnServer = new DwnServer({ config: dwnServerConfig });
  });

  afterAll(async () => {
    if (dwnServer !== undefined) {
      await dwnServer.stop();
    }
  });

  beforeEach(async () => {
    sinon.restore(); // wipe all previous stubs/spies/mocks/fakes/clock

    // IMPORTANT: MUST be called AFTER `sinon.restore()` because `sinon.restore()` resets fake timers
    clock = useFakeTimers({ shouldAdvanceTime: true });
    await dwnServer.start();
    connectBaseUrl = `http://localhost:${dwnServer.httpServer.port}`;
  });

  afterEach(async () => {
    clock.restore();
    await dwnServer.stop();
  });

  it('should be able to set and get Connect Request & Response objects', async () => {
    // Scenario:
    // 1. App sends the Connect Request object to the Connect server.
    // 2. Identity Provider (wallet) fetches the Connect Request object from the Connect server.
    // 3. Should receive 404 if fetching the same Connect Request again
    // 4. Identity Provider (wallet) should receive 400 if sending an incomplete response.
    // 5. Identity Provider (wallet) sends the Connect Response object to the Connect server.
    // 6. App fetches the Connect Response object from the Connect server.
    // 7. Should receive 204 (not ready / already consumed) if fetching the same Connect Response object again.

    // 1. App sends the Connect Request object to the Connect server.
    const requestBody = { request: { dummyProperty: 'dummyValue' } };
    const postConnectRequestResult = await fetch(`${connectBaseUrl}/connect/par`, {
      method  : 'POST',
      headers : { 'Content-Type': 'application/json' },
      body    : JSON.stringify(requestBody),
    });
    expect(postConnectRequestResult.status).toBe(201);

    // 2. Identity Provider (wallet) fetches the Connect Request object from the Connect server.
    const rawRequestUrl = (await postConnectRequestResult.json() as any).request_uri;
    const regex = /^http:\/\/localhost:\d+\/connect\/authorize\/[a-zA-Z0-9-]{21,}\.jwt$/;
    expect(rawRequestUrl).toMatch(regex);

    // Replace the port in the returned URL with the actual server port (baseUrl uses config.baseUrl).
    const requestUrl = rawRequestUrl.replace(/localhost:\d+/, `localhost:${dwnServer.httpServer.port}`);

    let getConnectRequestResult;
    await Poller.pollUntilSuccessOrTimeout(async () => {
      console.log('Polling for Connect Request object...');
      getConnectRequestResult = await fetch(requestUrl, { method: 'GET' });
      expect(getConnectRequestResult.status).toBe(200);
    });

    const fetchedRequest = await getConnectRequestResult.json();
    expect(fetchedRequest).toEqual(requestBody.request);

    // 3. Should receive 404 if fetching the same Connect Request again
    await Poller.pollUntilSuccessOrTimeout(async () => {
      const getConnectRequestResult2 = await fetch(requestUrl, { method: 'GET' });
      expect(getConnectRequestResult2.status).toBe(404);
    });

    // 4. Identity Provider (wallet) should receive 400 if sending an incomplete response.
    const incompleteResponseBody = {
      id_token: { dummyToken: 'dummyToken' },
      // state    : 'dummyState', // intentionally missing
    };
    const postIncompleteConnectResponseResult = await fetch(`${connectBaseUrl}/connect/callback`, {
      method  : 'POST',
      headers : { 'Content-Type': 'application/json' },
      body    : JSON.stringify(incompleteResponseBody),
    });
    expect(postIncompleteConnectResponseResult.status).toBe(400);

    const state = `dummyState-${randomUUID()}`;
    // 5. Identity Provider (wallet) sends the Connect Response object to the Connect server.
    const connectResponseBody = {
      id_token: { dummyToken: 'dummyToken' },
      state
    };
    const postConnectResponseResult = await fetch(`${connectBaseUrl}/connect/callback`, {
      method  : 'POST',
      headers : { 'Content-Type': 'application/json' },
      body    : JSON.stringify(connectResponseBody),
    });
    expect(postConnectResponseResult.status).toBe(201);

    // 6. App fetches the Connect Response object from the Connect server.
    const connectResponseUrl = `${connectBaseUrl}/connect/token/${connectResponseBody.state}.jwt`;

    let getConnectResponseResult;
    await Poller.pollUntilSuccessOrTimeout(async () => {
      getConnectResponseResult = await fetch(connectResponseUrl, { method: 'GET' });
      expect(getConnectResponseResult.status).toBe(200);
    });

    const fetchedResponse = await getConnectResponseResult.json();
    expect(fetchedResponse).toEqual(connectResponseBody.id_token);

    // 7. Should receive 204 if fetching the same Connect Response object again.
    // The token is single-use; once consumed the route reads the same as "not
    // posted yet" — a clean 204 No Content, never a 404.
    await Poller.pollUntilSuccessOrTimeout(async () => {
      const getConnectResponseResult2 = await fetch(connectResponseUrl, { method: 'GET' });
      expect(getConnectResponseResult2.status).toBe(204);
    });
  });

  it('serves the token route as 204→200→204 across the response lifecycle (never 404)', async () => {
    // The requesting app long-polls GET /connect/token/{state}.jwt. Across the
    // whole lifecycle it must never see a 404: "not ready yet" and "already
    // consumed" both read as a clean 204 No Content (empty body), and only the
    // window where the wallet's response is posted returns 200 with the token.
    const state = `lifecycle-${randomUUID()}`;
    const tokenUrl = `${connectBaseUrl}/connect/token/${state}.jwt`;

    // 1. Pending — the wallet has not posted anything yet: 204, empty body.
    const pending = await fetch(tokenUrl, { method: 'GET' });
    expect(pending.status).toBe(204);
    expect(await pending.text()).toBe('');

    // 2. Wallet posts the response.
    const idToken = { dummyToken: 'dummyToken' };
    const postResult = await fetch(`${connectBaseUrl}/connect/callback`, {
      method  : 'POST',
      headers : { 'Content-Type': 'application/json' },
      body    : JSON.stringify({ id_token: idToken, state }),
    });
    expect(postResult.status).toBe(201);

    // 3. Ready — the app fetches the posted token: 200 with the token body.
    let ready;
    await Poller.pollUntilSuccessOrTimeout(async () => {
      ready = await fetch(tokenUrl, { method: 'GET' });
      expect(ready.status).toBe(200);
    });
    expect(await ready.json()).toEqual(idToken);

    // 4. Consumed — the single-use token is gone: 204 again, never a 404.
    const consumed = await fetch(tokenUrl, { method: 'GET' });
    expect(consumed.status).toBe(204);
    expect(await consumed.text()).toBe('');
  });

  it('reports claimed status to the app while the wallet holds the request', async () => {
    // 1. App pushes the request and derives the status URL from request_uri.
    const postResult = await fetch(`${connectBaseUrl}/connect/par`, {
      method  : 'POST',
      headers : { 'Content-Type': 'application/json' },
      body    : JSON.stringify({ request: { dummyProperty: 'dummyValue' } }),
    });
    expect(postResult.status).toBe(201);

    const rawRequestUrl = (await postResult.json() as any).request_uri;
    const requestId = /\/connect\/authorize\/([^/]+)\.jwt$/.exec(rawRequestUrl)![1];
    const statusUrl = `${connectBaseUrl}/connect/status/${requestId}`;

    // 2. Before the wallet fetches the request, the app sees claimed: false.
    let statusResult = await fetch(statusUrl, { method: 'GET' });
    expect(statusResult.status).toBe(200);
    expect(await statusResult.json()).toEqual({ claimed: false });

    // 3. The wallet claims (fetches) the request.
    const requestUrl = rawRequestUrl.replace(/localhost:\d+/, `localhost:${dwnServer.httpServer.port}`);
    await Poller.pollUntilSuccessOrTimeout(async () => {
      const getRequestResult = await fetch(requestUrl, { method: 'GET' });
      expect(getRequestResult.status).toBe(200);
    });

    // 4. The app now sees claimed: true, non-destructively (repeatable).
    for (let i = 0; i < 2; i++) {
      statusResult = await fetch(statusUrl, { method: 'GET' });
      expect(statusResult.status).toBe(200);
      expect(await statusResult.json()).toEqual({ claimed: true });
    }

    // 5. Unknown request IDs read as unclaimed.
    const unknownResult = await fetch(`${connectBaseUrl}/connect/status/does-not-exist`, { method: 'GET' });
    expect(unknownResult.status).toBe(200);
    expect(await unknownResult.json()).toEqual({ claimed: false });
  });

  it('records the app completion signal for the wallet to poll', async () => {
    const state = `dummyState-${randomUUID()}`;
    const completeStatusUrl = `${connectBaseUrl}/connect/complete/${state}`;

    // 1. Before the app signals completion, the wallet reads completed: false.
    let statusResult = await fetch(completeStatusUrl, { method: 'GET' });
    expect(statusResult.status).toBe(200);
    expect(await statusResult.json()).toEqual({ completed: false });

    // 2. A completion signal without a state is rejected.
    const missingStateResult = await fetch(`${connectBaseUrl}/connect/complete`, {
      method  : 'POST',
      headers : { 'Content-Type': 'application/json' },
      body    : JSON.stringify({}),
    });
    expect(missingStateResult.status).toBe(400);

    // 3. The app signals that it opened the wallet's response (idempotent on retries).
    for (let i = 0; i < 2; i++) {
      const completeResult = await fetch(`${connectBaseUrl}/connect/complete`, {
        method  : 'POST',
        headers : { 'Content-Type': 'application/json' },
        body    : JSON.stringify({ state }),
      });
      expect(completeResult.status).toBe(201);
    }

    // 4. The wallet now reads completed: true, non-destructively (repeatable) with Cache-Control: no-store.
    for (let i = 0; i < 2; i++) {
      statusResult = await fetch(completeStatusUrl, { method: 'GET' });
      expect(statusResult.status).toBe(200);
      expect(statusResult.headers.get('cache-control')).toBe('no-store');
      expect(await statusResult.json()).toEqual({ completed: true });
    }
  });

  const postJson = (url: string, body: unknown): Promise<Response> => fetch(url, {
    method  : 'POST',
    headers : { 'Content-Type': 'application/json' },
    body    : JSON.stringify(body),
  });

  it('stores write-once SAS handshake keys, handles concurrent POSTs, and cleans up on complete', async () => {
    const state = `handshake-${randomUUID()}`;
    const handshakeGetUrl = `${connectBaseUrl}/connect/handshake/${state}`;
    const handshakePostUrl = `${connectBaseUrl}/connect/handshake`;
    const walletEpkA = { kty: 'OKP', crv: 'X25519', x: 'ZakEQ3d82ak4Vawhuarto4jHVubZwVBUz6fJXP9xIk8' };
    const walletEpkB = { kty: 'OKP', crv: 'X25519', x: 'vxvvbso9-Eo1mJZR_oCc6hIoh72EmWKBc0i_21c5LwQ' };

    // Before the wallet posts a handshake key, GET reports ready: false.
    let getResult = await fetch(handshakeGetUrl);
    expect(getResult.status).toBe(200);
    expect(await getResult.json()).toEqual({ ready: false });

    // First write creates (201); GET is non-destructive; identical re-POST is idempotent (200); conflict is 409.
    expect((await postJson(handshakePostUrl, { state, walletEpk: walletEpkA })).status).toBe(201);
    for (let i = 0; i < 2; i++) {
      getResult = await fetch(handshakeGetUrl);
      expect(getResult.status).toBe(200);
      expect(await getResult.json()).toEqual({ ready: true, walletEpk: walletEpkA });
    }
    expect((await postJson(handshakePostUrl, { state, walletEpk: walletEpkA })).status).toBe(200);
    expect((await postJson(handshakePostUrl, { state, walletEpk: walletEpkB })).status).toBe(409);

    // Original key remains intact after rejected conflict.
    expect(await (await fetch(handshakeGetUrl)).json()).toEqual({ ready: true, walletEpk: walletEpkA });

    // Concurrent identical and conflicting POSTs never fail with 500.
    const raceIdenticalState = `race-same-${randomUUID()}`;
    const [r1, r2] = await Promise.all([
      postJson(handshakePostUrl, { state: raceIdenticalState, walletEpk: walletEpkA }),
      postJson(handshakePostUrl, { state: raceIdenticalState, walletEpk: walletEpkA }),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 201]);

    const raceConflictState = `race-diff-${randomUUID()}`;
    const [c1, c2] = await Promise.all([
      postJson(handshakePostUrl, { state: raceConflictState, walletEpk: walletEpkA }),
      postJson(handshakePostUrl, { state: raceConflictState, walletEpk: walletEpkB }),
    ]);
    expect([c1.status, c2.status].sort()).toEqual([201, 409]);

    // Completing the connect session cleans up the handshake entry and blocks post-completion re-registration.
    expect((await postJson(`${connectBaseUrl}/connect/complete`, { state })).status).toBe(201);
    const postCompleteGet = await fetch(handshakeGetUrl);
    expect(postCompleteGet.headers.get('cache-control')).toBe('no-store');
    expect(await postCompleteGet.json()).toEqual({ ready: false });
    expect((await postJson(handshakePostUrl, { state, walletEpk: walletEpkB })).status).toBe(409);
  });

  it('rejects malformed payloads, bad state encoding, and oversized bodies on handshake/complete routes', async () => {
    const state = `validate-${randomUUID()}`;
    const handshakePostUrl = `${connectBaseUrl}/connect/handshake`;
    const completePostUrl = `${connectBaseUrl}/connect/complete`;
    const walletEpk = { kty: 'OKP', crv: 'X25519', x: 'ZakEQ3d82ak4Vawhuarto4jHVubZwVBUz6fJXP9xIk8' };

    for (const badBody of [
      {},
      { state },
      { state: 'bad/state with spaces', walletEpk },
      { state, walletEpk: { kty: 'OKP', crv: 'Ed25519', x: walletEpk.x } },
      { state, walletEpk: { ...walletEpk, d: 'private-material' } },
      { state, walletEpk: { kty: 'OKP', crv: 'X25519', x: 'short' } },
    ]) {
      expect((await postJson(handshakePostUrl, badBody)).status).toBe(400);
    }

    expect((await postJson(handshakePostUrl, { state, walletEpk, pad: 'x'.repeat(5_000) })).status).toBe(413);
    expect((await postJson(completePostUrl, { state, pad: 'x'.repeat(5_000) })).status).toBe(413);
    expect((await fetch(`${connectBaseUrl}/connect/handshake/%ZZ`)).status).toBe(400);
    expect((await fetch(`${connectBaseUrl}/connect/complete/%ZZ`)).status).toBe(400);
  });

  it('should clean up objects that are expired', async () => {
    // Scenario:
    // 1. App sends the Connect Request object to the Connect server.
    // 2. Time passes and the Connect Request object is expired.
    // 3. Should receive 404 when fetching Connect Request.

    // 1. App sends the Connect Request object to the Connect server.
    const requestBody = { request: { dummyProperty: 'dummyValue' } };
    const postConnectRequestResult = await fetch(`${connectBaseUrl}/connect/par`, {
      method  : 'POST',
      headers : { 'Content-Type': 'application/json' },
      body    : JSON.stringify(requestBody),
    });
    expect(postConnectRequestResult.status).toBe(201);

    // 2. Time passes and the Connect Request object is expired.
    await clock.tickAsync(ConnectServer.ttlInSeconds * 1000);

    // 3. Should receive 404 when fetching the expired Connect Request.
    const rawRequestUrl = (await postConnectRequestResult.json() as any).request_uri;
    // Replace the port in the returned URL with the actual server port
    const requestUrl = rawRequestUrl.replace(/localhost:\d+/, `localhost:${dwnServer.httpServer.port}`);
    const getConnectRequestResult = await fetch(requestUrl, {
      method: 'GET',
    });
    expect(getConnectRequestResult.status).toBe(404);
  });

  it('enforces atomic single-use reads on concurrent GET /connect/authorize and GET /connect/token', async () => {
    const parResponse = await postJson(`${connectBaseUrl}/connect/par`, { request: 'sealed-request-jwe' });
    expect(parResponse.status).toBe(201);
    expect(parResponse.headers.get('cache-control')).toBe('no-store');

    const { request_uri: rawRequestUrl } = await parResponse.json() as { request_uri: string };
    const requestUrl = rawRequestUrl.replace(/localhost:\d+/, `localhost:${dwnServer.httpServer.port}`);

    const authorizeResponses = await Promise.all([
      fetch(requestUrl),
      fetch(requestUrl),
      fetch(requestUrl),
    ]);
    expect(authorizeResponses.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 404, 404]);
    for (const res of authorizeResponses) {
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    const authorizeWinner = authorizeResponses.find((r) => r.status === 200)!;
    expect(await authorizeWinner.text()).toBe('sealed-request-jwe');

    const state = `atomic-token-${randomUUID()}`;
    const callbackResponse = await fetch(`${connectBaseUrl}/connect/callback`, {
      method  : 'POST',
      headers : { 'Content-Type': 'application/x-www-form-urlencoded' },
      body    : new URLSearchParams({ id_token: 'sealed-response-jwe', state }).toString(),
    });
    expect(callbackResponse.status).toBe(201);
    expect(callbackResponse.headers.get('cache-control')).toBe('no-store');

    const tokenUrl = `${connectBaseUrl}/connect/token/${state}.jwt`;
    const tokenResponses = await Promise.all([
      fetch(tokenUrl),
      fetch(tokenUrl),
      fetch(tokenUrl),
    ]);
    expect(tokenResponses.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 204, 204]);
    for (const res of tokenResponses) {
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    const tokenWinner = tokenResponses.find((r) => r.status === 200)!;
    expect(await tokenWinner.text()).toBe('sealed-response-jwe');
  });

  it('handles duplicate POST /connect/callback idempotently (201) and rejects conflicting tokens (409)', async () => {
    const callbackUrl = `${connectBaseUrl}/connect/callback`;
    const state = `callback-idem-${randomUUID()}`;

    const first = await postJson(callbackUrl, { state, id_token: 'token-a' });
    expect(first.status).toBe(201);
    expect(first.headers.get('cache-control')).toBe('no-store');

    const identicalRetry = await fetch(callbackUrl, {
      method  : 'POST',
      headers : { 'Content-Type': 'application/x-www-form-urlencoded' },
      body    : new URLSearchParams({ state, id_token: 'token-a' }).toString(),
    });
    expect(identicalRetry.status).toBe(201);
    expect(identicalRetry.headers.get('cache-control')).toBe('no-store');

    const conflict = await postJson(callbackUrl, { state, id_token: 'token-b' });
    expect(conflict.status).toBe(409);
    expect(conflict.headers.get('cache-control')).toBe('no-store');

    // Original token remains intact after rejected conflict.
    const tokenRes = await fetch(`${connectBaseUrl}/connect/token/${state}.jwt`);
    expect(tokenRes.status).toBe(200);
    expect(await tokenRes.text()).toBe('token-a');

    // Object token retries are canonicalized so key reordering stays idempotent (201).
    const objectState = `callback-obj-${randomUUID()}`;
    expect((await postJson(callbackUrl, { state: objectState, id_token: { a: 1, b: 2 } })).status).toBe(201);
    expect((await postJson(callbackUrl, { state: objectState, id_token: { b: 2, a: 1 } })).status).toBe(201);
    expect((await postJson(callbackUrl, { state: objectState, id_token: { a: 1, b: 3 } })).status).toBe(409);

    // Concurrent identical POSTs both succeed idempotently (201) and conflicting POSTs return [201, 409].
    const raceSameState = `callback-race-same-${randomUUID()}`;
    const [s1, s2] = await Promise.all([
      postJson(callbackUrl, { state: raceSameState, id_token: 'token-a' }),
      postJson(callbackUrl, { state: raceSameState, id_token: 'token-a' }),
    ]);
    expect([s1.status, s2.status]).toEqual([201, 201]);

    const raceState = `callback-race-${randomUUID()}`;
    const [r1, r2] = await Promise.all([
      postJson(callbackUrl, { state: raceState, id_token: 'token-a' }),
      postJson(callbackUrl, { state: raceState, id_token: 'token-b' }),
    ]);
    expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([201, 409]);
  });

  it('rejects malformed, empty, invalid, and oversized bodies on POST /connect/par and POST /connect/callback', async () => {
    const parUrl = `${connectBaseUrl}/connect/par`;
    const callbackUrl = `${connectBaseUrl}/connect/callback`;
    const validState = `validate-relay-${randomUUID()}`;

    const assertRejected = (res: Response, expectedStatus: number): void => {
      expect(res.status).toBe(expectedStatus);
      expect(res.headers.get('cache-control')).toBe('no-store');
    };

    // Malformed JSON and non-object JSON return 400 (never 500).
    for (const raw of ['{not-json', 'null', '[]', '"text"', '42']) {
      assertRejected(await fetch(parUrl, {
        method  : 'POST',
        headers : { 'Content-Type': 'application/json' },
        body    : raw,
      }), 400);
      assertRejected(await fetch(callbackUrl, {
        method  : 'POST',
        headers : { 'Content-Type': 'application/json' },
        body    : raw,
      }), 400);
    }

    // Invalid/empty PAR request payloads return 400.
    for (const badBody of [
      {},
      { request: null },
      { request: '' },
      { request: '   ' },
      { request: {} },
      { request: [] },
      { request: 123 },
      { request: true },
      { request: { request_uri: 'https://example.com/disallowed' } },
      { request: { request_uri: '' } },
      { request: { request_uri: null } },
    ]) {
      assertRejected(await postJson(parUrl, badBody), 400);
    }

    // Invalid/empty callback payloads (JSON and form-urlencoded) return 400.
    for (const badBody of [
      {},
      { state: validState, id_token: '' },
      { state: validState, id_token: '   ' },
      { state: validState, id_token: {} },
      { state: validState, id_token: [] },
      { state: validState, id_token: 42 },
      { state: '', id_token: 'token-ok' },
      { state: '   ', id_token: 'token-ok' },
      { state: 'bad/state with spaces', id_token: 'token-ok' },
    ]) {
      assertRejected(await postJson(callbackUrl, badBody), 400);
    }
    for (const badForm of [
      new URLSearchParams({ state: validState, id_token: '' }),
      new URLSearchParams({ state: validState, id_token: '   ' }),
      new URLSearchParams({ state: '', id_token: 'token-ok' }),
      new URLSearchParams({ state: 'bad/state', id_token: 'token-ok' }),
    ]) {
      assertRejected(await fetch(callbackUrl, {
        method  : 'POST',
        headers : { 'Content-Type': 'application/x-www-form-urlencoded' },
        body    : badForm.toString(),
      }), 400);
    }

    // Missing body on form-urlencoded callback returns 400.
    assertRejected(await fetch(callbackUrl, {
      method  : 'POST',
      headers : { 'Content-Type': 'application/x-www-form-urlencoded' },
    }), 400);

    // Bodies exceeding the 256 KiB relay cap (with or without Content-Length) return 413 with Cache-Control: no-store.
    const oversized = 'x'.repeat(256 * 1024 + 64);
    assertRejected(await postJson(parUrl, { request: oversized }), 413);
    assertRejected(await postJson(callbackUrl, { state: validState, id_token: oversized }), 413);
    assertRejected(await fetch(callbackUrl, {
      method  : 'POST',
      headers : { 'Content-Type': 'application/x-www-form-urlencoded' },
      body    : new URLSearchParams({ state: validState, id_token: oversized }).toString(),
    }), 413);
    const chunkedOversized = new ReadableStream<Uint8Array>({
      start(controller): void {
        const chunk = new Uint8Array(128 * 1024).fill(0x78);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.enqueue(new Uint8Array(64).fill(0x78));
        controller.close();
      },
    });
    assertRejected(await fetch(parUrl, {
      method  : 'POST',
      headers : { 'Content-Type': 'application/json' },
      body    : chunkedOversized,
    }), 413);
  });
});
