import { Check, CircleDashed, CircleDot } from 'lucide-react';

type StatusKind = 'implemented' | 'in-progress' | 'in-planning';

type CapabilityRow = readonly [area: string, title: string, description: string];

interface PlatformCapability {
  readonly area: string;
  readonly title: string;
  readonly description: string;
  readonly status: StatusKind;
}

const IMPLEMENTED_CAPABILITIES: readonly CapabilityRow[] = [
  [
    'Core',
    'DWN engine & data modules',
    'Processes DWN messages, enforces typed module schemas, and checks role-based permissions.',
  ],
  [
    'Server',
    'Self-hostable DWN server',
    'Multi-tenant HTTP and WebSocket server with LevelDB, SQLite, Postgres, MySQL, quotas, and OAuth/PoW.',
  ],
  [
    'Identity',
    'Portable DIDs & encrypted vaults',
    'Creates, resolves, and stores keys in encrypted vaults for did:dht, did:jwk, did:key, and did:web.',
  ],
  [
    'Auth',
    'Wallet connect & scoped grants',
    'Apps request delegated, revocable per-module grants from a wallet with automatic renewal.',
  ],
  [
    'Security',
    'End-to-end record encryption',
    'Per-type encrypted payloads using derived module keys, X25519 key agreement, and selective publishing.',
  ],
  [
    'Sync',
    'Local-first storage & live updates',
    'On-device IndexedDB or LevelDB replica for offline writes with real-time WebSocket subscriptions.',
  ],
  [
    'Collaboration',
    'Shared contexts & role access',
    'Multi-user spaces with invitations, member roles, and encrypted key sharing across participants.',
  ],
  [
    'SDK',
    'Browser, React, Node & CLI SDKs',
    'Typed live stores, service-worker DWeb fetches, React hooks, CLI tools, and app scaffolding.',
  ],
  [
    'Specs',
    'Open wire specifications',
    'Published specifications for DWN, transport, sync, and Web5 Connect.',
  ],
  [
    'Hosting',
    'Public dev DWN & admin UI',
    'Free hosted test node (dev.dwn.enbox.id) with open registration, server admin UI, and local harness.',
  ],
];

const IN_PROGRESS_CAPABILITIES: readonly CapabilityRow[] = [
  [
    'Sync',
    'Next-generation sync engine',
    'Resumable, bounded multi-remote replication with automatic dependency repair and fair scheduling.',
  ],
  [
    'Security',
    'Post-quantum key exchange',
    'Hybrid post-quantum key encapsulation for delivering encrypted record keys between peers and devices.',
  ],
  [
    'Collaboration',
    'Scalable group delivery',
    'Efficient key distribution and record fan-out built for shared spaces with large member counts.',
  ],
  [
    'Security',
    'Automated key rotation',
    'Rotates shared context and device keys after membership changes so future writes exclude removed members.',
  ],
  [
    'Runtimes',
    'Native Rust & Go libraries',
    'Core DWN, DID, and cryptography implementations outside TypeScript for native and server runtimes.',
  ],
];

const IN_PLANNING_CAPABILITIES: readonly CapabilityRow[] = [
  [
    'Identity',
    'Bitcoin-backed DID method',
    'Modern DID method anchored to Bitcoin for independent, long-lived identity resolution.',
  ],
  [
    'Assurance',
    'Independent security audits',
    'External cryptographic and codebase reviews of the DWN engine, server, and SDKs before production use.',
  ],
];

function toCapabilities(rows: readonly CapabilityRow[], status: StatusKind): PlatformCapability[] {
  return rows.map(([area, title, description]) => ({ area, title, description, status }));
}

const PLATFORM_CAPABILITIES: readonly PlatformCapability[] = [
  ...toCapabilities(IMPLEMENTED_CAPABILITIES, 'implemented'),
  ...toCapabilities(IN_PROGRESS_CAPABILITIES, 'in-progress'),
  ...toCapabilities(IN_PLANNING_CAPABILITIES, 'in-planning'),
];

const STATUS_STYLES: Record<StatusKind, { label: string; className: string }> = {
  implemented: {
    label: 'Implemented',
    className:
      'border border-[var(--enbox-status-done-border)] bg-[var(--enbox-status-done-bg)] text-[var(--enbox-status-done-text)]',
  },
  'in-progress': {
    label: 'In progress',
    className:
      'border border-dashed border-[var(--enbox-status-progress-border)] bg-[var(--enbox-status-progress-bg)] text-[var(--enbox-status-progress-text)]',
  },
  'in-planning': {
    label: 'In planning',
    className:
      'border border-dotted border-[var(--enbox-status-planned-border)] bg-[var(--enbox-status-planned-bg)] text-[var(--enbox-status-planned-text)]',
  },
};

function StatusIcon({ status }: Readonly<{ status: StatusKind }>) {
  if (status === 'implemented') {
    return <Check className="w-3 h-3 shrink-0" aria-hidden="true" />;
  }
  if (status === 'in-progress') {
    return <CircleDashed className="w-3 h-3 shrink-0" aria-hidden="true" />;
  }
  return <CircleDot className="w-3 h-3 shrink-0" aria-hidden="true" />;
}

function StatusBadge({ status }: Readonly<{ status: StatusKind }>) {
  const { label, className } = STATUS_STYLES[status];

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-mono text-[11px] ${className}`}
    >
      <StatusIcon status={status} />
      {label}
    </span>
  );
}

export function PlatformStatus() {
  const total = PLATFORM_CAPABILITIES.length;
  const implementedCount = IMPLEMENTED_CAPABILITIES.length;
  const inProgressCount = IN_PROGRESS_CAPABILITIES.length;
  const inPlanningCount = IN_PLANNING_CAPABILITIES.length;

  return (
    <div className="enbox-surface-card rounded-xl overflow-hidden">
      <div className="px-5 py-3 bg-[var(--enbox-surface-2)] flex flex-wrap items-center justify-between gap-3">
        <span className="font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--enbox-text-tertiary)]">
          Platform capabilities
        </span>
        <span className="font-mono text-[11px] text-[var(--enbox-text-secondary)]">
          {`${implementedCount} implemented · ${inProgressCount} in progress · ${inPlanningCount} in planning`}
        </span>
      </div>

      <div aria-hidden="true" className="flex h-[2px] w-full bg-[var(--enbox-border-subtle)]">
        <div
          className="h-full bg-[var(--enbox-status-done-bar)]"
          style={{ width: `${(implementedCount / total) * 100}%` }}
        />
        <div
          className="h-full bg-[var(--enbox-status-progress-bar)]"
          style={{ width: `${(inProgressCount / total) * 100}%` }}
        />
        <div
          className="h-full bg-[var(--enbox-status-planned-bar)]"
          style={{ width: `${(inPlanningCount / total) * 100}%` }}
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
