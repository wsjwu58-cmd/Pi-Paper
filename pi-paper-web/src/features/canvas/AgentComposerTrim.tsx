/** Small, non-interactive details outside the editable area. */
export function AgentComposerTrim() {
  return (
    <svg className="vp-composer-trim" viewBox="0 0 346 32" preserveAspectRatio="none" aria-hidden>
      <path d="M3 18Q18-3 55 8T116 21Q162 24 189 9T270 15T343 19" stroke="#648357" strokeWidth=".9" fill="none" />
      {[[40, 6], [65, 11], [152, 18], [216, 3], [241, 6], [304, 24], [330, 22]].map(([x, y]) =>
        <g key={x} transform={`translate(${x} ${y})`}>
          <rect x="-1" y="0" width="2" height="4" rx=".5" fill="#d59632" />
          <ellipse cy="5" rx="2.2" ry="3" fill="#ffc128" style={{ filter: 'drop-shadow(0 0 4px #ffc02a99)' }} />
          <ellipse cy="5" rx="1.35" ry="2.25" fill="#fffee4" />
        </g>)}
      {[['15 8', -19], ['187 10', -21], ['273 16', 18]].map(([at, angle]) =>
        <g key={at} transform={`translate(${at}) rotate(${angle})`}>
          <path d="M-13 0H18" stroke="#477e5c" />
          {[0, 4, 8, 12].map(x => <path key={x} d={`M${x + 4} -3.2l-5 3.3 5.5 3`} stroke="#3a8864" strokeWidth="1.25" fill="none" />)}
          <circle r="2.5" cy="-1.6" fill="#aa3c2e" /><circle cx="-3.2" r="2.3" cy=".3" fill="#c54030" />
          <circle cx="1.5" r="2.1" cy="1.9" fill="#dc392f" /><circle cy="-1" r=".85" fill="#fff2d9" />
        </g>)}
    </svg>
  )
}

export function AgentComposerCorner({ start = false }: { start?: boolean }) {
  return (
    <svg className={start ? 'vp-compose-leaf vp-leaf-start' : 'vp-compose-leaf'} viewBox="0 0 74 46" aria-hidden>
      <path d="M1 1q31 8 53 0M71 16q-3 11 2 28" fill="none" stroke="#b1842e" strokeWidth="1.15" />
      <circle cx="15" cy="3.8" r="2" fill="#b1842e" />
      <path d="M59 14Q54 12 52 6Q47 10 40 8Q42 13 35 17Q44 15 48 19Q50 14 59 14M61 14Q61 22 56 25Q65 25 68 32Q67 24 71 21Q65 20 61 14" fill="#38755a" />
      <g fill="#a94a37"><circle cx="57" cy="12" r="3.2" /><circle cx="63" cy="11" r="3.3" /><circle cx="60.4" cy="16" r="3.3" fill="#902c32" /></g>
    </svg>
  )
}
