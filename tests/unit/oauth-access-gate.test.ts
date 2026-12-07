import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createAuth } from '@/auth';
import { createSqliteD1 } from '../helpers/sqlite-d1';

const policy = 'prcpnt.com,lattiq.com';
const origin = 'https://platform.example.com';
const user = (email: string, emailVerified = true) => ({ email, emailVerified, name: 'Person' });

let db: ReturnType<typeof createSqliteD1>;
let env: any;

beforeEach(() => {
  db = createSqliteD1(readFileSync(new URL('../../migrations/0001_better_auth.sql', import.meta.url), 'utf8'));
  env = {
    AUTH_DB: db,
    AUTH_STORE: { get: async () => null, put: async () => {}, delete: async () => {} },
    NODE_ENV: 'production', OAUTH_BASE_URL: origin, ALLOWED_ORIGINS: origin,
    AUTH_ALLOWED_DOMAINS: policy,
    BETTER_AUTH_SECRET: 'test-secret-that-is-at-least-32-characters-long',
    GOOGLE_CLIENT_ID: 'test-client-id', GOOGLE_CLIENT_SECRET: 'test-client-secret',
  };
});

afterEach(() => db.close());

async function validate(email: string, emailVerified = true) {
  const hook = createAuth(env).options.user?.validateUserInfo;
  expect(hook).toBeDefined();
  return hook!({ user: user(email, emailVerified), source: { action: 'create-user', method: 'oauth', oauth: { providerId: 'google' } } }, {} as any);
}

function counts() {
  return {
    users: db.raw.prepare('SELECT COUNT(*) AS count FROM user').get().count,
    sessions: db.raw.prepare('SELECT COUNT(*) AS count FROM session').get().count,
  };
}

describe('OAuth account access gate', () => {
  test.each(['person@prcpnt.com', 'person@lattiq.com'])('allows %s before persistence', async email => {
    expect(await validate(email)).toBeUndefined();
    expect(counts()).toEqual({ users: 0, sessions: 0 });
  });

  test('refuses a disallowed domain with a client safe access error and writes no rows', async () => {
    expect(await validate('person@elsewhere.com')).toEqual({
      error: 'access_denied',
      errorDescription: 'This account does not have access to this platform',
    });
    expect(counts()).toEqual({ users: 0, sessions: 0 });
  });

  test.each([undefined, '', 'prcpnt.com,', '*.prcpnt.com', 'prcpnt.com,https://lattiq.com'])('empty or malformed policy denies everyone: %s', async allowedDomains => {
    env.AUTH_ALLOWED_DOMAINS = allowedDomains;
    expect(await validate('person@prcpnt.com')).toMatchObject({ error: 'access_denied' });
    expect(counts()).toEqual({ users: 0, sessions: 0 });
  });

  test('unverified provider identity is denied by the same policy', async () => {
    expect(await validate('person@prcpnt.com', false)).toMatchObject({ error: 'access_denied' });
    expect(counts()).toEqual({ users: 0, sessions: 0 });
  });
});

describe('open sign in policy (AUTH_SIGNIN_POLICY=any-verified-email)', () => {
  beforeEach(() => {
    env.AUTH_SIGNIN_POLICY = 'any-verified-email';
    env.AUTH_ALLOWED_DOMAINS = undefined;
  });

  test.each(['visitor@gmail.com', 'person@prcpnt.com', 'someone@example.org'])('admits verified %s with no domain list', async email => {
    expect(await validate(email)).toBeUndefined();
    expect(counts()).toEqual({ users: 0, sessions: 0 });
  });

  test('still denies an unverified provider identity', async () => {
    expect(await validate('visitor@gmail.com', false)).toMatchObject({ error: 'access_denied' });
  });

  test.each(['any', 'ANY-VERIFIED-EMAIL', 'any-verified-email ', 'open', ''])('an unknown policy value %j denies everyone', async policy => {
    env.AUTH_SIGNIN_POLICY = policy;
    env.AUTH_ALLOWED_DOMAINS = 'prcpnt.com';
    expect(await validate('person@prcpnt.com')).toMatchObject({ error: 'access_denied' });
  });

  test('the explicit default keeps the domain list behaviour', async () => {
    env.AUTH_SIGNIN_POLICY = 'allowed-domains';
    env.AUTH_ALLOWED_DOMAINS = policy;
    expect(await validate('person@prcpnt.com')).toBeUndefined();
    expect(await validate('visitor@gmail.com')).toMatchObject({ error: 'access_denied' });
  });
});

describe('unknown sign in policy diagnostics', () => {
  test.each(['', 'any', 'any-verified-email '])('warns once per refusal for %j', async value => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    env.AUTH_SIGNIN_POLICY = value;
    expect(await validate('person@prcpnt.com')).toMatchObject({ error: 'access_denied' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[SIGNIN] AUTH_SIGNIN_POLICY='));
    warn.mockRestore();
  });

  test.each([undefined, 'allowed-domains', 'any-verified-email'])('stays quiet for %j', async value => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    env.AUTH_SIGNIN_POLICY = value;
    await validate('person@prcpnt.com');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
