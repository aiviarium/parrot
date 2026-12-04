/**
 * Everything that differs between the documentation sites of the organisation.
 *
 * The values below describe Parrot. The rest of the site follows
 * aiviarium/docs-base.
 */

export interface NavLink {
  text: string;
  url: string;
  /** Opens outside the site. Links that start with http are external anyway. */
  external?: boolean;
}

export interface Feature {
  title: string;
  description: string;
  url?: string;
}

/** One image in a dark and a light version, as paths under public/. */
export interface Themed {
  dark: string;
  light: string;
}

export interface DocsConfig {
  /** The name in title case, as it appears in prose: "Parrot". */
  name: string;
  /** The lowercase name used in URLs, packages and commands: "parrot". */
  slug: string;
  /** One sentence, shown under the wordmark and in the page metadata. */
  description: string;
  /** The area after "Aiviarium /" in the small label above the wordmark. */
  area: string;
  /** The project colour. `light` is the darker tone that passes 4.5:1 on white. */
  colour: Themed;
  /** The repository, linked from the header and the "Edit on GitHub" links. */
  repo: string;
  /** The folder of the docs inside the repository, for "Edit on GitHub". */
  repoDocsPath: string;
  /**
   * The badge beside the name in the header, such as the version. Drawn like the
   * organisation's badges: the label on a dark field, the value on the project
   * colour. Leave it out to hide it.
   */
  chip?: { label: string; value: string };
  /**
   * Badges from the organisation's badge endpoint, shown on the landing page and
   * in the README.
   */
  badges: {
    /** The badge endpoint. */
    host: string;
    /** The file name of a GitHub Actions workflow, for a CI badge. */
    ci?: string;
    /** Show the latest GitHub release. */
    release?: boolean;
  };
  install: {
    label: string;
    command: string;
  };
  /** The two buttons under the description. The first one is outlined in the project colour. */
  actions: [NavLink, NavLink];
  assets: {
    /** The detailed icon, shown at 128 px on the landing page. */
    icon: Themed;
    /** The `-icon` file, drawn for 24 to 48 px, used in the header lockup. */
    navIcon: Themed;
    /** The `-16` file, drawn on the pixel grid for 16 px: the favicon. */
    favicon: Themed;
    /** The faceted wordmark, for word sizes of 24 px and above. */
    wordmark: Themed;
    /** The plain wordmark in `currentColor` (`-mono`), for the 18 px header lockup. */
    wordmarkSolid: string;
  };
  /** Links in the header, after the name. */
  nav: NavLink[];
  /** Cards on the landing page. Leave the list empty to hide them. */
  features: Feature[];
}

const config: DocsConfig = {
  name: 'Parrot',
  slug: 'parrot',
  description: 'Coding agents as Sparrow services: one interface for every agent CLI on every machine.',
  area: 'Coding agents',
  colour: { dark: '#FF6369', light: '#D1343B' },
  repo: 'https://github.com/aiviarium/parrot',
  repoDocsPath: 'docs',
  badges: {
    host: 'https://aiviarium-badges.helight.workers.dev',
    ci: 'ci.yml',
  },
  install: {
    label: 'Clone with its submodules',
    command: 'git clone --recurse-submodules https://github.com/aiviarium/parrot',
  },
  actions: [
    { text: 'Get started', url: '/docs/quick-start' },
    { text: 'The interface', url: '/docs/reference/interface' },
  ],
  assets: {
    icon: { dark: '/brand/parrot.svg', light: '/brand/parrot-light.svg' },
    navIcon: { dark: '/brand/parrot-icon.svg', light: '/brand/parrot-icon-light.svg' },
    favicon: { dark: '/brand/parrot-16.svg', light: '/brand/parrot-16-light.svg' },
    wordmark: {
      dark: '/brand/parrot-wordmark.svg',
      light: '/brand/parrot-wordmark-light.svg',
    },
    wordmarkSolid: '/brand/parrot-wordmark-mono.svg',
  },
  nav: [
    { text: 'Guide', url: '/docs' },
    { text: 'Interface', url: '/docs/reference/interface' },
    { text: 'Providers', url: '/docs/providers' },
  ],
  features: [
    {
      title: 'Every agent, one model',
      description:
        'Messages, reasoning, tool calls, commands, file changes, plans and approvals in the same items, whichever CLI produced them.',
      url: '/docs/items',
    },
    {
      title: 'A Sparrow interface',
      description:
        'Each machine serves one facet implementing parrot.agents. Clients find them all on the hub by its hash.',
      url: '/docs/concepts',
    },
    {
      title: 'Programmatic modes first',
      description:
        "Parrot speaks each CLI's own protocol and reads its transcripts, so sessions started elsewhere can be attached.",
      url: '/docs/providers',
    },
    {
      title: 'Streams that resume',
      description:
        'Every change has a sequence number. A client that reconnects gets only what it missed.',
      url: '/docs/items#watching-a-session',
    },
    {
      title: 'An API that grows',
      description:
        'Clients depend on a small versioned package, and a newer service never breaks them.',
      url: '/docs/reference/api',
    },
    {
      title: 'Part of the Aiviarium stack',
      description:
        'Parrot runs the agents, Sparrow carries the calls, Rookery provisions the machines and Crow draws the app.',
      url: '/docs#how-it-fits-together',
    },
  ],
};

export default config;
