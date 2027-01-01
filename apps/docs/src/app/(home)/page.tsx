import { highlight } from 'fumadocs-core/highlight';
import { AlertTriangle, ArrowRight, ArrowUpRight } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import type { ComponentPropsWithoutRef } from 'react';
import { EnboxMark } from '@/components/enbox-mark';
import { CodePanel, type CodeTab } from '@/components/home/code-panel';
import { CopyButton } from '@/components/home/copy-button';
import { EcosystemDiagram } from '@/components/home/ecosystem-diagram';
import { InstallTabs } from '@/components/home/install-tabs';
import { PlatformStatus } from '@/components/home/platform-status';
import { RotatingAudience } from '@/components/home/rotating-audience';
import { SITE_ALTERNATE_TYPES } from '@/lib/metadata';

export const metadata: Metadata = {
  title: {
    absolute: 'Enbox — Personal data storage for web apps',
  },
  description:
    'An open-source ecosystem built on Decentralized Web Nodes and DIDs. Users keep a personal data store and grant apps scoped permission to read and write.',
  alternates: {
    canonical: '/',
    types: SITE_ALTERNATE_TYPES,
  },
  openGraph: {
    type: 'website',
    url: 'https://enbox.id',
    siteName: 'Enbox',
    title: 'Enbox — Personal data storage for web apps',
    description:
      'Open-source Decentralized Web Nodes, DIDs, and typed modules. Start on the free dev DWN or host your own.',
    images: ['/og/home/image.png'],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Enbox — Personal data storage for web apps',
    description:
      'Open-source Decentralized Web Nodes, DIDs, and typed modules. Start on the free dev DWN or host your own.',
    images: ['/og/home/image.png'],
  },
};

const DEV_DWN_URL = 'https://dev.dwn.enbox.id';

const SELF_HOST_COMMAND = `git clone https://github.com/enboxorg/enbox.git
cd enbox/packages/dwn-server
docker compose up -d --build`;

const BROWSER_EXAMPLE_TABS: readonly CodeTab[] = [
  {
    id: 'app',
    filename: 'src/main.ts',
    code: `import {
  createApplication,
  defineModule,
  defineStore,
  prepareBrowser,
  recordCodecs,
} from '@enbox/browser';

const NotesModule = defineModule({
  definition: {
    module: 'https://notes.example/v1',
    published: false,
    types: {
      note: {
        schema: 'https://notes.example/schemas/note/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
    },
    structure: { note: {} },
  } as const,
  codecs: { note: recordCodecs.json<{ title: string; body: string }>() },
});

const NotesStore = defineStore({
  modules: { notes: NotesModule },
  create: ({ modules }) => ({
    // Live, WebSocket-backed collection synced with the user's DWN
    notes: modules.notes.collection('note', { pagination: { limit: 50 } }),
  }),
});

// 1. Wait for the app's service worker to control the page before starting Enbox
await prepareBrowser('/sw.js', { registrationOptions: { type: 'module' } });

// 2. Keep one application runtime for the page lifetime
const app = createApplication({
  stores: { notes: NotesStore },
  wallet: { appName: 'Notes' },
  connection: { monitor: { autoRefresh: {} } },
});

await app.initialize();

// 3. Connect from a button click handler, then write locally and read live synced records
async function onConnectClick() {
  const snapshot = await app.connection.connect();
  if (snapshot.phase !== 'connected') return;

  const { notes } = app.store(NotesStore);
  await notes.create.run({ title: 'First note', body: 'Stored in my DWN.' });
  const { records } = await notes.ready();
  console.log(records.map(({ value }) => value.title));
}`,
  },
  {
    id: 'sw',
    filename: 'src/sw.ts',
    code: `/// <reference lib="webworker" />
import { activatePolyfills } from '@enbox/browser';

// Intercept Decentralized Resource Locators (DRLs) for <img>, <video>, and fetch().
// Scaffold with \`bun create @enbox/dapp@latest\` or see Manual browser setup to also
// cache your production app shell for offline startup.
activatePolyfills();`,
  },
];

