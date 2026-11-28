import type { NetworkSite } from "@/lib/network/sites";

/**
 * The square mark the banner draws for each network site. Inline SVG so
 * the banner is one HTML response with no image requests, works inside a
 * third-party iframe with no asset hosting, and scales crisply.
 *
 * Sites with a vector logo in their repo get a redraw of it
 * (LetterMyComic's balloon, ImpositionPDF's four squares, Comic Bistro's
 * honey hexagon); the rest get a lettermark in their brand colours.
 * Server-safe: no hooks, no client code.
 */
export function SiteMark({ site, size = 32 }: { site: NetworkSite; size?: number }) {
  const common = { width: size, height: size, viewBox: "0 0 32 32", role: "img" as const, "aria-label": site.name };
  const { accent, bg } = site.colors;

  switch (site.id) {
    case "lettermycomic":
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="8" fill={bg} />
          <ellipse cx="16" cy="13" rx="12" ry="8" fill="#ffffff" />
          <path d="M12 20 L9 27 L18 21 Z" fill="#ffffff" />
          <text x="16" y="16" textAnchor="middle" fontFamily="Impact,'Arial Black',sans-serif" fontSize="9" fill={accent}>
            ABC
          </text>
        </svg>
      );
    case "impositionpdf":
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="8" fill={bg} />
          <rect x="6" y="6" width="8.5" height="8.5" rx="2.2" fill="#8f73ff" />
          <rect x="17.5" y="6" width="8.5" height="8.5" rx="2.2" fill={accent} />
          <rect x="6" y="17.5" width="8.5" height="8.5" rx="2.2" fill={accent} />
          <rect x="17.5" y="17.5" width="8.5" height="8.5" rx="2.2" fill="#6b4cf0" />
        </svg>
      );
    case "comicbistro":
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="8" fill="#2a170b" />
          <polygon points="16,5 26,10.5 26,21.5 16,27 6,21.5 6,10.5" fill="#f2b23a" />
          <text x="16" y="20" textAnchor="middle" fontFamily="Georgia,serif" fontWeight="700" fontSize="11" fill="#2a170b">
            CB
          </text>
        </svg>
      );
    case "divinitypayments":
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="8" fill={bg} />
          <path d="M16 5 L26 9 V16 C26 22 21.5 26 16 28 C10.5 26 6 22 6 16 V9 Z" fill={accent} />
          <path d="M11.5 16.5 L14.5 19.5 L20.5 13" fill="none" stroke="#ffffff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "divinitycomics":
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="8" fill={accent} />
          <text x="16" y="22" textAnchor="middle" fontFamily="Georgia,serif" fontWeight="700" fontSize="18" fill={bg}>
            D
          </text>
        </svg>
      );
    case "forevercomiccon":
      // Their app icon: amber gradient tile, dark inset, amber F.
      return (
        <svg {...common}>
          <defs>
            <linearGradient id={`fcc-${size}`} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#ffe08a" />
              <stop offset="1" stopColor="#ff9a3c" />
            </linearGradient>
          </defs>
          <rect width="32" height="32" rx="8" fill={`url(#fcc-${size})`} />
          <rect x="9" y="9" width="14" height="14" rx="3" fill="#2a2016" />
          <text x="16" y="21" textAnchor="middle" fontFamily="Inter,Arial,sans-serif" fontWeight="800" fontSize="11" fill={accent}>
            F
          </text>
        </svg>
      );
    case "nsfwcomix":
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="8" fill={accent} />
          <text x="16" y="20" textAnchor="middle" fontFamily="Inter,Arial,sans-serif" fontWeight="800" fontSize="9.5" fill={bg}>
            nsfw
          </text>
        </svg>
      );
    default: {
      // Lettermark: white letters on the accent square.
      const letters = site.monogram;
      const fontSize = letters.length >= 3 ? 11 : 13;
      return (
        <svg {...common}>
          <rect width="32" height="32" rx="8" fill={accent} />
          <text x="16" y="21" textAnchor="middle" fontFamily="Inter,Arial,sans-serif" fontWeight="800" fontSize={fontSize} fill="#ffffff">
            {letters}
          </text>
        </svg>
      );
    }
  }
}
