import qrcode from "qrcode-generator";
import { useMemo } from "react";

interface QrCodeProps {
  text: string;
  label: string;
  size?: number;
}

function qrPath(text: string): { count: number; d: string } {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const segments: string[] = [];
  for (let row = 0; row < count; row += 1) {
    let col = 0;
    while (col < count) {
      if (!qr.isDark(row, col)) {
        col += 1;
        continue;
      }
      const start = col;
      while (col < count && qr.isDark(row, col)) col += 1;
      const width = col - start;
      segments.push(`M${start} ${row}h${width}v1h-${width}z`);
    }
  }
  return { count, d: segments.join("") };
}

export function QrCode({ text, label, size = 180 }: QrCodeProps) {
  const matrix = useMemo(() => qrPath(text), [text]);
  return (
    <div className="qr-frame" data-theme="light" role="img" aria-label={label} style={{ width: size, height: size }}>
      <svg viewBox={`0 0 ${matrix.count} ${matrix.count}`} shapeRendering="crispEdges">
        <title>{label}</title>
        <path d={matrix.d} fill="currentColor" />
      </svg>
    </div>
  );
}
