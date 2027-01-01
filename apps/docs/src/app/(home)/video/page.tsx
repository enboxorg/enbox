import { ArrowLeft, ArrowRight, ArrowUpRight, Download } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { CopyButton } from '@/components/home/copy-button';
import { HomeFooter } from '@/components/home/home-footer';
import { SITE_ALTERNATE_TYPES } from '@/lib/metadata';

const VIDEO_PAGE_URL = 'https://enbox.id/video';
const VIDEO_SRC = '/video/enbox-explainer.mp4';
const VIDEO_POSTER = '/video/enbox-explainer-poster.jpg';
const VIDEO_CAPTIONS = '/video/enbox-explainer.vtt';

export const metadata: Metadata = {
  title: 'Overview Video',
  description:
    'Watch the three-minute Enbox explainer: Decentralized Web Nodes, portable DIDs, scoped wallet grants, end-to-end encryption, offline-first sync, shared spaces, and open developer tools.',
  alternates: {
    canonical: '/video',
    types: SITE_ALTERNATE_TYPES,
  },
  openGraph: {
    type: 'video.other',
    url: VIDEO_PAGE_URL,
    siteName: 'Enbox',
    title: 'Enbox — Move the database out of the app',
    description:
      'A three-minute walkthrough of Enbox: Decentralized Web Nodes, portable DIDs, scoped wallet grants, end-to-end encryption, offline-first sync, and shared spaces.',
    images: [
      {
        url: VIDEO_POSTER,
        width: 1920,
        height: 1080,
        alt: 'Enbox explainer video — Move the database out of the app',
      },
    ],
    videos: [
      {
        url: `https://enbox.id${VIDEO_SRC}`,
        type: 'video/mp4',
        width: 1920,
        height: 1080,
      },
    ],
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Enbox — Move the database out of the app',
    description:
      'A three-minute walkthrough of Enbox: Decentralized Web Nodes, portable DIDs, scoped wallet grants, end-to-end encryption, offline-first sync, and shared spaces.',
    images: [VIDEO_POSTER],
  },
};

export default function VideoPage() {
  return (
    <div className="flex-1 bg-[var(--enbox-bg)] text-[var(--enbox-text-primary)]">
      <div className="mx-auto w-full max-w-[980px] lg:border-x lg:border-[var(--enbox-border-subtle)]">
        {/* ---- Header & Video Player ---- */}
        <section className="relative overflow-hidden px-5 sm:px-10 pt-10 pb-14 sm:pt-14 sm:pb-16">
          <div aria-hidden="true" className="enbox-hero-grid pointer-events-none absolute inset-0" />

          <div className="relative">
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 font-mono text-xs text-[var(--enbox-text-secondary)] hover:text-[var(--enbox-ink-strong)] transition-colors no-underline mb-6"
            >
              <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
              Back to enbox.id
            </Link>

            <div className="max-w-[780px] mb-8">
              <p className="inline-block font-mono text-[11px] px-2.5 py-0.5 rounded-full border border-[var(--enbox-border-default)] bg-[var(--enbox-surface-1)] text-[var(--enbox-text-secondary)] mb-4">
                Explainer · 3:11
              </p>

              <h1 className="text-[clamp(1.9rem,4.4vw,3rem)] font-bold tracking-[-0.03em] leading-[1.12] text-[var(--enbox-ink-strong)] mb-4 text-balance">
                Move the database out of the app.
              </h1>

              <p className="text-[15.5px] sm:text-[17px] leading-[1.6] text-[var(--enbox-text-secondary)] max-w-[62ch] m-0">
                A three-minute walkthrough of Enbox — Decentralized Web Nodes, portable DIDs,
                scoped wallet grants, end-to-end encryption, offline-first sync, shared spaces, and
                open developer tools.
              </p>
            </div>

            {/* Player surface */}
            <div className="enbox-surface-card rounded-xl overflow-hidden shadow-sm">
              <div className="aspect-video w-full bg-black">
                <video
                  controls
                  playsInline
                  preload="metadata"
                  poster={VIDEO_POSTER}
                  aria-label="Enbox explainer video: Move the database out of the app"
                  className="w-full h-full block object-contain bg-black"
                >
                  <source src={VIDEO_SRC} type="video/mp4" />
                  <track
                    kind="captions"
                    src={VIDEO_CAPTIONS}
                    srcLang="en"
                    label="English"
                  />
                  Your browser does not support embedded video. You can{' '}
                  <a href={VIDEO_SRC} download="enbox-explainer.mp4" className="underline">
                    download the MP4
                  </a>{' '}
                  instead.
                </video>
              </div>

              <div className="border-t border-[var(--enbox-border-subtle)] bg-[var(--enbox-surface-2)] px-4 sm:px-5 py-3 flex flex-wrap items-center justify-between gap-3">
                <span className="font-mono text-xs text-[var(--enbox-text-tertiary)]">
                  1080p · 3:11 · Closed captions (EN)
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <CopyButton text={VIDEO_PAGE_URL} label="Copy link" />
                  <a
                    href={VIDEO_SRC}
                    download="enbox-explainer.mp4"
                    className="enbox-copy-btn inline-flex items-center justify-center gap-1.5 rounded-md font-mono text-xs px-3 h-9 transition-colors no-underline shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Download MP4</span>
                  </a>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* ---- Next Steps ---- */}
        <section className="border-t border-[var(--enbox-border-subtle)] px-5 sm:px-10 py-12 sm:py-14">
          <div className="max-w-[60ch] mb-6">
            <p className="font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--enbox-text-tertiary)] mb-2">
              Next steps
            </p>
            <h2 className="text-[clamp(1.35rem,2.6vw,1.75rem)] font-semibold tracking-[-0.025em] leading-[1.2] text-[var(--enbox-ink-strong)] mb-2.5">
              Try it or start building.
            </h2>
            <p className="text-[15px] leading-[1.65] text-[var(--enbox-text-secondary)] m-0">
              Explore the developer documentation, scaffold a working app in five minutes, or try
              the live Tasks demo with the free development wallet.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Link
              href="/docs"
              className="enbox-btn-primary inline-flex items-center gap-2 rounded-lg px-5 py-2.5 text-sm font-medium no-underline"
            >
              Developer Docs
              <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </Link>
            <Link
              href="/docs/quickstart"
              className="enbox-btn-secondary inline-flex items-center gap-2 rounded-lg px-5 py-2.5 text-sm font-medium no-underline"
            >
              5-Minute Quickstart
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
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2.5 text-sm font-mono text-[var(--enbox-text-secondary)] hover:text-[var(--enbox-ink-strong)] transition-colors no-underline"
            >
              Overview
              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
            </Link>
          </div>
        </section>

        <HomeFooter />
      </div>
    </div>
  );
}
