import { Resolver } from 'node:dns/promises';

/**
 * An organization's domain from the console (step 6 of docs/plan-administrator-firmy.md, D4). A domain sends
 * everybody with an address there to the organization's own sign-in, so it reaches Keycloak only once the
 * organization proves it controls the domain's DNS: a TXT record `_di-suite.<domain>` with the value
 * `di-suite-domain=<token>` the console gave it. The token is no secret (it is published in DNS), but it is the
 * organization's own and random, so no other organization can make it appear.
 */
export const TXT_NAME = (domain: string): string => `_di-suite.${domain}`;
export const txtValue = (token: string): string => `di-suite-domain=${token}`;

/** At most this many domains wait for their record in one organization. */
export const PENDING_MAX = 10;

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** The domain in its stored form (lowercase, no trailing dot), or null when it is not a host name of 2 labels or more. */
export function normalDomain(raw: string): string | null {
  const d = raw.trim().toLowerCase().replace(/\.$/, '');
  if (d.length > 253) return null;
  const labels = d.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return null;
  const tld = labels.at(-1)!;
  // The top level is letters (or an IDN in punycode): never an IP address.
  if (!/^[a-z]{2,63}$/.test(tld) && !/^xn--[a-z0-9-]{1,59}$/.test(tld)) return null;
  return d;
}

/** Whether any TXT record (its pieces joined, as DNS splits long ones) is exactly the value for `token`. */
export function txtMatches(records: string[][], token: string): boolean {
  return records.some((pieces) => pieces.join('') === txtValue(token));
}

export type TxtResolver = (name: string) => Promise<string[][]>;

/** The TXT records of a name; no record is an empty list, a DNS that does not answer an error. */
export async function lookupTxt(resolve: TxtResolver, name: string): Promise<string[][]> {
  try {
    return await resolve(name);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'ENOTFOUND' || code === 'ENODATA' || code === 'NXDOMAIN') return [];
    throw err;
  }
}

/** The system's resolver, with a short timeout: a Check waits a few seconds at most. */
export function systemTxtResolver(): TxtResolver {
  const resolver = new Resolver({ timeout: 3000, tries: 2 });
  return (name) => resolver.resolveTxt(name);
}
