'use client';

import { Check, Copy } from 'lucide-react';
import { useState } from 'react';

export function CopyButton({
  text,
  label,
  className = '',
}: Readonly<{
  text: string;
  label?: string;
  className?: string;
}>) {
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API may be unavailable in restricted contexts.
    }
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      aria-label={copied ? 'Copied to clipboard' : `Copy ${text}`}
      className={`enbox-copy-btn inline-flex items-center justify-center gap-1.5 rounded-md font-mono text-xs transition-colors cursor-pointer shrink-0 ${
        label ? 'px-3 h-9 sm:h-8' : 'w-9 h-9 sm:w-8 sm:h-8'
      } ${className}`}
    >
      {copied ? (
        <Check className="w-3.5 h-3.5" aria-hidden="true" />
      ) : (
        <Copy className="w-3.5 h-3.5" aria-hidden="true" />
      )}
      {label ? <span>{copied ? 'Copied' : label}</span> : null}
    </button>
  );
}
