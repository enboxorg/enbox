'use client';

import {
  ChevronLeft,
  ChevronRight,
  Cloud,
  Fingerprint,
  Laptop,
  Mail,
  Pause,
  Play,
  Search,
  Smartphone,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import styles from './message-flow.module.css';

// The SVG paths and the moving icon share the same percentage coordinates.
const phone = { x: 0, y: 100, icon: Smartphone, label: 'Alice’s phone' };
const laptop = { x: 100, y: 100, icon: Laptop, label: 'Bob’s laptop' };
const alice = { x: 0, y: 0, icon: Cloud, label: 'Alice’s DWN' };
const bob = { x: 100, y: 0, icon: Cloud, label: 'Bob’s DWN' };
const resolver = { x: 50, y: 100, icon: Fingerprint, label: 'DID resolver' };

const STEPS = [
  {
    from: phone,
    to: resolver,
    text: 'Alice’s phone looks up Bob’s DID to find his DWN.',
  },
  { from: phone, to: bob, text: 'Alice sends a message to Bob’s DWN.' },
  {
    from: bob,
    to: laptop,
    text: 'Bob’s laptop syncs the message from his DWN.',
  },
  {
    from: laptop,
    to: resolver,
    text: 'Bob’s laptop looks up Alice’s DID to find her DWN.',
  },
  { from: laptop, to: alice, text: 'Bob sends a reply to Alice’s DWN.' },
  {
    from: alice,
    to: phone,
    text: 'Alice’s phone syncs the reply from her DWN.',
  },
];

export function MessageFlow() {
  const scene = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [playback, setPlayback] = useState<'playing' | 'paused' | 'manual'>('manual');
  const [index, setIndex] = useState(0);
  const step = STEPS[index];
  const playing = playback === 'playing';
  const Packet = step.to === resolver ? Search : Mail;

  useEffect(() => {
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = (): void => setPlayback(motion.matches ? 'manual' : 'playing');
    update();
    motion.addEventListener('change', update);

    const observer = new IntersectionObserver(([entry]) => setVisible(entry.intersectionRatio >= 0.4), {
      threshold: 0.4,
    });
    if (scene.current) observer.observe(scene.current);
    return () => {
      observer.disconnect();
      motion.removeEventListener('change', update);
    };
  }, []);

  function stepBy(delta: number): void {
    setPlayback('manual');
    setIndex((index + delta + STEPS.length) % STEPS.length);
  }

  return (
    <div ref={scene} className={styles.scene}>
      <div
        key={`${index}-${playback === 'manual'}`}
        className={styles.map}
        aria-hidden="true"
        data-playing={playing && visible}
        data-manual={playback === 'manual'}
      >
        <svg className={styles.routes} viewBox="0 0 100 100" preserveAspectRatio="none">
          <title>Message routes</title>
          {STEPS.map((route) => (
            <line
              key={route.text}
              className={route === step ? styles.active : undefined}
              x1={route.from.x}
              y1={route.from.y}
              x2={route.to.x}
              y2={route.to.y}
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </svg>
        <div
          className={styles.packet}
          style={
            {
              '--from': `translate(${step.from.x}%, ${step.from.y}%)`,
              '--to': `translate(${step.to.x}%, ${step.to.y}%)`,
            } as React.CSSProperties
          }
          onAnimationEnd={() => setIndex((index + 1) % STEPS.length)}
        >
          <Packet size={28} />
        </div>
        {[alice, bob, phone, resolver, laptop].map((node) => (
          <div
            key={node.label}
            className={styles.node}
            data-active={node === step.from || node === step.to}
            style={{ left: `${node.x}%`, top: `${node.y}%` }}
          >
            {node === step.to && <span className={styles.ripple} />}
            <node.icon size={26} strokeWidth={1.6} />
            <span className={node.y === 0 ? styles.above : styles.below}>{node.label}</span>
          </div>
        ))}
      </div>
      <div className={styles.footer}>
        <span className={styles.count}>
          Step {index + 1} / {STEPS.length}
        </span>
        <p aria-live={playing ? 'off' : 'polite'}>{step.text}</p>
        <div className={styles.controls}>
          <button type="button" aria-label="Previous step" onClick={() => stepBy(-1)}>
            <ChevronLeft size={18} />
          </button>
          <button
            type="button"
            className={styles.play}
            aria-label={playing ? 'Pause message flow' : 'Play message flow'}
            onClick={() => setPlayback(playing ? 'paused' : 'playing')}
          >
            {playing ? <Pause size={15} fill="currentColor" /> : <Play size={15} fill="currentColor" />}
          </button>
          <button type="button" aria-label="Next step" onClick={() => stepBy(1)}>
            <ChevronRight size={18} />
          </button>
        </div>
      </div>
    </div>
  );
}
