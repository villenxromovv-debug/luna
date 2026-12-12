import assert from 'node:assert/strict';
import test from 'node:test';
import { signSession } from '../../auth-server/src/lib.js';
import { verifySession } from '../src/session.js';

test('the link server accepts the session issued by the sign-in Worker', async () => {
  const now = Date.now();
  const { token } = await signSession('shared-secret', { sub: 'u1', provider: 'email' }, 3600, now);
  const claims = await verifySession('shared-secret', token, now);
  assert.equal(claims.sub, 'u1');
});

test('a foreign, tampered or expired session is rejected', async () => {
  const now = Date.now();
  const { token } = await signSession('shared-secret', { sub: 'u1' }, 3600, now);
  assert.equal(await verifySession('another-secret', token, now), null);
  assert.equal(await verifySession('shared-secret', `${token.slice(0, -2)}xx`, now), null);
  assert.equal(await verifySession('shared-secret', token, now + 2 * 3600_000), null);
  assert.equal(await verifySession('shared-secret', '', now), null);
  assert.equal(await verifySession('', token, now), null);
});
