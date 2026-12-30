import { Check, CircleDashed } from 'lucide-react';

type StatusKind = 'done' | 'in-progress';

interface PlatformCapability {
  readonly area: string;
  readonly title: string;
  readonly description: string;
  readonly status: StatusKind;
}

const PLATFORM_CAPABILITIES: readonly PlatformCapability[] = [
  {
    area: 'Core',
    title: 'DWN engine & data modules',
    description:
      'Processes DWN messages, enforces typed module schemas, and checks role-based permissions.',
    status: 'done',
  },
  {
    area: 'Server',
    title: 'Self-hostable DWN server',
    description:
      'Multi-tenant HTTP and WebSocket server with LevelDB, SQLite, Postgres, MySQL, quotas, and OAuth/PoW.',
    status: 'done',
  },
  {
    area: 'Identity',
    title: 'Portable DIDs & encrypted vaults',
    description:
      'Creates, resolves, and stores keys in encrypted vaults for did:dht, did:jwk, did:key, and did:web.',
    status: 'done',
  },
  {
    area: 'Auth',
    title: 'Wallet connect & scoped grants',
    description:
      'Apps request delegated, revocable per-module grants from a wallet with automatic renewal.',
    status: 'done',
  },
  {
    area: 'Security',
    title: 'End-to-end record encryption',
    description:
      'Per-type encrypted payloads using derived module keys, X25519 key agreement, and selective publishing.',
    status: 'done',
  },
  {
    area: 'Sync',
    title: 'Local-first storage & live updates',
    description:
      'On-device IndexedDB or LevelDB replica for offline writes with real-time WebSocket subscriptions.',
    status: 'done',
  },
  {
    area: 'Collaboration',
    title: 'Shared contexts & role access',
    description:
      'Multi-user spaces with invitations, member roles, and encrypted key sharing across participants.',
    status: 'done',
  },
  {
    area: 'SDK',
    title: 'Browser, React, Node & CLI SDKs',
    description:
      'Typed live stores, service-worker DWeb fetches, React hooks, CLI tools, and app scaffolding.',
    status: 'done',
  },
  {
    area: 'Specs',
    title: 'Open wire specifications',
    description:
      'Published specifications for DWN transport, WebSocket JSON-RPC, sync, and Web5 Connect.',
    status: 'done',
  },
  {
    area: 'Runtimes',
    title: 'Native Rust & Go libraries',
    description:
      'Core DWN, DID, and cryptography implementations outside TypeScript for native and server runtimes.',
    status: 'done',
  },
  {
    area: 'Hosting',
    title: 'Public dev DWN & admin UI',
    description:
      'Free hosted test node (dev.dwn.enbox.id) with open registration, server admin UI, and local harness.',
    status: 'done',
  },
  {
    area: 'Sync',
    title: 'Next-generation sync engine',
    description:
      'Resumable, bounded multi-remote replication with automatic dependency repair and fair scheduling.',
    status: 'in-progress',
  },
  {
    area: 'Security',
    title: 'Post-quantum key exchange',
    description:
      'Hybrid post-quantum key encapsulation for delivering encrypted record keys between peers and devices.',
    status: 'in-progress',
  },
  {
    area: 'Collaboration',
    title: 'Scalable group delivery',
    description:
      'Efficient key distribution and record fan-out built for shared spaces with large member counts.',
    status: 'in-progress',
  },
  {
    area: 'Security',
    title: 'Automated key rotation',
    description:
      'Rotates shared context and device keys after membership changes so future writes exclude removed members.',
    status: 'in-progress',
  },
  {
    area: 'Assurance',
    title: 'Independent security audits',
    description:
      'External cryptographic and codebase reviews of the DWN engine, server, and SDKs before production use.',
    status: 'in-progress',
  },
] as const;

function StatusBadge({ status }: Readonly<{ status: StatusKind }>) {
  if (status === 'done') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--enbox-border-strong)] bg-[var(--enbox-surface-2)] px-2.5 py-0.5 font-mono text-[11px] text-[var(--enbox-ink-strong)]">
        <Check className="w-3 h-3 shrink-0" aria-hidden="true" />
        Done
      </span>
    );
  }

  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-dashed border-[var(--enbox-border-strong)] bg-transparent px-2.5 py-0.5 font-mono text-[11px] text-[var(--enbox-text-secondary)]">
      <CircleDashed className="w-3 h-3 shrink-0" aria-hidden="true" />
      In progress
    </span>
  );
}

export function PlatformStatus() {
  const doneCount = PLATFORM_CAPABILITIES.filter((item) => item.status === 'done').length;
  const inProgressCount = PLATFORM_CAPABILITIES.length - doneCount;
  const donePercent = Math.round((doneCount / PLATFORM_CAPABILITIES.length) * 100);

  return (
    <div className="enbox-surface-card rounded-xl overflow-hidden">
      <div className="px-5 py-3 bg-[var(--enbox-surface-2)] flex flex-wrap items-center justify-between gap-3">
        <span className="font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--enbox-text-tertiary)]">
          Platform capabilities
        </span>
        <span className="font-mono text-[11px] text-[var(--enbox-text-secondary)]">
          {`${doneCount} done · ${inProgressCount} in progress`}
        </span>
      </div>

      <div aria-hidden="true" className="h-[2px] w-full bg-[var(--enbox-border-subtle)]">
        <div
          className="h-full bg-[var(--enbox-ink-strong)] opacity-75"
          style={{ width: `${donePercent}%` }}
        />
      </div>

      <table className="w-full border-collapse text-left">
        <thead>
          <tr className="border-b border-[var(--enbox-border-subtle)] bg-[var(--enbox-surface-1)]">
            <th
              scope="col"
              className="hidden sm:table-cell py-2 pl-5 pr-4 font-mono text-[11px] font-normal uppercase tracking-[0.06em] text-[var(--enbox-text-tertiary)] w-[136px]"
            >
              Area
            </th>
            <th
              scope="col"
              className="py-2 pl-5 sm:pl-0 pr-3 font-mono text-[11px] font-normal uppercase tracking-[0.06em] text-[var(--enbox-text-tertiary)]"
            >
              Capability
            </th>
            <th
              scope="col"
              className="py-2 pl-2 pr-5 text-right font-mono text-[11px] font-normal uppercase tracking-[0.06em] text-[var(--enbox-text-tertiary)] whitespace-nowrap"
            >
              Status
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--enbox-border-subtle)]">
          {PLATFORM_CAPABILITIES.map((item) => (
            <tr key={item.title} className="bg-[var(--enbox-surface-1)]">
              <td className="hidden sm:table-cell align-top py-2.5 pl-5 pr-4">
                <span className="inline-block pt-0.5 font-mono text-[11px] uppercase tracking-[0.06em] text-[var(--enbox-text-tertiary)]">
                  {item.area}
                </span>
              </td>
              <td className="align-top py-2.5 pl-5 sm:pl-0 pr-3">
                <span className="sm:hidden block font-mono text-[10.5px] uppercase tracking-[0.06em] text-[var(--enbox-text-tertiary)] mb-0.5">
                  {item.area}
                </span>
                <div className="text-[14px] font-medium text-[var(--enbox-ink-strong)] leading-[1.35]">
                  {item.title}
                </div>
                <p className="text-[13px] leading-[1.5] text-[var(--enbox-text-secondary)] m-0 mt-0.5">
                  {item.description}
                </p>
              </td>
              <td className="align-top py-2.5 pl-2 pr-5 text-right whitespace-nowrap">
                <StatusBadge status={item.status} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
