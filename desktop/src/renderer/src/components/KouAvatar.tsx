import perseus from "./perseus.json";

// First entry is the default identity: ink in light, paper in dark. The rest distinguish instances.
const FILLS = [
  "var(--face-ink)",
  "var(--avatar-earth)",
  "var(--avatar-sage)",
  "var(--avatar-plum)",
  "var(--avatar-ochre)",
];

function hashIdentity(identity: string): number {
  let hash = 0;
  for (let index = 0; index < identity.length; index += 1) {
    hash = (31 * hash + identity.charCodeAt(index)) & 0x7fffffff;
  }
  return hash;
}

interface AvatarProps {
  identity: string;
  size?: number;
  className?: string;
}

export function KouAvatar({ identity, size = 40, className }: AvatarProps) {
  const seed = hashIdentity(identity || "kou");
  const index = seed % FILLS.length;
  const fill = identity.toLowerCase() === "kou" ? "var(--accent)" : FILLS[index];
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      className={["kou-avatar", className].filter(Boolean).join(" ")}
      aria-hidden="true"
      shapeRendering="geometricPrecision"
      style={{ flexShrink: 0, color: fill }}
      fill="currentColor"
    >
      {/* Perseus in profile, with a winged cap and an open cheek guard. */}
      <path d={perseus.helmet} />
      <path d={perseus.face} />
      <path className="kou-wing" d={perseus.wing} />
    </svg>
  );
}

export function KouWordmark({ size = 22 }: { size?: number }) {
  return (
    <span className="kou-wordmark" style={{ fontSize: size }}>
      kou
    </span>
  );
}
