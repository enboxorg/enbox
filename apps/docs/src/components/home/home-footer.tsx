import Link from 'next/link';
import { EnboxMark } from '@/components/enbox-mark';

export function HomeFooter() {
  return (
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
          <Link
            href="/video"
            className="text-[var(--enbox-text-secondary)] hover:text-[var(--enbox-ink-strong)] transition-colors no-underline"
          >
            Video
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
  );
}
