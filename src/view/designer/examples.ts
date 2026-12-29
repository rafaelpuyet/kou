/** Finished widgets that set the level. The designer is told to match their care, not their look. */
export const WIDGET_EXAMPLES = `# Three finished widgets

They set the level of care. Do not reuse their colours, type or layout for another subject.

Electricity bill, month by month. Each month is a lit tube, as tall and as bright as what was spent. Nothing else is drawn, and no table repeats the numbers.

<style>
.tb{background:#15120e;color:#fff4dc;border-radius:26px;overflow:hidden;position:relative;padding:26px 24px 20px;--x:50%;--f:1}
.tb:before{content:"";position:absolute;inset:0;background:radial-gradient(300px 330px at var(--x) 74%,rgb(255 176 72/calc(var(--f)*.42)),transparent 72%)}
.tb>*{position:relative;margin:0}
.tb-m{font-size:17px;color:#d9c9ab}
.tb-v{font-size:clamp(52px,17vw,68px);line-height:1.02;font-weight:500;letter-spacing:-.055em;font-variant-numeric:tabular-nums}
.tb-d{font-size:17px;margin-top:6px;min-height:1.5em}
.tb-r{display:grid;grid-template-columns:repeat(12,1fr);height:220px;margin:26px -8px 0}
.tb-r button{all:unset;cursor:pointer;color:#a8987b;font-size:14px;display:grid;grid-template-rows:1fr auto;gap:12px;justify-items:center;align-items:end}
.tb-r i{width:12px;height:calc(var(--l)*180px);border-radius:9px;background:#ffb85c;opacity:calc(.22 + var(--l)*.38);transition:.18s}
.tb-r [aria-pressed=true]{color:#fff4dc;font-weight:600}
.tb-r [aria-pressed=true] i{opacity:1;background:#fff3d6;box-shadow:0 0 10px 2px #ffc46b,0 0 34px 8px rgb(255 160 50/.55)}
.tb-r :focus-visible{outline:2px solid #fff4dc;outline-offset:2px;border-radius:8px}
@media(prefers-reduced-motion:reduce){.tb-r i{transition:none}}
</style>
<div class="tb"><p class="tb-m"></p><p class="tb-v"></p><p class="tb-d" role="status"></p><div class="tb-r"></div></div>
<script>
{const w=document.querySelector(".tb"),N="January February March April May June July August September October November December".split(" "),V=[24,23,25,29,38,49,54,51,40,31,27,27],B=[26,25,24,27,35,41,43,44,38,33,30,32],q=s=>w.querySelector(s),max=Math.max(...V);
q(".tb-r").innerHTML=V.map((v,i)=>\`<button aria-label="\${N[i]}, $\${v}" style="--l:\${v/max}"><i></i>\${N[i][0]}</button>\`).join("");
const b=[...w.querySelectorAll("button")],go=i=>{const d=V[i]-B[i];q(".tb-m").textContent=N[i];q(".tb-v").textContent="$"+V[i];q(".tb-d").textContent=d?\`$\${Math.abs(d)} \${d>0?"more":"less"} than last year\`:"The same as last year";w.style.setProperty("--x",4+(i+.5)/12*92+"%");w.style.setProperty("--f",V[i]/max);b.forEach((e,j)=>e.setAttribute("aria-pressed",i===j))};
b.forEach((e,i)=>e.onclick=e.onfocus=e.onpointerenter=()=>go(i));go(6)}
</script>

A match, goal by goal. The object is the pitch, and the line is the real path of the ball. Choosing a goal replays it and moves the score.

<style>
.gl{background:#0f4a2b;color:#fff;border-radius:26px;overflow:hidden}
.gl-s{display:grid;grid-template-columns:1fr auto 16px auto 1fr;gap:12px;align-items:center;padding:20px 24px 0;font-size:17px;font-weight:500}
.gl-s span:last-child{text-align:right}.gl-s b{font:600 84px/.9 "Saira Extra Condensed",Impact,sans-serif}.gl-s i{height:7px;border-radius:2px;background:#ffffff8c}
.gl-f{perspective:700px;margin:-22px 0 -16px}.gl-f svg{display:block;width:100%;transform:rotateX(46deg) scale(.95);background:repeating-linear-gradient(90deg,#1c7a45 0 9.6%,#1a7040 9.6% 19.2%);border-radius:6px}
.gl-t{margin:0;padding:0 24px;font-size:19px;line-height:1.35;font-weight:500;min-height:3.6em;text-wrap:pretty}
.gl-m{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;padding:14px 12px 12px}
.gl-m button{all:unset;cursor:pointer;text-align:center;line-height:52px;border-radius:18px;background:#0a3a21;color:#cfe5d7;font-weight:500}
.gl-m [aria-pressed=true]{background:#fff;color:#0f4a2b}.gl-m :focus-visible{outline:2px solid #fff;outline-offset:2px}
</style>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Saira+Extra+Condensed:wght@600&display=swap">
<div class="gl"><div class="gl-s"><span>North</span><b>2</b><i></i><b>1</b><span>Harbour</span></div>
<div class="gl-f"><svg viewBox="0 0 400 260" role="img" aria-label="Path of the ball"><g fill="none" stroke="#fff" stroke-opacity=".55" stroke-width="2"><path d="M8 8h384v244H8zM200 8v244M8 66h58v128H8M392 66h-58v128h58"/><circle cx="200" cy="130" r="36"/></g><path class="p" fill="none" stroke="#fff" stroke-width="3.5" stroke-linejoin="round"/><circle class="o" r="7" fill="#fff"/></svg></div>
<p class="gl-t" role="status"></p><div class="gl-m"></div></div>
<script>
{const w=document.querySelector(".gl"),q=s=>w.querySelector(s),calm=matchMedia("(prefers-reduced-motion:reduce)").matches,G=[["12'",[[392,250],[338,112],[388,124]],"North heads in a corner at the near post.",[1,0]],["55'",[[196,196],[150,120],[118,150],[12,118]],"Harbour wins the ball in midfield and levels from outside the box.",[1,1]],["83'",[[60,130],[170,60],[290,78],[336,150],[388,138]],"End to end: three passes and North scores.",[2,1]]];
q(".gl-m").innerHTML=G.map(g=>\`<button>\${g[0]}</button>\`).join("");const b=[...w.querySelectorAll("button")],n=w.querySelectorAll("b"),p=q(".p"),o=q(".o");let id=0;
const go=(i,play)=>{const[,P,t,s]=G[i],me=++id;p.setAttribute("d","M"+P.map(c=>c.join(" ")).join("L"));q(".gl-t").textContent=t;b.forEach((e,j)=>e.setAttribute("aria-pressed",i===j));const l=p.getTotalLength(),at=k=>{const c=p.getPointAtLength(l*k);o.setAttribute("cx",c.x);o.setAttribute("cy",c.y);p.style.strokeDasharray=l*k+" "+l;if(k===1)n.forEach((e,j)=>e.textContent=s[j])};
if(!play||calm)return at(1);const t0=performance.now(),run=t=>{if(me!==id)return;const k=Math.min(1,Math.max(0,(t-t0)/(500+l*2.6)));at(k);if(k<1)requestAnimationFrame(run)};requestAnimationFrame(run)};
b.forEach((e,i)=>e.onclick=()=>go(i,true));go(2)}
</script>

A walk with a photo of each stop. The photo is the card, the type sits on the calm part of it, and the times are the only control.

<style>
.wk{position:relative;border-radius:26px;overflow:hidden;color:#fff;background:#1b2a33;height:470px}
.wk img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:0;transition:opacity .4s}
.wk:after{content:"";position:absolute;inset:35% 0 0;background:linear-gradient(transparent,#0d1a21f2 62%)}
.wk-b{position:absolute;inset:auto 0 0;padding:0 24px 20px;z-index:1}
.wk h4{font:600 34px/1.05 var(--kou-font);letter-spacing:-.03em;margin:0 0 8px;text-wrap:balance}.wk p{margin:0;font-size:17px;min-height:3em;color:#e6edf0}
.wk-h{display:flex;gap:22px;margin-top:16px}.wk-h button{all:unset;cursor:pointer;padding:12px 0;font-size:17px;font-weight:500;color:#ffffffa6;font-variant-numeric:tabular-nums}
.wk-h [aria-pressed=true]{color:#fff;box-shadow:0 2px #ffb27d}.wk-h :focus-visible{outline:2px solid #fff;outline-offset:3px}
</style>
<div class="wk"><img alt=""><div class="wk-b"><h4></h4><p role="status"></p><div class="wk-h"></div></div></div>
<script>
{const w=document.querySelector(".wk"),q=s=>w.querySelector(s),P=[["10:00","Commerce Square","Start by the river, before it fills up.","https://images.example.com/square.jpg"],["12:15","Coffee in Alfama","438 metres further, with a view of the river.","https://images.example.com/coffee.jpg"]];
q(".wk-h").innerHTML=P.map(p=>\`<button>\${p[0]}</button>\`).join("");const b=[...w.querySelectorAll("button")],go=i=>{const[,t,d,u]=P[i];q("h4").textContent=t;q("p").textContent=d;q("img").src=u;q("img").alt=t;b.forEach((e,j)=>e.setAttribute("aria-pressed",i===j))};b.forEach((e,i)=>e.onclick=()=>go(i));go(0)}
</script>`;
