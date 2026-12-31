'use client';

import { type KeyboardEvent, type ReactNode, useRef, useState } from 'react';
import { CopyButton } from './copy-button';
import { getNextTabIndex } from './tab-keyboard';

export interface CodeTab {
  id: string;
  filename: string;
  code: string;
  highlighted?: ReactNode;
}

export function CodePanel({ tabs }: Readonly<{ tabs: readonly CodeTab[] }>) {
  const [activeId, setActiveId] = useState(tabs[0]?.id ?? '');
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const active = tabs.find((tab) => tab.id === activeId) ?? tabs[0];

  if (!active) return null;

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const nextIndex = getNextTabIndex(event, index, tabs.length);
    if (nextIndex === undefined) return;
    event.preventDefault();
    setActiveId(tabs[nextIndex].id);
    tabRefs.current[nextIndex]?.focus();
  }

  return (
    <div className="enbox-surface-card rounded-xl overflow-hidden">
      <div className="flex items-center justify-between gap-3 px-3 sm:px-4 py-2 border-b border-[var(--enbox-border-subtle)] bg-[var(--enbox-surface-2)]">
        <div role="tablist" aria-label="Example source files" className="flex items-center gap-1">
          {tabs.map((tab, index) => {
            const isSelected = tab.id === active.id;
            return (
              <button
                key={tab.id}
                ref={(node) => {
                  tabRefs.current[index] = node;
                }}
                id={`code-tab-${tab.id}`}
                type="button"
                role="tab"
                tabIndex={isSelected ? 0 : -1}
                aria-selected={isSelected}
                aria-controls="code-tab-panel"
                onClick={() => setActiveId(tab.id)}
                onKeyDown={(event) => handleKeyDown(event, index)}
                className={`inline-flex items-center min-h-[34px] px-3 py-1 rounded font-mono text-xs transition-colors cursor-pointer ${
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
        className="enbox-shiki overflow-x-auto p-4 sm:p-5 bg-[var(--enbox-bg)]"
      >
        {active.highlighted ?? (
          <pre className="m-0 font-mono text-[13px] leading-[1.65] text-[var(--enbox-text-primary)]">
            <code>{active.code.trimEnd()}</code>
          </pre>
        )}
      </div>
    </div>
  );
}
