/** Look of an approval card. The designer writes only what goes inside; the app draws the buttons under it. */
export const APPROVAL_KIT_CSS = `
:root{--soft:color-mix(in srgb,#f1f0ec 8%,transparent);--ink:#f1f0ec;--ink-2:#aba8a0;--clay:#e3a680;--card:#252523}
[data-theme=light]{--soft:color-mix(in srgb,#1d1d1b 5%,transparent);--ink:#1d1d1b;--ink-2:#66635c;--clay:#93492a;--card:#fff}
.k{color:var(--ink);font-size:15px;line-height:1.45;overflow-wrap:anywhere;container-type:inline-size}
.k p,.k h4,.k h5,.k ul{margin:0;padding:0}.k .in{padding:4px 4px 0}
.k h4{font-size:22px;line-height:1.2;font-weight:600;letter-spacing:-.02em;text-wrap:balance}
.k .sub{color:var(--ink-2);margin-top:6px}
.k .sheet{background:var(--soft);margin-top:18px;border-radius:18px;padding:20px}
.k .to{display:flex;gap:12px;align-items:center}.k .to b{font-weight:500}.k small{display:block;color:var(--ink-2);font-size:14px}
.k .face{width:42px;height:42px;border-radius:50%;display:grid;place-items:center;font-weight:600;color:#fff;background:#4a6a8a;flex:none}
.k .to+.to{margin-top:12px}.k .faces{display:flex}.k .faces .face+.face{margin-left:-12px;box-shadow:0 0 0 3px var(--card)}
.k .face:nth-child(2){background:#8a5a4a}.k .face:nth-child(3){background:#4d7a5e}
.k h5{font-size:18px;font-weight:600;letter-spacing:-.012em;margin:18px 0 8px}.k .txt{white-space:pre-wrap}
.k .term{background:#0f1512;color:#d9e6dc;margin-top:18px;border-radius:18px;padding:18px 20px;font:14px/1.65 var(--kou-font-mono);white-space:pre-wrap}
.k .term b{color:#8fd6a5;font-weight:400}.k .term em{color:#f0c27b;font-style:normal}
.k .week{display:grid;grid-template-columns:repeat(7,1fr);margin-top:20px;text-align:center;font-size:14px;color:var(--ink-2)}
.k .week b{display:grid;place-items:center;width:38px;height:38px;margin:6px auto 0;font-size:16px;font-weight:500;color:var(--ink)}
.k .week .on b{background:var(--clay);color:var(--card);border-radius:50%;font-weight:600}
.k .slot{margin-top:16px;display:grid;grid-template-columns:48px 1fr;gap:0 12px;font-size:14px;color:var(--ink-2);font-variant-numeric:tabular-nums}
.k .slot>span{min-height:34px}.k .slot .ev{grid-column:2;grid-row:1/3;border-radius:14px;padding:12px 15px;background:color-mix(in srgb,var(--clay) 20%,var(--card));color:var(--ink);font-size:15px}
.k .ev b{font-weight:600;display:block}
.k .files{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin-top:20px;list-style:none;font-size:14px;line-height:1.3}
.k .files li{margin:0}.k .files i{display:block;aspect-ratio:4/5;border-radius:6px 22px 6px 6px;background:var(--soft);color:var(--ink-2);margin-bottom:10px;padding:18% 14%;font-style:normal;font-weight:600}
.k .files i::after{content:"";display:block;height:44%;margin-top:14%;background:repeating-linear-gradient(currentColor 0 2px,transparent 2px 9px);opacity:.28}
.k .post{margin-top:18px;border-radius:18px;overflow:hidden;background:var(--soft)}
.k .post img{display:block;width:100%;height:230px;object-fit:cover;border-radius:0}.k .post p{padding:18px 20px 20px;font-size:17px;line-height:1.4;white-space:pre-wrap}
.k img:not([src]){display:none}
.k .rows{display:grid;gap:12px;margin-top:18px}.k .rows>div{display:grid;gap:1px}
.k details{border:0;background:none;padding:0;margin:14px 0 0}.k summary{font-weight:500;color:var(--clay)}.k details[open]>summary{margin-bottom:10px}
.k .in+details,.k .rows+details{margin-inline:4px}
@container (max-width:360px){.k h4{font-size:20px}.k .files{gap:10px}.k .week b{width:34px;height:34px}}
`;
