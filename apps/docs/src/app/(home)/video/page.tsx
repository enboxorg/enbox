import { ArrowLeft, ArrowRight, ArrowUpRight, ChevronDown, Download } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { CopyButton } from '@/components/home/copy-button';
import { HomeFooter } from '@/components/home/home-footer';

const VIDEO_PAGE_URL = 'https://enbox.id/video';
const VIDEO_SRC = '/video/enbox-promo.mp4';
const VIDEO_POSTER = '/video/enbox-promo-poster.jpg';
const VIDEO_CAPTIONS = '/video/enbox-promo.vtt';

export const metadata: Metadata = {
  title: 'Overview Video',
  description:
    'Watch the one-minute Enbox overview film: personal data stores, scoped app permissions, shared spaces, end-to-end encryption, and offline sync.',
  openGraph: {
    type: 'video.other',
    url: VIDEO_PAGE_URL,
    siteName: 'Enbox',
    title: 'Enbox — Take control of your data',
    description:
      'A one-minute introduction to Enbox: personal data stores, scoped app permissions, shared spaces, end-to-end encryption, and offline sync.',
    images: [
      {
        url: VIDEO_POSTER,
        width: 1920,
        height: 1080,
        alt: 'Enbox overview film — Take control of your data',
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
    title: 'Enbox — Take control of your data',
    description:
      'A one-minute introduction to Enbox: personal data stores, scoped app permissions, shared spaces, end-to-end encryption, and offline sync.',
    images: [VIDEO_POSTER],
  },
};

const TRANSCRIPT_BEATS = [
  {
    timestamp: '0:02',
    text: 'Most apps keep your data in their own databases. Enbox gives you a personal data store that different apps can use. You decide what each app can do.',
  },
  {
    timestamp: '0:18',
    text: "Let one app update your profile picture, and another compatible app can show it. The apps don't need a custom connection to each other. They use the same record.",
  },
  {
    timestamp: '0:29',
    text: "Invite someone into a shared space. Their role determines what they can see or change. With end-to-end encryption, even the server storing an encrypted record can't read what's inside.",
  },
  {
    timestamp: '0:43',
    text: 'Even offline, your changes save on your device. When you reconnect, they sync.',
  },
  {
    timestamp: '0:58',
    text: 'Enbox. Take control of your data.',
  },
] as const;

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

            <div className="max-w-[660px] mb-8">
              <p className="inline-block font-mono text-[11px] px-2.5 py-0.5 rounded-full border border-[var(--enbox-border-default)] bg-[var(--enbox-surface-1)] text-[var(--enbox-text-secondary)] mb-4">
                Overview film · 1:02
              </p>

              <h1 className="text-[clamp(1.9rem,4.4vw,3rem)] font-bold tracking-[-0.03em] leading-[1.12] text-[var(--enbox-ink-strong)] mb-4">
                Take control of your data.
              </h1>

              <p className="text-[15.5px] sm:text-[17px] leading-[1.6] text-[var(--enbox-text-secondary)] m-0">
                A one-minute introduction to Enbox — personal data stores, scoped app permissions,
                shared spaces, end-to-end encryption, and offline sync.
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
                  aria-label="Enbox overview film: Take control of your data"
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
                  <a href={VIDEO_SRC} download="enbox-promo.mp4" className="underline">
                    download the MP4
                  </a>{' '}
                  instead.
                </video>
              </div>

              <div className="border-t border-[var(--enbox-border-subtle)] bg-[var(--enbox-surface-2)] px-4 sm:px-5 py-3 flex flex-wrap items-center justify-between gap-3">
                <span className="font-mono text-xs text-[var(--enbox-text-tertiary)]">
                  1080p · 1:02 · English captions
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <CopyButton text={VIDEO_PAGE_URL} label="Copy link" />
                  <a
                    href={VIDEO_SRC}
                    download="enbox-promo.mp4"
                    className="enbox-copy-btn inline-flex items-center justify-center gap-1.5 rounded-md font-mono text-xs px-3 h-9 transition-colors no-underline shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Download MP4</span>
                  </a>
                </div>
              </div>
            </div>

            {/* Accessible Transcript */}
            <details className="enbox-surface-card rounded-xl mt-6 group">
              <summary className="flex items-center justify-between gap-4 px-5 py-3.5 cursor-pointer list-none select-none text-sm font-medium text-[var(--enbox-ink-strong)] [&::-webkit-details-marker]:hidden">
                <span className="inline-flex items-center gap-2.5">
                  <span>Transcript</span>
                  <span className="font-mono text-[11px] font-normal text-[var(--enbox-text-tertiary)]">
                    1:02 narration
                  </span>
                </span>
                <ChevronDown
                  className="w-4 h-4 text-[var(--enbox-text-tertiary)] transition-transform duration-150 group-open:rotate-180"
                  aria-hidden="true"
                />
              </summary>
              <div className="border-t border-[var(--enbox-border-subtle)] px-5 py-4 space-y-3.5">
                {TRANSCRIPT_BEATS.map((beat) => (
                  <div key={beat.timestamp} className="grid grid-cols-[44px_1fr] gap-3 items-baseline">
                    <span className="font-mono text-xs text-[var(--enbox-text-tertiary)] tabular-nums">
                      {beat.timestamp}
                    </span>
                    <p className="text-[14.5px] leading-[1.65] text-[var(--enbox-text-secondary)] m-0">
                      {beat.text}
                    </p>
                  </div>
                ))}
              </div>
            </details>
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
