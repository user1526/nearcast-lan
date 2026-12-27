import { Bluetooth, Headphones, Monitor, Smartphone, Wifi } from 'lucide-react'

/** All illustration layers live inside this component. No network assets or global symbol references. */
export function NetworkArt() {
  return (
    <svg className="network-art" viewBox="0 0 260 230" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="tile-a" x1="0" y1="0" x2="1" y2="1">
          <stop stopColor="#e5ffea" />
          <stop offset="1" stopColor="#8beab8" />
        </linearGradient>
        <linearGradient id="tile-b">
          <stop stopColor="#68d39e" />
          <stop offset=".5" stopColor="#cbf8ce" />
          <stop offset=".52" stopColor="#66b994" />
          <stop offset="1" stopColor="#50c699" />
        </linearGradient>
        <radialGradient id="tile-glow">
          <stop stopColor="#8defb7" stopOpacity=".38" />
          <stop offset="1" stopColor="#64f0b0" stopOpacity="0" />
        </radialGradient>
        <pattern id="dotted" width="12" height="12" patternUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r=".7" fill="#d8fff2" fillOpacity=".26" />
        </pattern>
        <path
          id="rhombus"
          d="M95 109 Q88 105 95 101L137 77Q144 73 151 77L193 101Q200 105 193 109L151 133Q144 137 137 133Z"
        />
      </defs>
      <path fill="url(#dotted)" d="M20 0h245v235H20z" />
      <circle cx="145" cy="117" r="105" fill="url(#tile-glow)" />
      {[70, 96, 124, 149].map((r, i) => (
        <circle
          key={r}
          cx="144"
          cy="117"
          r={r}
          stroke="#a1f6cd"
          strokeWidth=".8"
          strokeDasharray={i % 2 ? '3 4' : '0'}
          opacity={0.26 - i * 0.044}
        />
      ))}
      <g stroke="#a4e7bc" strokeWidth="1.1" strokeDasharray="3 4" opacity=".8">
        <path d="M67 65v25l51 29M220 66v22l-46 26M80 171l50-29m78 24-46-27" />
      </g>
      <g stroke="#85f6bf">
        <use href="#rhombus" y="32" fill="#1b7a60" fillOpacity=".65" opacity=".65" />
        <use href="#rhombus" y="22" fill="#299778" opacity=".85" />
        <use href="#rhombus" y="12" fill="#72cb9d" />
      </g>
      <path d="M91.5 105v6q0 2 4 4l42 24q7 4 14 0l42-24q4-2 4-4v-6z" fill="url(#tile-b)" />
      <use href="#rhombus" fill="url(#tile-a)" stroke="#d3f7d6" strokeWidth="1.5" />
      <g stroke="#126249" strokeWidth="3" strokeLinecap="round">
        <path d="M125 102q19-13 38 0m-32 4q13-8 26 0m-19 4q6-4 12 0" />
        <path d="M144 114h.1" strokeWidth="4" />
      </g>
      <g transform="translate(47 37) rotate(-8 20 20)">
        <rect width="41" height="41" rx="12" fill="#235a50" stroke="#75b29b" />
        <Monitor x="9" y="10" width="23" height="23" stroke="#ddffea" strokeWidth="1.6" />
      </g>
      <g transform="translate(200 35) rotate(10 19 19)">
        <rect width="38" height="38" rx="11" fill="#2f6e5d" stroke="#75aa95" />
        <Smartphone x="9" y="8" width="20" height="22" strokeWidth="1.8" stroke="#d8fce7" />
      </g>
      <g transform="translate(180 153) rotate(-7 19 19)">
        <rect width="38" height="38" rx="11" fill="#245a4e" stroke="#7cbaa0" />
        <Headphones x="9" y="8" width="20" height="21" stroke="#e6fcee" strokeWidth="1.9" />
      </g>
      <g fill="#c7fbd5">
        <circle cx="78" cy="169" r="3.5" />
        <circle cx="230" cy="132" r="2.5" />
        <circle cx="154" cy="48" r="2.5" />
        <path d="m63 120 2 6 6 2-6 2-2 6-2-6-6-2 6-2zM172 30l1 4 4 1-4 1-1 4-1-4-4-1 4-1z" />
      </g>
    </svg>
  )
}

