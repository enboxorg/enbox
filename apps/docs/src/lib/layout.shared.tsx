import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared';
import { EnboxMark } from '@/components/enbox-mark';

export const gitConfig = {
  user: 'enboxorg',
  repo: 'enbox',
  branch: 'main',
};

export function baseOptions(): BaseLayoutProps {
  return {
    nav: {
      title: (
        <span className="inline-flex items-center gap-2 font-semibold tracking-tight text-[15px]">
          <EnboxMark size={20} />
          <span>
            en<span className="font-extrabold">b</span>ox
          </span>
        </span>
      ),
    },
    githubUrl: 'https://github.com/enboxorg/enbox',
    links: [
      {
        text: 'Docs',
        url: '/docs',
        active: 'nested-url',
      },
      {
        text: 'Browser Dapps',
        url: '/docs/guides/browser-dapp',
      },
      {
        text: 'Hosting',
        url: '/docs/guides/hosting',
      },
    ],
  };
}
