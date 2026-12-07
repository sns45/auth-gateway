import { authorizeAdministratorEmail } from './administrator';

/**
 * Which OAuth identities may create an account or start a session.
 *
 * - 'allowed-domains' (default): the verified email's exact domain must appear
 *   in AUTH_ALLOWED_DOMAINS, the same list that decides administrators. An
 *   empty or malformed list admits no one.
 * - 'any-verified-email': any provider verified email may sign in. Intended for
 *   public deployments such as a site's comment or feedback login.
 *
 * Any other value admits no one, so a typo can never open the gate.
 *
 * This decides sign in only. Administrator access stays on
 * authorizeAdministratorEmail and its domain list, so opening sign in never
 * makes an account an administrator.
 */
export type SignInPolicy = 'allowed-domains' | 'any-verified-email';

const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** True for unset or one of the two policies; anything else admits no one. */
export function isKnownSignInPolicy(policy: string | undefined): boolean {
  return policy === undefined || policy === 'allowed-domains' || policy === 'any-verified-email';
}

export function authorizeSignInEmail(
  user: unknown,
  policy: string | undefined,
  allowedDomains: string | undefined,
): boolean {
  const mode = policy ?? 'allowed-domains';
  if (mode === 'allowed-domains') {
    return authorizeAdministratorEmail(user, allowedDomains) !== null;
  }
  if (mode !== 'any-verified-email') return false;
  if (!user || typeof user !== 'object') return false;
  const { email, emailVerified } = user as Record<string, unknown>;
  return (
    emailVerified === true &&
    typeof email === 'string' &&
    email.length <= 254 &&
    EMAIL.test(email)
  );
}
