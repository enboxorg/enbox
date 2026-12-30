import { ImageResponse } from 'next/og';

export const revalidate = false;

export async function GET() {
  return new ImageResponse(
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        backgroundColor: '#08090a',
        color: '#f3f4f6',
        padding: '72px 80px',
        fontFamily: 'sans-serif',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
        <svg width="44" height="44" viewBox="0 0 40 40" fill="none" aria-hidden="true">
          <rect x="4" y="4" width="20" height="20" rx="4" stroke="#545d69" strokeWidth="1.8" />
          <rect x="10" y="10" width="20" height="20" rx="4" stroke="#a0a9b4" strokeWidth="1.8" />
          <rect x="16" y="16" width="20" height="20" rx="4" stroke="#ffffff" strokeWidth="1.8" />
          <circle cx="26" cy="26" r="2.75" fill="#ffffff" />
        </svg>
        <div
          style={{
            display: 'flex',
            fontSize: '32px',
            letterSpacing: '-0.02em',
            color: '#ffffff',
          }}
        >
          <span style={{ fontWeight: 400 }}>en</span>
          <span style={{ fontWeight: 700 }}>b</span>
          <span style={{ fontWeight: 400 }}>ox</span>
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', maxWidth: '800px' }}>
        <div
          style={{
            fontSize: '64px',
            fontWeight: 700,
            lineHeight: 1.08,
            letterSpacing: '-0.03em',
            color: '#ffffff',
          }}
        >
          Personal data storage for web apps.
        </div>
        <div style={{ fontSize: '26px', lineHeight: 1.45, color: '#a0a9b4' }}>
          Open-source Decentralized Web Nodes, DIDs, and typed encrypted modules.
        </div>
      </div>

      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          borderTop: '1px solid rgba(255,255,255,0.12)',
          paddingTop: '24px',
          fontSize: '20px',
          color: '#78828f',
        }}
      >
        <span>enbox.id</span>
        <span>dev.dwn.enbox.id · Apache-2.0</span>
      </div>
    </div>,
    {
      width: 1200,
      height: 630,
    },
  );
}
