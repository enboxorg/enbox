import type { InferPageType } from 'fumadocs-core/source';
import { source } from '@/lib/source';

export const revalidate = false;

const SITE_URL = 'https://enbox.id';

type DocsPage = InferPageType<typeof source>;

function formatPageLine(page: DocsPage): string {
  const description = page.data.description ? `: ${page.data.description}` : '';
  return `- [${page.data.title}](${SITE_URL}${page.url})${description}`;
}

function comparePages(a: DocsPage, b: DocsPage): number {
  const order = ['/docs', '/docs/quickstart', '/docs/concepts', '/docs/api'];
  const indexA = order.indexOf(a.url);
  const indexB = order.indexOf(b.url);
  if (indexA !== -1 || indexB !== -1) {
    if (indexA === -1) return 1;
    if (indexB === -1) return -1;
    return indexA - indexB;
  }
  return a.url.localeCompare(b.url);
}

export async function GET() {
  const pages = [...source.getPages()].sort(comparePages);
  const startPages = pages.filter((p) => p.slugs.length <= 1 && p.slugs[0] !== 'api');
  const guidePages = pages.filter((p) => p.slugs[0] === 'guides');
  const apiPages = pages.filter((p) => p.slugs[0] === 'api');
  const packagePages = pages.filter((p) => p.slugs[0] === 'packages');

  const lines: string[] = [
    '# Enbox',
    '',
    '> Open-source decentralized personal data platform built on Decentralized Web Nodes (DWNs) and DIDs. Start free with no invite code on https://dev-wallet.enbox.id and https://dev.dwn.enbox.id, or self-host @enbox/dwn-server.',
    '',
    '## For AI Agents',
    '',
    `- [AGENTS.md — Enbox AI Agent Handbook](${SITE_URL}/AGENTS.md): Complete source-verified handbook for AI coding agents (architecture, packages, verified TypeScript snippets, hosted dev DWN, self-hosting, and hard rules).`,
    `- [Full documentation (llms-full.txt)](${SITE_URL}/llms-full.txt): Single-file plain-text export of all documentation pages.`,
    '',
    '## Live Demo & Infrastructure',
    '',
    `- [Overview Video](${SITE_URL}/video): Three-minute explainer covering Enbox Decentralized Web Nodes, portable DIDs, scoped wallet grants, end-to-end encryption, offline-first sync, shared spaces, and developer SDKs.`,
    '- [Live Tasks Demo](https://demo-dapp.enbox.id): Working Enbox browser dapp built on @enbox/browser and @enbox/react.',
    '- [Development Wallet](https://dev-wallet.enbox.id): Free no-invite development wallet backed by https://dev.dwn.enbox.id (ephemeral; data may be wiped).',
    '- [Managed Wallet (Preview)](https://wallet.enbox.id): Invite-only Enbox Cloud preview (invite portal coming soon).',
    '',
    '## Getting Started',
    '',
    ...startPages.map(formatPageLine),
    '',
    '## Guides',
    '',
    ...guidePages.map(formatPageLine),
    '',
    '## API Reference',
    '',
    ...apiPages.map(formatPageLine),
    '',
    '## Packages',
    '',
    ...packagePages.map(formatPageLine),
    '',
    '## Wire Specifications',
    '',
    '- [Enbox DWN Specification](https://dwn-spec.enbox.id): Core DWN message, module, authorization, and encryption specification.',
    '- [DWN Transport Specification](https://dwn-transport-spec.enbox.id): HTTP, WebSocket, JSON-RPC wire format, and tenant registration.',
    '- [DWN Sync Specification](https://dwn-sync-spec.enbox.id): Multi-remote replication and dependency repair protocol.',
    '- [Enbox Connect Specification](https://connect-spec.enbox.id): Wallet-to-app connection handshake and delegated DID permission grants.',
    '',
    '## Repositories',
    '',
    '- [enboxorg/enbox](https://github.com/enboxorg/enbox): TypeScript monorepo (@enbox/browser, @enbox/api, @enbox/auth, @enbox/cli, @enbox/dwn-server, @enbox/agent, @enbox/dwn-sdk-js).',
    '- [enboxorg/enbox-react](https://github.com/enboxorg/enbox-react): React 18/19 bindings (@enbox/react) and project starter (@enbox/create-dapp).',
    '- [enboxorg/web-wallet](https://github.com/enboxorg/web-wallet): Open-source Enbox web wallet.',
    '- [enboxorg/dapp-demo](https://github.com/enboxorg/dapp-demo): Source for the live Tasks demo at https://demo-dapp.enbox.id.',
    '- [github.com/enboxorg](https://github.com/enboxorg): All public Enbox repositories.',
    '',
  ];

  return new Response(lines.join('\n'), {
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
    },
  });
}
