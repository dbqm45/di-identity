/**
 * The first steps of an organization's administrator (step 5 of docs/plan-administrator-firmy.md), worked out from
 * the organization's state each time the start page opens: no table of its own, nothing to tick off by hand. Only
 * the steps the organization can take now: the AI model waits for gap I3 (step 8)
 * outside SUITE_ORGANIZATION, Slack needs DI Channels on and available.
 */
export interface FirstStepsState {
  org: string;
  /** The organization's people with their product roles in it. */
  people: { id: string; roles: string[] }[];
  /** The applications the organization has on and may use (`onIn` of the console). */
  on: Set<string>;
  domains: string[];
  /** The organization has its own sign-in (OIDC or SAML). */
  provider: boolean;
  /** The organization has a connection to its AI model. */
  model: boolean;
  /** The organization may set up its AI model now (not a second organization while gap I3 is open). */
  modelAllowed: boolean;
  /** Slack as the sidebar's Connected section last read it from DI Channels. */
  slack: 'attention' | 'connected' | 'not_connected' | 'unknown';
}

export interface FirstStep {
  id: 'admin' | 'team' | 'apps' | 'sign-in' | 'model' | 'slack';
  title: string;
  text: string;
  href: string;
  done: boolean;
}

const ADMIN_ROLE = 'di-admin:admin';
const CONSOLE = 'di-admin';
const CHANNELS = 'di-channels';

export function firstSteps(s: FirstStepsState): FirstStep[] {
  const page = (section: string) => `/admin/o/${s.org}/${section}`;
  const admins = s.people.filter((p) => p.roles.includes(ADMIN_ROLE));
  const inApp = (role: string) => {
    const client = role.split(':')[0] ?? '';
    return client !== CONSOLE && s.on.has(client);
  };
  const google = s.provider
    ? ''
    : ' People who sign in with Google can join only once the suite owner has added them to the test users of the suite\'s Google sign-in: send the owner their addresses first.';
  const steps: FirstStep[] = [
    {
      id: 'admin', title: 'Add a second administrator', href: page('invitations'), done: admins.length >= 2,
      text: 'Make an invitation link with di-admin:admin for a colleague, so the organization is never left without an administrator.',
    },
    {
      id: 'team', title: 'Invite your team', href: page('invitations'), done: s.people.some((p) => !p.roles.includes(ADMIN_ROLE)),
      text: `Make an invitation link with the roles each person needs and send it to them; they join when they take it.${google}`,
    },
    {
      id: 'apps', title: 'Choose the applications and give roles', href: page('apps'), done: s.people.some((p) => p.roles.some(inApp)),
      text: 'Turn off what your organization does not use, then give people roles in the rest on the People page.',
    },
  ];
  // Since step 6 the organization adds and confirms its domain itself, so this step is always there.
  steps.push({
    id: 'sign-in', title: 'Sign in with your company\'s accounts', href: page('sign-in'), done: s.provider,
    text: s.domains.length
      ? `Connect your own OIDC or SAML provider: people with an address at ${s.domains.join(', ')} then sign in there.`
      : 'Add your company\'s domain and confirm it with a TXT record in its DNS, then connect your own OIDC or SAML provider.',
  });
  if (s.modelAllowed) {
    steps.push({
      id: 'model', title: 'Connect your AI model', href: page('model'), done: s.model,
      text: 'Give the address of your organization\'s model gateway; the suite\'s applications use it for their AI features.',
    });
  }
  if (s.on.has(CHANNELS)) {
    steps.push({
      id: 'slack', title: 'Connect Slack', href: page('channels'), done: s.slack === 'connected',
      text: 'Install the suite\'s Slack app in your workspace on the Channels page; it needs the admin role of DI Channels (di-channels:admin).',
    });
  }
  return steps;
}