const CORE_IDEAS = [
  {
    title: 'Personal data nodes (DWNs)',
    body: 'A Decentralized Web Node stores records and relays messages for a user, encrypting payloads end-to-end for module types marked encryptionRequired. Apps write to a local replica first so they work offline, then sync over HTTP and WebSockets. Users can self-host or change providers later by updating their DID.',
  },
  {
    title: 'Portable identity and scoped grants',
    body: "Users hold cryptographic keys (did:dht, did:jwk, did:web) in a wallet instead of making an account on every site. Apps request access only to the record types they need. Revoking a grant stops an app's future access through your DWN. It can't take back data the app already read, and for encrypted scopes the app may still be able to decrypt encrypted copies it obtains later.",
  },
  {
    title: 'Shared data modules',
    body: 'Apps define record schemas, nesting, encryption rules, and access policies as open modules. Two apps that understand the same module can read and write the same user records without a custom API integration between them.',
  },
  {
    title: 'Open wire specifications',
    body: 'Enbox implements open specs for DWN storage, HTTP and WebSocket transport, sync, and wallet connection. Any developer can build a compatible client, wallet, or server in TypeScript, Rust, Go, or another language.',
  },
] as const;

const CODE_REPOS = [
  {
    name: 'enboxorg/enbox',
    href: 'https://github.com/enboxorg/enbox',
    description:
      'TypeScript monorepo: @enbox/browser, @enbox/api, @enbox/auth, @enbox/agent, @enbox/dwn-sdk-js, @enbox/dwn-server, and CLI.',
  },
  {
    name: 'enboxorg/enbox-react',
    href: 'https://github.com/enboxorg/enbox-react',
    description: 'React provider and hooks for wallet connections and live observed records.',
  },
  {
    name: 'enboxorg/web-wallet',
    href: 'https://github.com/enboxorg/web-wallet',
    description: 'Open-source Enbox web wallet for DID profiles, passkeys, and delegated app grants.',
  },
  {
    name: 'enboxorg/dapp-demo',
    href: 'https://github.com/enboxorg/dapp-demo',
    description: 'Live Tasks demo app deployed at demo-dapp.enbox.id.',
  },
  {
    name: 'enboxorg/enbox-rust-core',
    href: 'https://github.com/enboxorg/enbox-rust-core',
    description: 'Native Rust DWN engine, sync engine, and vault bindings.',
  },
  {
    name: 'github.com/enboxorg',
    href: 'https://github.com/enboxorg',
    description: 'All public repositories, including CRDT sync, shared contexts, and wire specs.',
  },
] as const;

const DOCS_AND_SPECS = [
  {
    name: 'Developer documentation',
    href: '/docs',
    external: false,
    description: 'Browser dapp guide, authentication, self-hosting, and package reference.',
  },
  {
    name: '5-Minute Quickstart',
    href: '/docs/quickstart',
    external: false,
    description: 'Scaffold a working Tasks app with wallet auth, encrypted records, and live sync.',
  },
  {
    name: 'Enbox DWN Specification',
    href: 'https://dwn-spec.enbox.id',
    external: true,
    description:
      'Enbox DWN core specification (ModulesConfigure, record authorization, and encryption), building on DIF DWN.',
  },
  {
    name: 'DWN Transport Specification',
    href: 'https://dwn-transport-spec.enbox.id',
    external: true,
    description: 'HTTP, WebSocket, JSON-RPC wire format, and tenant registration.',
  },
  {
    name: 'DWN Sync Specification',
    href: 'https://dwn-sync-spec.enbox.id',
    external: true,
    description: 'Multi-remote replication, resumable cursors, and dependency repair.',
  },
  {
    name: 'Enbox Connect Specification',
    href: 'https://connect-spec.enbox.id',
    external: true,
    description: 'Wallet-to-app connection handshake and delegated DID permission grants.',
  },
] as const;

function GitHubIcon({ className }: Readonly<{ className?: string }>) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}

function HighlightedPre({ children, ...props }: Readonly<ComponentPropsWithoutRef<'pre'>>) {
  return (
    <pre {...props} className="m-0 font-mono text-[13px] leading-[1.65] bg-transparent">
      {children}
    </pre>
  );
}