export function FeatureArt({ type }: { type: 'screen' | 'audio' | 'bluetooth' }) {
  if (type === 'audio')
    return (
      <svg viewBox="0 0 66 64" fill="none" aria-hidden="true">
        <rect x="6" y="8" width="52" height="48" rx="15" fill="#fee8c4" transform="rotate(-8 32 32)" />
        <rect
          x="14"
          y="11"
          width="47"
          height="43"
          rx="14"
          fill="#ffc879"
          stroke="#e69b49"
          strokeWidth="1.3"
        />
        <g stroke="#96521f" strokeWidth="3.6" strokeLinecap="round">
          {[7, 16, 26, 12, 20, 7].map((h, i) => (
            <path key={i} d={`M${23 + i * 5.7} ${32.5 - h / 2}v${h}`} />
          ))}
        </g>
      </svg>
    )
  if (type === 'screen')
    return (
      <svg viewBox="0 0 66 64" fill="none" aria-hidden="true">
        <rect x="4" y="6" width="54" height="41" rx="10" fill="#d6e6ff" transform="rotate(-9 31 26)" />
        <path
          d="M32 43v9l-10 3h28l-10-3v-9"
          fill="#94b8f6"
          stroke="#547cc2"
          strokeWidth="1.6"
          strokeLinejoin="round"
        />
        <rect
          x="9"
          y="11"
          width="53"
          height="36"
          rx="7"
          fill="#9bc1ff"
          stroke="#557bc1"
          strokeWidth="1.5"
        />
        <rect x="14" y="16" width="43" height="26" rx="4" fill="#dceaff" />
        <path
          d="M35 37V22m-7 7 7-7 7 7"
          stroke="#436cb7"
          strokeWidth="3.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  return (
    <svg viewBox="0 0 66 64" fill="none" aria-hidden="true">
      <circle cx="29" cy="31" r="26" fill="#d4f1df" />
      <rect
        x="11"
        y="8"
        width="44"
        height="48"
        rx="16"
        fill="#91dbb3"
        stroke="#56a47c"
        strokeWidth="1.5"
        transform="rotate(-8 33 32)"
      />
      <Bluetooth x="16" y="15" width="34" height="34" strokeWidth="2.3" color="#195d47" />
      <path
        d="M57 23q7 8 0 17M60 18q11 13 0 27"
        stroke="#54a580"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
    </svg>
  )
}

export function EmptyArt() {
  return (
    <svg aria-hidden="true" width="88" height="65" viewBox="0 0 88 65" fill="none">
      <ellipse cx="44" cy="57" rx="32" ry="4" fill="#eef2f0" />
      <path
        d="M18 34 27 17h34l9 17v18q0 4-4 4H22q-4 0-4-4z"
        fill="#e8f0ed"
        stroke="#aac4ba"
        strokeWidth="1.4"
      />
      <rect
        x="26"
        y="8"
        width="33"
        height="38"
        rx="4"
        transform="rotate(-9 26 8)"
        fill="#d4e6df"
        stroke="#a8c6b9"
        strokeWidth="1.3"
      />
      <rect
        x="32"
        y="8"
        width="29"
        height="39"
        rx="4"
        transform="rotate(7 32 8)"
        fill="white"
        stroke="#a5bfb6"
        strokeWidth="1.4"
      />
      <path d="m37 17 15 2m-16 4 11 1.5" stroke="#a9c6bb" strokeWidth="1.8" strokeLinecap="round" />
      <path
        d="M18 33h16q1 8 10 8t10-8h16v18q0 5-5 5H23q-5 0-5-5Z"
        fill="#f3f8f5"
        stroke="#a2bdb2"
        strokeWidth="1.4"
      />
      <path
        d="m12 19-4-1m7-5-3-3m61 8 4-3m-6-4 1-4"
        stroke="#8cbca6"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  )
}

export function ConnectionGlyph() {
  return (
    <div className="connection-glyph">
      <Wifi size={33} />
    </div>
  )
}
