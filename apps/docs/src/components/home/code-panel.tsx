'use client';

import { useState } from 'react';
import { CopyButton } from './copy-button';

export interface CodeTab {
  id: string;
  filename: string;
  code: string;
}

export function CodePanel({ tabs }: Readonly<{ tabs: readonly CodeTab[] }>) {
  const [activeId, setActiveId] = useState(tabs[0]?.id ?? '');
  const active = tabs.find((tab) => tab.id === activeId) ?? tabs[0];

  if (!active) return null;

  return (
    <div className="enbox-surface-card rounded-xl overflow-hidden">
      <div className="flex items-center justify-between gap-3 px-3 sm:px-4 py-2 border-b border-[var(--enbox-border-subtle)] bg-[var(--enbox-surface-2)]">
        <div role="tablist" aria-label="Example source files" className="flex items-center gap-1">
          {tabs.map((tab) => {
            const isSelected = tab.id === active.id;
            return (
              <button
                key={tab.id}
                id={`code-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={isSelected}
                aria-controls="code-tab-panel"
                onClick={() => setActiveId(tab.id)}
                className={`px-2.5 py-1 rounded font-mono text-xs transition-colors cursor-pointer ${
                  isSelected
                    ? 'bg-[var(--enbox-ink-strong)] text-[var(--enbox-ink-inverse)] font-medium'
                    : 'text-[var(--enbox-text-tertiary)] hover:text-[var(--enbox-text-primary)]'
                }`}
              >
                {tab.filename}
              </button>
            );
          })}
        </div>
        <CopyButton text={active.code} />
      </div>
      <div
        id="code-tab-panel"
        role="tabpanel"
        aria-labelledby={`code-tab-${active.id}`}
        className="overflow-x-auto p-4 sm:p-5 bg-[var(--enbox-bg)]"
      >
        <pre className="m-0 font-mono text-[13px] leading-[1.65] text-[var(--enbox-text-primary)]">
          <code>{active.code.trimEnd()}</code>
        </pre>
      </div>
    </div>
  );
}
