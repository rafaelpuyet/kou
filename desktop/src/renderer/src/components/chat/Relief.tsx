const points = Array.from({ length: 160 }, (_, i) => ({
  x: (i * 743 + i * i * 11) % 1601,
  y: (i * 151 + i * i * 17) % 907,
}));

function Laurel() {
  return (
    <g className="laurel">
      <path fill="none" stroke="currentColor" strokeWidth="2" d="M0 0Q-146 -42 -170 -264" />
      {Array.from({ length: 7 }, (_, i) => {
        const t = (i + 1) / 8;
        const x = -292 * t + 122 * t * t;
        const y = -84 * t - 180 * t * t;
        return (
          <path
            key={x}
            transform={`translate(${x} ${y}) rotate(${-52 + t * 50}) scale(${1.15 - 0.32 * t})`}
            d="M0 0Q-6 -32 -48 -55Q-41 -12 0 0M0 0Q32 -10 33 -56Q1 -38 0 0"
          />
        );
      })}
      <path d="M-170 -261Q-200 -302 -179 -336Q-153 -302 -170 -261" />
    </g>
  );
}

export function Relief() {
  return (
    <div className="paper-light" aria-hidden="true">
      <svg
        aria-hidden="true"
        className="paper-sky"
        viewBox="0 0 1600 900"
        preserveAspectRatio="xMaxYMid slice"
        fill="currentColor"
      >
        <g className="orbit">
          <circle cx="1470" cy="190" r="121" />
          <circle cx="1470" cy="190" r="131" strokeDasharray="1 7" strokeWidth="5" />
          <circle cx="1470" cy="190" r="235" />
          <path d="M932 0Q1188 303 1600 179M1148 0Q1402 99 1557 456M1366 168L1427 221L1470 190L1531 110L1570 141" />
          <path d="M0 620Q290 506 506 721T932 900M335 900Q324 710 537 614L553 541L623 509L641 559L710 520" />
        </g>
        <g className="stars">
          {points.map(({ x, y }) => (
            <circle key={`${x}-${y}`} cx={x} cy={y} r={x % 3 === 0 ? 1.7 : 1} />
          ))}
          {[
            [1366, 168],
            [1427, 221],
            [1531, 110],
            [1570, 141],
            [537, 614],
            [553, 541],
            [641, 559],
            [710, 520],
          ].map(([x, y]) => (
            <circle key={x} cx={x} cy={y} r="3.5" />
          ))}
        </g>
        <g className="star-glow" opacity=".4">
          <path d="M1470 163Q1471 189 1496 190Q1471 191 1470 217Q1469 191 1444 190Q1469 189 1470 163M623 494Q624 508 638 509Q624 510 623 524Q622 510 608 509Q622 508 623 494" />
          <path d="M1328 300a27 27 0 1 0 36 36a31 31 0 0 1-36-36" />
        </g>
        <g transform="translate(1330 924) scale(-1.35 1.35)">
          <Laurel />
        </g>
        <g transform="translate(649 952) scale(1.6 1.6)">
          <Laurel />
        </g>
      </svg>
    </div>
  );
}