export default async function HomePage() {
  const highlightedTabs: CodeTab[] = await Promise.all(
    BROWSER_EXAMPLE_TABS.map(async (tab) => ({
      ...tab,
      highlighted: await highlight(tab.code.trimEnd(), {
        lang: 'ts',
        themes: {
          light: 'github-light-high-contrast',
          dark: 'github-dark-high-contrast',
        },
        components: { pre: HighlightedPre },
      }),
    })),
  );

  return (
    <div className="flex-1 bg-[var(--enbox-bg)] text-[var(--enbox-text-primary)]">
      <div className="mx-auto w-full max-w-[980px] lg:border-x lg:border-[var(--enbox-border-subtle)]">
        {/* ---- Hero ---- */}
        <section className="relative overflow-hidden px-5 sm:px-10 pt-14 pb-14 sm:pt-20 sm:pb-16">
          <div aria-hidden="true" className="enbox-hero-grid pointer-events-none absolute inset-0" />

          <div className="relative max-w-[680px]">
            <p className="inline-block font-mono text-[11px] px-2.5 py-0.5 rounded-full border border-[var(--enbox-border-default)] bg-[var(--enbox-surface-1)] text-[var(--enbox-text-secondary)] mb-6">
              Research preview · Apache-2.0
            </p>

            <h1 className="text-[clamp(2.1rem,5.2vw,3.6rem)] font-bold tracking-[-0.032em] leading-[1.12] text-[var(--enbox-ink-strong)] mb-5">
              <span className="block">Personal data storage</span>
              <span className="block whitespace-nowrap">
                {'for '}
                <RotatingAudience />
              </span>
            </h1>

            <p className="text-[16px] sm:text-[17.5px] leading-[1.6] text-[var(--enbox-text-secondary)] max-w-[58ch] mb-8">
              Enbox is an open-source ecosystem built on Decentralized Web Nodes (DWNs) and DIDs.
              Instead of every app keeping user data in its own database, people run or pick a
              personal data store and grant apps scoped permission to use it.
            </p>

            <div className="flex flex-wrap items-center gap-3 mb-8">
              <Link
                href="/docs"
                className="enbox-btn-primary inline-flex items-center gap-2 rounded-lg px-5 py-2.5 text-sm font-medium no-underline"
              >
                Developer Docs
                <ArrowRight className="w-4 h-4" aria-hidden="true" />
              </Link>
              <a
                href="https://demo-dapp.enbox.id"
                target="_blank"
                rel="noopener noreferrer"
                className="enbox-btn-secondary inline-flex items-center gap-2 rounded-lg px-5 py-2.5 text-sm font-medium no-underline"
              >
                Try live demo
                <ArrowUpRight className="w-4 h-4" aria-hidden="true" />
              </a>
              <a
                href="https://github.com/enboxorg/enbox"
                target="_blank"
                rel="noopener noreferrer"
                className="enbox-btn-secondary inline-flex items-center gap-2 rounded-lg px-5 py-2.5 text-sm font-medium no-underline"
              >
                <GitHubIcon className="w-4 h-4" />
                GitHub
              </a>
              <a
                href="#dev-dwn"
                className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2.5 text-sm font-mono text-[var(--enbox-text-secondary)] hover:text-[var(--enbox-ink-strong)] transition-colors no-underline"
              >
                Free Dev DWN
                <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
              </a>
            </div>

            <InstallTabs />
          </div>
        </section>

        {/* ---- Concise research preview note ---- */}
        <div className="border-y border-[var(--enbox-border-subtle)] bg-[var(--enbox-callout-bg)] px-5 sm:px-10 py-3.5">
          <p className="m-0 flex items-start gap-2.5 text-[13.5px] leading-[1.6] text-[var(--enbox-text-secondary)]">
            <AlertTriangle
              className="w-4 h-4 mt-0.5 shrink-0 text-[var(--enbox-ink-strong)]"
              aria-hidden="true"
            />
            <span>
              <strong className="font-semibold text-[var(--enbox-text-primary)]">
                Research preview:
              </strong>{' '}
              Unaudited and under active development. APIs may break, and data on the hosted dev DWN
              may be wiped. Do not store sensitive or irreplaceable data yet.{' '}
              <a
                href="#status"
                className="font-mono text-[12.5px] text-[var(--enbox-text-primary)] underline decoration-[var(--enbox-border-strong)] underline-offset-4 hover:text-[var(--enbox-ink-strong)] whitespace-nowrap"
              >
                Platform status
              </a>
            </span>
          </p>
        </div>

        {/* ---- How it works ---- */}
        <section id="how-it-works" className="scroll-mt-16 px-5 sm:px-10 py-14 sm:py-18">
          <div className="mb-8 max-w-[62ch]">
            <p className="font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--enbox-text-tertiary)] mb-2.5">
              How it works
            </p>
            <h2 className="text-[clamp(1.5rem,3vw,2rem)] font-semibold tracking-[-0.025em] leading-[1.18] text-[var(--enbox-ink-strong)] mb-3">
              Move the database out of the app.
            </h2>
            <p className="text-[15.5px] leading-[1.65] text-[var(--enbox-text-secondary)] m-0">
              Instead of every site running its own backend and trapping user records behind a
              login, Enbox separates identity, storage, and data schemas into open layers.
            </p>
          </div>

          <div className="mb-8">
            <EcosystemDiagram />
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-px rounded-xl overflow-hidden border border-[var(--enbox-border-default)] bg-[var(--enbox-border-subtle)]">
            {CORE_IDEAS.map((idea) => (
              <div key={idea.title} className="bg-[var(--enbox-surface-1)] p-6">
                <h3 className="text-[15.5px] font-semibold tracking-[-0.015em] text-[var(--enbox-ink-strong)] mb-2">
                  {idea.title}
                </h3>
                <p className="text-[14.5px] leading-[1.65] text-[var(--enbox-text-secondary)] m-0">
                  {idea.body}
                </p>
              </div>
            ))}
          </div>
        </section>

        {/* ---- Free Dev DWN & Self-Hosting ---- */}
        <section
          id="dev-dwn"
          className="scroll-mt-16 border-t border-[var(--enbox-border-subtle)] px-5 sm:px-10 py-14 sm:py-18"
        >
          <div className="mb-8 max-w-[62ch]">
            <p className="font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--enbox-text-tertiary)] mb-2.5">
              Infrastructure
            </p>
            <h2 className="text-[clamp(1.5rem,3vw,2rem)] font-semibold tracking-[-0.025em] leading-[1.18] text-[var(--enbox-ink-strong)] mb-3">
              Start on the free dev DWN, or host your own.
            </h2>
            <p className="text-[15.5px] leading-[1.65] text-[var(--enbox-text-secondary)] m-0">
              Use our public test node while prototyping (no server setup required), then switch to
              your own{' '}
              <code className="font-mono text-[14px] text-[var(--enbox-text-primary)]">
                @enbox/dwn-server
              </code>{' '}
              whenever you need persistence or control.
            </p>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Free Dev DWN */}
            <div className="enbox-surface-card rounded-xl p-6 flex flex-col justify-between gap-5">
              <div>
                <div className="flex items-center justify-between gap-2 mb-4">
                  <span className="font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--enbox-text-tertiary)]">
                    Public Dev DWN
                  </span>
                  <span className="font-mono text-[11px] px-2 py-0.5 rounded border border-[var(--enbox-border-default)] text-[var(--enbox-text-secondary)]">
                    Free · No invite
                  </span>
                </div>

                <div className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-lg border border-[var(--enbox-border-strong)] bg-[var(--enbox-bg)] font-mono text-[13.5px] mb-4">
                  <span className="truncate text-[var(--enbox-ink-strong)]">{DEV_DWN_URL}</span>
                  <CopyButton text={DEV_DWN_URL} />
                </div>

                <p className="text-[14.5px] leading-[1.65] text-[var(--enbox-text-secondary)] mb-5">
                  {'Hosted by Enbox for development and testing. Open registration ('}
                  <code className="font-mono text-[13px] text-[var(--enbox-text-primary)]">
                    provider-auth-v0
                  </code>
                  {'), HTTP and WebSockets, up to ~95 MB per record, and already configured as the SDK default. '}
                  <a
                    href={`${DEV_DWN_URL}/info`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-mono text-[13px] text-[var(--enbox-text-primary)] underline decoration-[var(--enbox-border-strong)] underline-offset-4 hover:text-[var(--enbox-ink-strong)]"
                  >
                    GET /info
                  </a>
                </p>
              </div>

              <div className="rounded-lg border border-[var(--enbox-border-strong)] border-l-2 border-l-[var(--enbox-ink-strong)] bg-[var(--enbox-callout-bg)] p-4">
                <p className="text-[13px] leading-[1.6] text-[var(--enbox-text-secondary)] m-0">
                  <strong className="block font-semibold text-[var(--enbox-ink-strong)] mb-1">
                    Data may be wiped without notice
                  </strong>
                  <code className="font-mono text-[12px] text-[var(--enbox-text-primary)]">
                    dev.dwn.enbox.id
                  </code>{' '}
                  is reset during protocol and server updates. Keep real or irreplaceable records on
                  a self-hosted node.
                </p>
              </div>
            </div>

            {/* Self-hosting */}
            <div className="enbox-surface-card rounded-xl p-6 flex flex-col justify-between gap-5">
              <div>
                <div className="flex items-center justify-between gap-2 mb-4">
                  <span className="font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--enbox-text-tertiary)]">
                    Self-Host
                  </span>
                  <span className="font-mono text-[11px] px-2 py-0.5 rounded border border-[var(--enbox-border-default)] text-[var(--enbox-text-secondary)]">
                    @enbox/dwn-server
                  </span>
                </div>

                <p className="text-[14.5px] leading-[1.65] text-[var(--enbox-text-secondary)] mb-4">
                  Run your own multi-tenant DWN with Docker or Bun (LevelDB, SQLite, PostgreSQL, or
                  MySQL) with built-in WebSocket sync, quotas, and rate limits. Advertise its HTTPS
                  URL in your DID document so clients discover it automatically.
                </p>

                <div className="rounded-lg border border-[var(--enbox-border-default)] bg-[var(--enbox-bg)] overflow-hidden mb-3">
                  <div className="flex items-center justify-between px-3.5 py-2 border-b border-[var(--enbox-border-subtle)] bg-[var(--enbox-surface-2)]">
                    <span className="font-mono text-[11px] text-[var(--enbox-text-tertiary)]">
                      Docker Compose (local dev)
                    </span>
                    <CopyButton text={SELF_HOST_COMMAND} />
                  </div>
                  {/* biome-ignore lint/a11y/useSemanticElements: <pre> keeps preformatted semantics while exposing a labelled scrollable region */}
                  <pre // NOSONAR: S6819 — <pre> keeps preformatted semantics while exposing a labelled scrollable region
                    // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable code block needs keyboard focus (WCAG 2.1.1)
                    tabIndex={0} // NOSONAR: S6845 — scrollable code block needs keyboard focus (WCAG 2.1.1)
                    role="region"
                    aria-label="Docker Compose commands"
                    className="m-0 p-3.5 font-mono text-[12.5px] leading-[1.65] text-[var(--enbox-text-primary)] overflow-x-auto focus-visible:outline-2 focus-visible:outline-[var(--enbox-ink-strong)] focus-visible:-outline-offset-2"
                  >
                    <code>{SELF_HOST_COMMAND}</code>
                  </pre>
                </div>

                <p className="text-[12.5px] leading-[1.6] text-[var(--enbox-text-tertiary)] m-0">
                  {'Ships with local dev defaults ('}
                  <code className="font-mono text-[12px] text-[var(--enbox-text-secondary)]">
                    localhost:3000
                  </code>
                  {', '}
                  <code className="font-mono text-[12px] text-[var(--enbox-text-secondary)]">
                    dev-admin-token
                  </code>
                  {'). Override secrets, '}
                  <code className="font-mono text-[12px] text-[var(--enbox-text-secondary)]">
                    DWN_BASE_URL
                  </code>
                  {', and TLS before exposing publicly.'}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-5">
                <Link
                  href="/docs/guides/hosting"
                  className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--enbox-ink-strong)] hover:opacity-80 transition-opacity no-underline"
                >
                  Hosting guide
                  <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                </Link>
                <Link
                  href="/docs/packages/dwn-server"
                  className="inline-flex items-center gap-1.5 text-sm text-[var(--enbox-text-secondary)] hover:text-[var(--enbox-ink-strong)] transition-colors no-underline"
                >
                  Server reference
                  <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                </Link>
              </div>
            </div>
          </div>
        </section>

        {/* ---- Quick look: Worker-first + WebSocket-first browser SDK ---- */}
        <section
          id="sdk"
          className="scroll-mt-16 border-t border-[var(--enbox-border-subtle)] px-5 sm:px-10 py-14 sm:py-18"
        >
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 mb-6">
            <div className="max-w-[58ch]">
              <p className="font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--enbox-text-tertiary)] mb-2.5">
                Browser SDK
              </p>
              <h2 className="text-[clamp(1.5rem,3vw,2rem)] font-semibold tracking-[-0.025em] leading-[1.18] text-[var(--enbox-ink-strong)] mb-3">
                Worker-first offline shell, live WebSocket sync.
              </h2>
              <p className="text-[15.5px] leading-[1.65] text-[var(--enbox-text-secondary)] m-0">
                Browser apps ship two entry points: a service worker for DWeb fetches and offline
                caching, and a single page-owned runtime for sessions, a local IndexedDB replica,
                and live record collections.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-4 shrink-0">
              <Link
                href="/docs/guides/browser-dapp"
                className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--enbox-ink-strong)] hover:opacity-80 transition-opacity no-underline"
              >
                Browser dapp guide
                <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
              </Link>
              <Link
                href="/docs/packages/api"
                className="inline-flex items-center gap-1.5 text-sm text-[var(--enbox-text-secondary)] hover:text-[var(--enbox-ink-strong)] transition-colors no-underline"
              >
                API reference
                <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
              </Link>
            </div>
          </div>

          <CodePanel tabs={highlightedTabs} />
        </section>

        {/* ---- Platform status ---- */}
        <section
          id="status"
          className="scroll-mt-16 border-t border-[var(--enbox-border-subtle)] px-5 sm:px-10 py-14 sm:py-18"
        >
          <div className="mb-8 max-w-[62ch]">
            <p className="font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--enbox-text-tertiary)] mb-2.5">
              Status
            </p>
            <h2 className="text-[clamp(1.5rem,3vw,2rem)] font-semibold tracking-[-0.025em] leading-[1.18] text-[var(--enbox-ink-strong)] mb-3">
              Platform status
            </h2>
            <p className="text-[15.5px] leading-[1.65] text-[var(--enbox-text-secondary)] m-0">
              Core storage, identity, encryption, and SDK packages are implemented and published in
              preview. Remaining work covers next-generation sync, group cryptography, native
              runtimes, and planned security audits.
            </p>
          </div>

          <PlatformStatus />
        </section>

        {/* ---- Open source ---- */}
        <section
          id="ecosystem"
          className="scroll-mt-16 border-t border-[var(--enbox-border-subtle)] px-5 sm:px-10 py-14 sm:py-18"
        >
          <div className="mb-8 max-w-[62ch]">
            <p className="font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--enbox-text-tertiary)] mb-2.5">
              Open source
            </p>
            <h2 className="text-[clamp(1.5rem,3vw,2rem)] font-semibold tracking-[-0.025em] leading-[1.18] text-[var(--enbox-ink-strong)] mb-3">
              Repositories and specifications
            </h2>
            <p className="text-[15.5px] leading-[1.65] text-[var(--enbox-text-secondary)] m-0">
              Core SDKs and the DWN server are Apache-2.0 licensed, alongside open wire
              specifications on GitHub.
            </p>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="enbox-surface-card rounded-xl overflow-hidden">
              <div className="px-5 py-3 border-b border-[var(--enbox-border-subtle)] bg-[var(--enbox-surface-2)]">
                <span className="font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--enbox-text-tertiary)]">
                  Core Repositories
                </span>
              </div>
              <ul className="m-0 p-0 list-none divide-y divide-[var(--enbox-border-subtle)]">
                {CODE_REPOS.map((repo) => (
                  <li key={repo.name}>
                    <a
                      href={repo.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="enbox-repo-row flex items-start justify-between gap-4 px-5 py-3.5 no-underline"
                    >
                      <div className="min-w-0">
                        <div className="font-mono text-[13.5px] font-medium text-[var(--enbox-ink-strong)] mb-0.5">
                          {repo.name}
                        </div>
                        <p className="text-[13.5px] leading-[1.55] text-[var(--enbox-text-secondary)] m-0">
                          {repo.description}
                        </p>
                      </div>
                      <ArrowUpRight
                        className="w-4 h-4 mt-0.5 shrink-0 text-[var(--enbox-text-tertiary)]"
                        aria-hidden="true"
                      />
                    </a>
                  </li>
                ))}
              </ul>
            </div>

            <div className="enbox-surface-card rounded-xl overflow-hidden">
              <div className="px-5 py-3 border-b border-[var(--enbox-border-subtle)] bg-[var(--enbox-surface-2)]">
                <span className="font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--enbox-text-tertiary)]">
                  Docs &amp; Specifications
                </span>
              </div>
              <ul className="m-0 p-0 list-none divide-y divide-[var(--enbox-border-subtle)]">
                {DOCS_AND_SPECS.map((item) => {
                  const content = (
                    <>
                      <div className="min-w-0">
                        <div className="font-mono text-[13.5px] font-medium text-[var(--enbox-ink-strong)] mb-0.5">
                          {item.name}
                        </div>
                        <p className="text-[13.5px] leading-[1.55] text-[var(--enbox-text-secondary)] m-0">
                          {item.description}
                        </p>
                      </div>
                      {item.external ? (
                        <ArrowUpRight
                          className="w-4 h-4 mt-0.5 shrink-0 text-[var(--enbox-text-tertiary)]"
                          aria-hidden="true"
                        />
                      ) : (
                        <ArrowRight
                          className="w-4 h-4 mt-0.5 shrink-0 text-[var(--enbox-text-tertiary)]"
                          aria-hidden="true"
                        />
                      )}
                    </>
                  );

                  return (
                    <li key={item.name}>
                      {item.external ? (
                        <a
                          href={item.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="enbox-repo-row flex items-start justify-between gap-4 px-5 py-3.5 no-underline"
                        >
                          {content}
                        </a>
                      ) : (
                        <Link
                          href={item.href}
                          className="enbox-repo-row flex items-start justify-between gap-4 px-5 py-3.5 no-underline"
                        >
                          {content}
                        </Link>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
        </section>

        {/* ---- Footer ---- */}
        <footer className="border-t border-[var(--enbox-border-subtle)] px-5 sm:px-10 py-8">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-[13px] text-[var(--enbox-text-tertiary)]">
            <div className="inline-flex items-center gap-2.5">
              <EnboxMark size={18} />
              <span className="font-medium text-[var(--enbox-text-primary)]">
                en<span className="font-bold">b</span>ox
              </span>
              <span>·</span>
              <span className="font-mono text-xs">Apache-2.0</span>
            </div>
            <nav aria-label="Footer" className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <Link
                href="/docs"
                className="text-[var(--enbox-text-secondary)] hover:text-[var(--enbox-ink-strong)] transition-colors no-underline"
              >
                Docs
              </Link>
              <a
                href="https://demo-dapp.enbox.id"
                target="_blank"
                rel="noopener noreferrer"
                className="text-[var(--enbox-text-secondary)] hover:text-[var(--enbox-ink-strong)] transition-colors no-underline"
              >
                Live Demo
              </a>
              <Link
                href="/docs/guides/hosting"
                className="text-[var(--enbox-text-secondary)] hover:text-[var(--enbox-ink-strong)] transition-colors no-underline"
              >
                Hosting
              </Link>
              <a
                href="https://github.com/enboxorg/enbox"
                target="_blank"
                rel="noopener noreferrer"
                className="text-[var(--enbox-text-secondary)] hover:text-[var(--enbox-ink-strong)] transition-colors no-underline"
              >
                GitHub
              </a>
              <a
                href="/AGENTS.md"
                className="font-mono text-xs text-[var(--enbox-text-secondary)] hover:text-[var(--enbox-ink-strong)] transition-colors no-underline"
              >
                AGENTS.md
              </a>
              <a
                href="/llms.txt"
                className="font-mono text-xs text-[var(--enbox-text-secondary)] hover:text-[var(--enbox-ink-strong)] transition-colors no-underline"
              >
                llms.txt
              </a>
              <a
                href="https://github.com/enboxorg/enbox/blob/main/SECURITY.md"
                target="_blank"
                rel="noopener noreferrer"
                className="text-[var(--enbox-text-secondary)] hover:text-[var(--enbox-ink-strong)] transition-colors no-underline"
              >
                Security
              </a>
            </nav>
          </div>
        </footer>
      </div>
    </div>
  );
}
