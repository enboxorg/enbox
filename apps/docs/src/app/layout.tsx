import { Inter, JetBrains_Mono } from 'next/font/google';
import { Provider } from '@/components/provider';
import type { Metadata } from 'next';
import './global.css';

const inter = Inter({
  subsets: ['latin'],
  variable: '--font-inter',
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ['latin'],
  variable: '--font-jetbrains-mono',
});

export const metadata: Metadata = {
  title: {
    template: '%s | Enbox',
    default: 'Enbox — Personal data storage for web apps',
  },
  description:
    'An open-source ecosystem built on Decentralized Web Nodes and DIDs. Users keep a personal data store and grant apps scoped permission to read and write.',
  metadataBase: new URL('https://enbox.id'),
  alternates: {
    types: {
      'text/plain': [
        { url: '/llms.txt', title: 'Enbox documentation index for AI agents (llms.txt)' },
      ],
      'text/markdown': [
        { url: '/AGENTS.md', title: 'Enbox AI agent handbook (AGENTS.md)' },
      ],
    },
  },
  openGraph: {
    type: 'website',
    siteName: 'Enbox',
    images: ['/og/home/image.png'],
  },
  twitter: {
    card: 'summary_large_image',
    images: ['/og/home/image.png'],
  },
};

export default function Layout({ children }: LayoutProps<'/'>) {
  return (
    <html
      lang="en"
      className={`${inter.variable} ${jetbrainsMono.variable} ${inter.className}`}
      suppressHydrationWarning
    >
      <body className="flex flex-col min-h-screen">
        <Provider>{children}</Provider>
      </body>
    </html>
  );
}
