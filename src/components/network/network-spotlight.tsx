"use client";

import { useEffect, useState } from "react";
import { NETWORK_NAME, type NetworkSite } from "@/lib/network/sites";
import { SiteMark } from "./site-mark";

/**
 * The rotating 728×90-style layout: one site at a time in its own brand
 * colours, a progress bar, a call to action. Pauses while hovered or when
 * the viewer prefers reduced motion, and shows the dots so it is never a
 * mystery that there are more.
 */
export interface SpotlightSite extends NetworkSite {
  href: string;
}

const FONT = 'Inter, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

function readable(bg: string): { fg: string; muted: string } {
  const m = /^#?([0-9a-f]{6})$/i.exec(bg);
  if (!m) return { fg: "#ffffff", muted: "rgba(255,255,255,0.72)" };
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.6 ? { fg: "#141821", muted: "rgba(20,24,33,0.7)" } : { fg: "#ffffff", muted: "rgba(255,255,255,0.72)" };
}

export function NetworkSpotlight({
  sites,
  palette,
  rotateSeconds = 7,
  newTab = false,
}: {
  sites: SpotlightSite[];
  palette: { border: string };
  rotateSeconds?: number;
  newTab?: boolean;
}) {
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (sites.length <= 1 || paused) return;
    const reduce = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduce) return;
    const t = setInterval(() => setIndex((i) => (i + 1) % sites.length), Math.max(3, rotateSeconds) * 1000);
    return () => clearInterval(t);
  }, [sites.length, paused, rotateSeconds]);

  const site = sites[index % sites.length];
  if (!site) return null;
  const { fg, muted } = readable(site.colors.bg);
  const accentText = readable(site.colors.accent).fg;
  const target = newTab ? { target: "_blank", rel: "noopener noreferrer" } : {};

  return (
    <div
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
      style={{
        position: "relative",
        background: site.colors.bg,
        color: fg,
        border: `1px solid ${palette.border}`,
        borderRadius: 12,
        padding: "0 16px 0 14px",
        minHeight: 90,
        display: "flex",
        alignItems: "center",
        gap: 16,
        fontFamily: FONT,
        boxSizing: "border-box",
        overflow: "hidden",
        transition: "background 300ms ease",
      }}
      aria-live="polite"
    >
      <span style={{ flexShrink: 0, display: "flex" }}>
        <SiteMark site={site} size={54} />
      </span>
      <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0, flex: "1 1 auto", padding: "12px 0 14px" }}>
        <span style={{ fontSize: 10, letterSpacing: "0.14em", textTransform: "uppercase", color: site.colors.accent, fontWeight: 700 }}>
          From the {NETWORK_NAME}
        </span>
        <span style={{ fontSize: 17, fontWeight: 800, lineHeight: 1.1, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {site.name} <span style={{ fontWeight: 500, color: muted }}>· {site.tagline}</span>
        </span>
        <span style={{ fontSize: 11.5, color: muted, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{site.blurb}</span>
      </div>
      <a
        href={site.href}
        {...target}
        style={{
          flexShrink: 0,
          display: "inline-flex",
          alignItems: "center",
          height: 36,
          padding: "0 16px",
          borderRadius: 8,
          background: site.colors.accent,
          color: accentText,
          fontWeight: 700,
          fontSize: 13,
          textDecoration: "none",
        }}
      >
        Visit
      </a>
      {sites.length > 1 && (
        <div style={{ position: "absolute", right: 16, top: 8, display: "flex", gap: 5 }}>
          {sites.map((s, i) => (
            <button
              key={s.id}
              type="button"
              aria-label={`Show ${s.name}`}
              aria-current={i === index ? "true" : undefined}
              onClick={() => setIndex(i)}
              style={{
                width: 8,
                height: 8,
                padding: 0,
                borderRadius: 999,
                border: "none",
                background: i === index ? site.colors.accent : muted,
                opacity: i === index ? 1 : 0.5,
                cursor: "pointer",
              }}
            />
          ))}
        </div>
      )}
      <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 3, background: "rgba(127,127,127,0.25)" }}>
        <div
          key={`${site.id}-${paused ? "p" : "r"}`}
          style={{
            height: "100%",
            background: site.colors.accent,
            width: paused ? "100%" : "0%",
            animation: paused || sites.length <= 1 ? "none" : `icfNetFill ${Math.max(3, rotateSeconds)}s linear forwards`,
          }}
        />
      </div>
      <style>{`@keyframes icfNetFill { from { width: 0% } to { width: 100% } } @media (prefers-reduced-motion: reduce) { .icf-net-nomotion { animation: none } }`}</style>
    </div>
  );
}
