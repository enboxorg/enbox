export function EnboxMark({
  size = 40,
  className,
  decorative = false,
}: Readonly<{ size?: number; className?: string; decorative?: boolean }>) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 40 40"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : 'Enbox'}
      aria-hidden={decorative || undefined}
      className={className}
    >
      <rect
        x="4"
        y="4"
        width="20"
        height="20"
        rx="4"
        stroke="var(--enbox-mark-back, var(--enbox-gray-600))"
        strokeWidth="1.6"
        fill="none"
      />
      <rect
        x="10"
        y="10"
        width="20"
        height="20"
        rx="4"
        stroke="var(--enbox-mark-mid, var(--enbox-gray-400))"
        strokeWidth="1.6"
        fill="none"
      />
      <rect
        x="16"
        y="16"
        width="20"
        height="20"
        rx="4"
        stroke="var(--enbox-ink-strong, currentColor)"
        strokeWidth="1.6"
        fill="none"
      />
      <circle cx="26" cy="26" r="2.5" fill="var(--enbox-ink-strong, currentColor)" />
    </svg>
  );
}
