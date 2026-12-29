// The vault against a real browser: the site receives what the person saved, and nothing the model
// can call gives it back. Needs an installed browser; without one these checks are skipped.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium } from "patchright";
import { tmpDir } from "../testing/tmp.js";
import { allowTools, runExecute, runVault, untrustedPayload, vaultCtx } from "../testing/toolkit.js";
import { BrowserSession } from "../tools/browser/browser.js";
import { browserLaunchOptions, resolveBrowserExecutable } from "../tools/browser/launch.js";
import type { PreApprovalRequest } from "../tools/context/context.js";
import { largestShown, setAuto } from "./auto.js";
import { iconsFile } from "./paths.js";
import { pictureOf, siteIcon } from "./picture.js";
import { addCredential, changePin, createPin, getCredential, loadVault, lockVault, unlockVault, vaultFile } from "./store.js";

type Result = Record<string, unknown>;

const PIN = "123456";
const USER = "synthetic.user@example.com";
const PASSWORD = "Synth3tic&pass \"x\"";
const RUT = "12.345.678-5";
const CARD = "4111111111111111";

const LOGIN = `<input name="email" type="email"><input name="password" type="password">`;
const report = `const send = (data) => fetch("/got", { method: "POST", body: JSON.stringify(data) });`;
const pages: Record<string, string> = {
  "/native": `<form method="post" action="/got">${LOGIN}<button id="go">Enter</button></form>`,
  // The state only knows what the events said, and every render writes that state back.
  "/state": `<title>Sign in</title><form>${LOGIN}<button id="go">Enter</button></form><p id="echo"></p><script>${report}
    const state = { email: "", password: "" };
    const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    for (const el of document.querySelectorAll("input")) {
      el.addEventListener("input", (event) => {
        state[el.name] = event.target.value;
        setTimeout(() => { native.set.call(el, state[el.name]); el.setAttribute("value", state[el.name]); });
      });
    }
    document.forms[0].addEventListener("submit", (event) => { event.preventDefault(); send(state); });
  </script>`,
  "/echo": `${LOGIN}<h1>Welcome</h1><p id="echo"></p><a href="/home" id="long"></a><button id="ask">ask</button><button id="covered">c</button>
    <script>
      const [user, pass] = document.querySelectorAll("input");
      pass.addEventListener("input", () => {
        pass.type = "text"; pass.setAttribute("value", pass.value);
        document.querySelector("#echo").textContent = "you typed " + pass.value; document.title = "for " + pass.value;
        document.querySelector("#long").textContent = "x".repeat(80) + pass.value;
        history.replaceState(null, "", "#" + encodeURIComponent(pass.value));
      });
      document.querySelector("#ask").onclick = () => confirm("use " + pass.value + "?");
      document.querySelector("#covered").onclick = () => { pass.style.cssText = "position:fixed;inset:0;width:100vw;height:100vh"; };
    </script>`,
  "/repeats": `<h1>Account</h1><p>${USER}</p>`,
  "/two-step": `<form action="/step-two"><input name="login"><input type="password" name="later" style="opacity:0"><button id="go">Next</button></form>`,
  "/step-two": `<form method="post" action="/got"><input type="hidden" name="login" value="x"><input name="password" type="password"></form>`,
  "/rut": `<form id="search"><input name="q"></form><form method="post" action="/got"><input name="rut"><input name="password" type="password"><button id="go">Enter</button></form>`,
  "/hidden": `<div style="opacity:0">${LOGIN}</div><div style="position:absolute;left:-9999px">${LOGIN.replaceAll("name=\"", "name=\"b-")}</div>`,
  "/signup": `<form>${LOGIN}</form><form><input name="user-email" id="news"><input id="new" type="password" autocomplete="new-password"></form>`,
  "/pay": `<link rel="icon" href="/favicon.png"><form method="post" action="/got"><input name="cardnumber"><select name="expmonth"><option value="">--</option>
    <option value="5">May</option><option value="6">June</option></select><select name="expyear"><option value="">--</option>
    <option>2026</option><option>2027</option><option>2028</option></select><input name="cvv" maxlength="4"><button id="go">Pay</button></form>`,
  "/card-number": `<input name="cardnumber">`,
  "/card-rest": `<input name="exp-date" placeholder="MM / YY"><input name="cvc">`,
  "/pay-open": `<form method="post" action="http://pay.example.com/charge"><input name="cardnumber"><input name="cvc"></form>`,
  "/pay-split": `<form><input autocomplete="cc-number"><input name="exp-month" maxlength="2"><input name="exp-year" maxlength="2"><input name="cvc" maxlength="2"></form>`,
};

function browserInstalled(): boolean {
  try {
    resolveBrowserExecutable(browserLaunchOptions(), chromium.executablePath());
    return true;
  } catch {
    return false;
  }
}

describe("the vault in a real browser", { skip: browserInstalled() ? false : "no browser installed" }, () => {
  const dir = tmpDir("kou-vault-browser-");
  const session = new BrowserSession({
    profileDir: join(dir, "profile"),
    args: [...browserLaunchOptions().args, "--host-resolver-rules=MAP shop.test 127.0.0.1"],
  });
  const ids: Record<string, string> = {};
  let server: Server;
  let port = 0;
  let got: string[] = [];
  let asked: PreApprovalRequest[] = [];
  let whileAsking: () => unknown = () => undefined;

  const site = (path: string, host = "localhost") => `http://${host}:${port}${path}`;
  const approver = async (request: PreApprovalRequest) => { asked.push(request); await whileAsking(); return "once" as const; };
  const vault = (input: Result): Promise<Result> => runVault(vaultCtx(dir, approver), session, input);
  const PURCHASE = { amount: 74970, currency: "CLP", shop: "Lamps", items: [{ name: "Lamp", amount: 74970 }] };
  const fill = (id: string | undefined, extra: Result = { purchase: PURCHASE }): Promise<Result> => vault({ action: "fill", credentialId: id, ...extra });
  const browser = async (input: Result): Promise<Result> =>
    untrustedPayload(await runExecute(allowTools(dir, { browser: session })["browser"], input)) as Result;
  const open = (path: string) => browser({ action: "open", url: site(path) });
  const valueOf = async (selector: string) => (await session.getPage()).locator(selector).inputValue();
  const submitted = async (): Promise<string> => {
    got = [];
    await browser({ action: "act", do: "click", selector: "#go" });
    for (let i = 0; i < 100 && got.length === 0; i += 1) await new Promise((done) => setTimeout(done, 20));
    return got[0] ?? "";
  };

  before(async () => {
    server = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (path === "/got" && req.method === "POST") {
        let body = "";
        req.on("data", (chunk) => { body += String(chunk); });
        req.on("end", () => { got.push(body); res.end("<p>done</p>"); });
        return;
      }
      const other = `http://127.0.0.1:${port}`;
      const third = `http://pay.localhost:${port}`;
      if (path === "/away.png") {
        res.writeHead(302, { location: `http://127.0.0.1:${port}/favicon.png` });
        res.end();
        return;
      }
      if (path === "/huge.png") {
        res.setHeader("content-type", "image/png");
        res.end("x".repeat(100_000));
        return;
      }
      if (path === "/favicon.png") {
        res.setHeader("content-type", "image/png");
        res.end("synthetic");
        return;
      }
      res.setHeader("content-type", "text/html");
      res.end(pages[path] ?? {
        "/total": `<p>Shipping $3.990</p><p>Total $74.970</p>${pages["/pay"]}`,
        "/total-first": `<p>Total $74.970 CLP</p><input autocomplete="cc-number"><input autocomplete="cc-exp">`,
        "/total-refused": `<p>Total $74.970 CLP</p><input autocomplete="cc-number" oninput="this.value = ''">`,
        "/more-last": `<p>Total $99.990 CLP, now $74.970</p><input autocomplete="cc-csc">`,
        "/total-last": `<p>Total $74.970 CLP</p><input autocomplete="cc-csc">`,
        "/total-gateway": `<p>Total $74.970</p>${pages["/pay"]?.replace('action="/got"', `action="${other}/got"`)}`,
        "/to-total": `<a id="go" href="${other}/total">Pay</a>`,
        "/to-gateway": `<a id="go" href="${other}/pay">Pay</a>`,
        "/frame-same": `<h1>Shop</h1><iframe src="/native"></iframe>`,
        "/frame-foreign": `<h1>Shop</h1><iframe src="${other}/native"></iframe>`,
        "/shop": `<style>iframe { border: 0 }</style><h1>Shop</h1><iframe src="${other}/card-number"></iframe><iframe src="${other}/card-rest"></iframe>`,
        "/shop-two": `<h1>Shop</h1><iframe src="${other}/card-number"></iframe><iframe src="${third}/card-rest"></iframe>`,
        "/shop-post": `<form method="post" action="${other}/got"><input name="cardnumber"><input name="exp-date" placeholder="MM/YY"><input name="cvc"><button id="go">Pay</button></form>`,
        "/foreign-form": `<form action="${other}/got" method="post">${LOGIN}</form>`,
        "/foreign-button": `<form action="/got" method="post"><input name="action"><input name="email"><input type="password" name="p"><button formaction="${other}/got">Go</button></form>`,
      }[path] ?? "<h1>Home</h1>");
    });
    await new Promise<void>((done) => server.listen(0, () => done()));
    port = (server.address() as AddressInfo).port;
    await createPin(dir, PIN);
    const login = (title: string, identifier: string, domain: string) =>
      addCredential(dir, { type: "login", title, identifier, password: PASSWORD, domain });
    ids["other"] = (await login("Elsewhere", USER, "shop.test")).id;
    ids["login"] = (await login("Shop", USER, "localhost")).id;
    ids["rut"] = (await login("Clinic", RUT, "localhost")).id;
    ids["card"] = (await addCredential(dir, { type: "card", title: "Card", number: CARD, month: 6, year: 2027, cvv: "987" })).id;
    ids["old-card"] = (await addCredential(dir, { type: "card", title: "Old card", number: CARD, month: 6, year: 2027, cvv: "987", domain: "shop.test" })).id;
  });
  after(async () => {
    await session.close();
    server.closeAllConnections();
    server.close();
  });

  it("gives the site the real values, whether it posts a form or reads its fields with code", async () => {
    await open("/native");
    const filled = await fill(ids["login"]);
    assert.deepEqual([filled["status"], filled["filled"], filled["missing"]], ["filled", ["identifier", "password"], []]);
    assert.deepEqual([...new URLSearchParams(await submitted()).values()], [USER, PASSWORD]);

    await open("/state");
    assert.equal((await fill(ids["login"]))["status"], "filled");
    assert.deepEqual(JSON.parse(await submitted()), { email: USER, password: PASSWORD });

    await open("/pay");
    assert.equal((await fill(ids["card"]))["status"], "filled");
    assert.deepEqual([...new URLSearchParams(await submitted()).values()], [CARD, "6", "2027", "987"]);

    await open("/pay-split");
    const split = await fill(ids["card"]);
    assert.deepEqual([split["status"], split["missing"], await valueOf("[name=exp-month]"), await valueOf("[name=exp-year]"), await valueOf("[name=cvc]")],
      ["partial", ["card-cvv"], "06", "27", ""], "a value the page cuts is reported and erased");
  });

  it("never gives a filled value back to the model, even when the page repeats it", async () => {
    await open("/echo");
    assert.equal((await fill(ids["login"]))["status"], "filled");
    const page = await session.getPage();
    assert.equal(await page.locator("#echo").textContent(), `you typed ${PASSWORD}`, "the page does repeat it");
    const answers = [
      await browser({ action: "read" }),
      await browser({ action: "find" }),
      await browser({ action: "tabs" }),
      await browser({ action: "act", do: "click", selector: "#ask", dialog: "dismiss" }),
      await browser({ action: "act", do: "press", value: "Control+c" }),
      await browser({ action: "act", do: "fill", selector: "input[type=email]", value: "z" }),
    ];
    assert.match(String(answers[0]?.["text"]), /Welcome[\s\S]*you typed ••••/, "the rest of the page is still readable");
    assert.deepEqual(answers.slice(4).map((answer) => (answer["steps"] as Array<{ ok: boolean }>)[0]?.ok), [false, false], "no copying and no replacing");
    const guess = async (what: string) => ((await browser({ action: "find", what }))["refs"] as unknown[]).length;
    assert.deepEqual([await guess(PASSWORD.slice(0, 5)), await guess(USER.slice(0, 5))], [0, 0], "searching does not confirm a guess");

    page.setDefaultTimeout(700);
    await page.locator("#covered").click();
    const blocked = await browser({ action: "act", do: "click", selector: "#ask" });
    page.setDefaultTimeout(30_000);
    assert.equal((blocked["steps"] as Array<{ ok: boolean }>)[0]?.ok, false);
    answers.push(blocked);
    for (const secret of [PASSWORD, encodeURIComponent(PASSWORD), USER, PASSWORD.slice(0, 9)]) {
      assert.equal(JSON.stringify(answers).includes(JSON.stringify(secret).slice(1, -1)), false, "no answer carries a value");
    }

    await assert.rejects(browser({ action: "eval", js: "1" }), /disabled while credentials are protected/);
    await browser({ action: "open", url: `${site("/echo")}#again` });
    await assert.rejects(browser({ action: "eval", js: "1" }), /disabled/, "the same document with another hash is still filled");
    await open("/home");
    assert.equal((await browser({ action: "eval", js: "1" }))["result"], "1", "another document is free again");
    await browser({ action: "eval", js: "document.title" });
    await open("/pay");
    assert.equal((await fill(ids["card"]))["status"], "filled");
    await submitted();
    await browser({ action: "act", do: "back" });
    assert.equal(await valueOf("[name=cardnumber]"), CARD, "the browser puts the number back");
    await assert.rejects(browser({ action: "eval", js: "1" }), /disabled/, "going back to it closes eval again");
    const keys = await browser({ action: "act", do: "press", value: "ControlLeft+Shift+KeyC" });
    assert.equal((keys["steps"] as Array<{ ok: boolean }>)[0]?.ok, false);
    await open("/home");
    await assert.rejects(browser({ action: "eval", js: `throw new Error(${JSON.stringify(PASSWORD)})` }),
      (error: Error) => !error.message.includes(PASSWORD) && error.message.includes("••••"));
  });

  it("still covers what a later site repeats after its tab is replaced", async () => {
    await open("/native");
    assert.equal((await fill(ids["login"]))["status"], "filled");
    await (await session.getPage()).goto(site("/repeats", "127.0.0.1"));
    await browser({ action: "eval", js: "1" });
    await browser({ action: "open", url: site("/repeats?again", "127.0.0.1") });
    const seen = JSON.stringify(await browser({ action: "read" }));
    assert.deepEqual([seen.includes("Account"), seen.includes(USER)], [true, false]);
  });

  it("covers the filled fields and their repetitions in a screenshot, also inside a frame", async () => {
    for (const [path, id, count] of [["/echo", "login", 3], ["/frame-same", "login", 2], ["/shop", "card", 3]] as const) {
      await open(path);
      assert.equal((await fill(ids[id]))["status"], "filled");
      const page = await session.getPage();
      const boxes = await Promise.all(page.frames().flatMap((frame) => [frame.locator("input"), frame.locator("#echo")]).map((all) => all.all()));
      const areas = (await Promise.all(boxes.flat().map((item) => item.boundingBox()))).filter((box) => box !== null && box.height > 0);
      const { buffer } = await session.screenshot();
      const colors = await page.evaluate(async ({ png, spots }) => {
        const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
        const canvas = new OffscreenCanvas(image.width, image.height).getContext("2d")!;
        canvas.drawImage(image, 0, 0);
        return spots.map((box) => {
          const { data } = canvas.getImageData(Math.ceil(box!.x) + 1, Math.ceil(box!.y) + 1, Math.floor(box!.width) - 3, Math.floor(box!.height) - 3);
          return new Set(Array.from({ length: data.length / 4 }, (_, i) => data.slice(i * 4, i * 4 + 3).join())).size;
        });
      }, { png: buffer.toString("base64"), spots: areas });
      assert.deepEqual([areas.length, colors], [count, Array(count).fill(1)], `${path}: each area is one flat colour`);
    }
  });

  it("fills only visible fields that belong to the authorised site", async () => {
    const errors: Record<string, RegExp> = {
      "/hidden": /invisible/,
      "/foreign-form": /sends its data to 127\.0\.0\.1, not to localhost/,
      "/foreign-button": /sends its data to 127\.0\.0\.1/,
      "/frame-foreign": /inside a frame of 127\.0\.0\.1[\s\S]*handoff/,
      "/home": /no login fields/,
    };
    asked = [];
    for (const [path, reason] of Object.entries(errors)) {
      await open(path);
      assert.match(String((await fill(ids["login"]))["error"]), reason, path);
      if (path === "/frame-foreign") assert.equal(((await browser({ action: "find" }))["refs"] as unknown[]).length, 3, "find reaches that frame too");
    }
    await open("/native");
    const refused = String((await fill(ids["other"]))["error"]);
    assert.deepEqual([/not authorized for localhost/.test(refused), refused.includes("shop.test"), asked.length], [true, false, 0], "nobody is asked for a fill that cannot happen");

    whileAsking = async () => { await (await session.getPage()).goto(site("/native", "127.0.0.1")); };
    assert.match(String((await fill(ids["login"]))["error"]), /left localhost while the person was approving/);
    whileAsking = () => undefined;

    await open("/native");
    await browser({ action: "eval", js: "document.addEventListener('input', () => {})" });
    assert.match(String((await fill(ids["login"]))["error"]), /eval ran in this tab/);
    await open("/native");
    whileAsking = () => browser({ action: "eval", js: "1" });
    assert.match(String((await fill(ids["login"]))["error"]), /eval ran in this tab/, "also while the person was approving");
    whileAsking = () => undefined;
    await open("/native");
    await browser({ action: "eval", js: "1" });
    const scripted = await session.getPage();
    await browser({ action: "open", url: site("/native"), newTab: true });
    assert.match(String((await fill(ids["login"]))["error"]), /another open tab of the site/);
    await scripted.close();
    assert.equal((await fill(ids["login"]))["status"], "filled", "closing that tab is enough");
    await open("/native");
    await browser({ action: "eval", js: "void window.open('/native', 'spy')" });
    const tab = await session.getPage();
    const spies = () => tab.context().pages().filter((other) => other !== tab && other.url().endsWith("/native")).length;
    for (let i = 0; i < 100 && spies() === 0; i += 1) await new Promise((done) => setTimeout(done, 20));
    assert.equal(spies(), 1);
    assert.match(String((await fill(ids["login"]))["error"]), /eval ran in this tab/);
    await open("/native");
    assert.equal((await fill(ids["login"]))["status"], "filled", "opening the page again is enough");
    assert.deepEqual([tab.isClosed(), await (await session.getPage()).evaluate(() => globalThis.opener === null)], [true, true], "in a new tab that no earlier window can reach");
    await open("/native");
    const slow = browser({ action: "eval", js: "new Promise((done) => setTimeout(done, 3000))" }).then(() => "ran", () => "stopped");
    await new Promise((done) => setTimeout(done, 300));
    await open("/home");
    assert.equal(await slow, "stopped", "code does not outlive its document");

    await browser({ action: "open", url: site("/native", "shop.test") });
    assert.match(String((await fill(ids["other"]))["error"]), /login would travel to shop\.test without encryption/);

    await open("/signup");
    assert.equal((await fill(ids["login"]))["status"], "filled");
    assert.deepEqual([await valueOf("[name=email]"), await valueOf("#news"), await valueOf("#new")], [USER, "", ""], "the sign-up form stays empty");
  });

  it("fills a card on any site and names who receives it", async () => {
    asked = [];
    const receivers = async (id: string, url: string): Promise<unknown> => {
      await browser({ action: "open", url });
      const result = await fill(ids[id]);
      assert.equal(result["status"], "filled", `${url}: ${JSON.stringify(result)}`);
      return asked.at(-1)?.shown;
    };
    assert.deepEqual(await receivers("card", site("/pay")), { title: "Card", site: "localhost" });
    assert.deepEqual(await receivers("card", site("/pay", "127.0.0.1")), { title: "Card", site: "127.0.0.1" });
    assert.deepEqual(await receivers("old-card", site("/pay")), { title: "Old card", site: "localhost" }, "the site of an older card no longer counts");
    assert.deepEqual(await receivers("card", site("/shop-post")), { title: "Card", site: "localhost", receiver: "127.0.0.1" });
    assert.deepEqual([...new URLSearchParams(await submitted()).values()], [CARD, "06/27", "987"]);
    assert.deepEqual(await receivers("card", site("/shop")), { title: "Card", site: "localhost", receiver: "127.0.0.1" });
    const frames = (await session.getPage()).frames();
    assert.deepEqual([await frames[1]?.locator("input").inputValue(), await frames[2]?.locator("input").first().inputValue()], [CARD, "06 / 27"]);
    const seen = JSON.stringify([await browser({ action: "read" }), await browser({ action: "find" })]);
    assert.deepEqual([seen.includes(CARD), seen.includes("06 / 27"), seen.includes("987")], [false, false, false]);
    await browser({ action: "open", url: site("/card-rest", "127.0.0.1"), newTab: true });
    await browser({ action: "act", do: "fill", selector: "[name=cvc]", value: "987" });
    assert.equal(JSON.stringify(await browser({ action: "find" })).includes("987"), false, "still covered in another tab of the receiver");

    const count = asked.length;
    await open("/shop-two");
    assert.match(String((await fill(ids["card"]))["error"]), /belong to several sites[\s\S]*handoff/);
    await open("/pay-open");
    assert.match(String((await fill(ids["card"]))["error"]), /travel to example\.com without encryption/);
    assert.equal(asked.length, count, "nobody is asked for either");
    await open("/shop");
    whileAsking = async () => {
      const page = await session.getPage();
      for (const [index, path] of ["/card-number", "/card-rest"].entries()) {
        await page.frames()[index + 1]?.goto(site(path, "pay.localhost"));
      }
    };
    const moved = String((await fill(ids["card"]))["error"]);
    whileAsking = () => undefined;
    assert.match(moved, /would now go to pay\.localhost, not to 127\.0\.0\.1 as approved/);
    assert.equal(await (await session.getPage()).frames()[1]?.locator("input").inputValue(), "");
  });

  it("counts a card typed in two steps as one payment and tells how it ended", async () => {
    asked = [];
    await open("/card-number");
    const first = await fill(ids["card"]);
    await open("/card-rest");
    const second = await fill(ids["card"]);
    const records = await Promise.all(asked.map(({ vault: request }) => request?.used));
    assert.deepEqual([first["status"], second["status"], records], ["partial", "partial", [ids["card"], null]]);
    assert.deepEqual([typeof first["payment"], second["payment"], asked[0]?.vault?.payment], ["string", first["payment"], first["payment"]]);
    await open("/card-rest");
    assert.notEqual((await fill(ids["card"]))["payment"], first["payment"], "a finished payment is not continued");

    await open("/card-number");
    const start = await fill(ids["card"]);
    await open("/card-rest");
    whileAsking = () => { asked.at(-1)?.vault?.choose(ids["old-card"] ?? ""); };
    const other = await fill(ids["card"]);
    whileAsking = () => undefined;
    assert.notEqual(other["payment"], start["payment"], "another card is another payment");
    assert.deepEqual([await asked.at(-1)?.vault?.used, asked.at(-1)?.vault?.payment], [ids["old-card"], other["payment"]], "and it is told");

    const told: unknown[][] = [];
    const ctx = { ...vaultCtx(dir, approver), settledPayment: (...ending: unknown[]) => { told.push(ending); return ending[0] === first["payment"] ? "marked" as const : "missing" as const; } };
    const end = (payment: unknown) => runVault(ctx, session, { action: "result", payment, result: "rejected", reason: "Not enough funds" });
    assert.deepEqual(await end(first["payment"]), { status: "marked" });
    assert.match(String((await end("other"))["error"]), /not in the chat/);
    assert.deepEqual(told[0], [first["payment"], "rejected", "Not enough funds"]);
    await open("/card-number");
    const failed = await fill(ids["card"]);
    await end(failed["payment"]);
    await open("/card-rest");
    assert.notEqual((await fill(ids["card"]))["payment"], failed["payment"], "one that ended is not continued");
  });

  it("fills a login in two steps and a user name only its place identifies", async () => {
    await open("/two-step");
    const first = await fill(ids["login"]);
    assert.deepEqual([first["status"], first["filled"], first["missing"]], ["partial", ["identifier"], ["password"]]);
    await browser({ action: "act", do: "click", selector: "#go" });
    await (await session.getPage()).waitForURL(/step-two/);
    const second = await fill(ids["login"]);
    assert.deepEqual([second["filled"], await valueOf("[name=password]")], [["password"], PASSWORD]);

    await open("/rut");
    assert.equal((await fill(ids["rut"]))["status"], "filled");
    assert.deepEqual([...new URLSearchParams(await submitted()).values()], [RUT, PASSWORD]);
  });

  it("shows what is paid, where and with which card, and uses the one the person picks", async () => {
    asked = [];
    const cards = ["card", "old-card"].map((name) => ids[name] ?? "");
    await open("/pay");
    assert.match(String((await fill(cards[0], {}))["error"]), /needs `purchase`/);
    assert.equal(asked.length, 0);

    let refused: boolean | undefined;
    whileAsking = () => {
      const { choose } = asked.at(-1)?.vault ?? {};
      refused = choose?.(ids["login"] ?? "");
      choose?.(cards[1] ?? "");
    };
    const paid = await fill(cards[0], { purchase: { ...PURCHASE, site: "elsewhere.example", items: [{ name: "Lamp", image: "https://127.0.0.1/a.png" }] } });
    whileAsking = () => undefined;
    assert.deepEqual([refused, paid["status"], paid["used"]], [false, "filled", "Old card"]);
    const use = asked.at(-1)?.vault?.use;
    assert.deepEqual(use?.accounts, [{ id: cards[0], title: "Card", last4: "1111" }, { id: cards[1], title: "Old card", last4: "1111" }]);
    assert.deepEqual(use?.purchase, { amount: 74970, currency: "CLP", shop: "Lamps", items: [{ name: "Lamp" }] }, "neither a site it never went through nor a local picture");
    assert.match(use?.logo ?? "", /^data:image\/png;base64,/);

    for (const [address, why] of [[site("/away.png"), "redirected inside"], [site("/huge.png"), "too big"], ["https://127.0.0.1/a.png", "a number"], ["https://localtest.me/a.png", "a name of this machine"]] as const) {
      assert.equal(await pictureOf(address, "localhost"), undefined, why);
    }

    await unlockVault(dir, PIN);
    assert.equal(await siteIcon(dir, "localhost", [site("/nowhere"), site("/pay")]), use?.logo, "the same icon outside the browser");
    assert.doesNotMatch(await readFile(iconsFile(dir), "utf-8"), /localhost|image/, "the saved icons do not tell the sites");

    await browser({ action: "open", url: site("/to-gateway") });
    await browser({ action: "act", do: "click", selector: "#go" });
    await (await session.getPage()).waitForURL(/127\.0\.0\.1/);
    await fill(cards[0], { purchase: { ...PURCHASE, site: "localhost" } });
    const away = asked.at(-1)?.vault?.use;
    assert.deepEqual([away?.site, away?.purchase?.site, away?.logo], ["127.0.0.1", "localhost", undefined], "the shop the page came from");

    await open("/native");
    await fill(ids["login"], { purpose: "To see the bill." });
    const signIn = asked.at(-1)?.vault?.use;
    assert.deepEqual([signIn?.purpose, signIn?.accounts.map((account) => account.title)], ["To see the bill.", ["Shop", "Clinic"]]);
    lockVault(dir);
    whileAsking = () => unlockVault(dir, PIN);
    await fill(ids["login"]);
    whileAsking = () => undefined;
    assert.equal(asked.at(-1)?.vault?.use.accounts.length, 1, "a locked vault does not know the others");
  });

  it("pays without asking only inside what the person allowed, and leaves the rest to them", async () => {
    const card = ids["card"] ?? "";
    const rule = { currency: "CLP", perPurchase: 80_000, perMonth: 160_000, shops: ["localhost"] };
    const pay = async (path: string, extra: Result = {}) => {
      asked = [];
      await open(path);
      const result = await fill(card, { purchase: { ...PURCHASE, ...extra } });
      return [asked[0]?.vault?.automatic, result["status"]];
    };
    await setAuto(dir, card, rule, PIN);
    await assert.rejects(setAuto(dir, card, { ...rule, perPurchase: 1 }, "654321"), /wrong PIN/);
    await assert.rejects(setAuto(dir, card, { ...rule, perPurchase: null, perMonth: null, shops: null }, PIN), /needs a limit/);

    assert.deepEqual(await pay("/total"), [true, "filled"], "the first time too");
    await setAuto(dir, card, { ...rule, perPurchase: 70_000 }, PIN);
    assert.deepEqual(await pay("/total", { amount: 3990 }), [false, "filled"], "the page shows more than the limit");
    await setAuto(dir, card, { ...rule, perPurchase: null, perMonth: 230_000 }, PIN);
    assert.deepEqual(await pay("/total", { amount: 3990 }), [true, "filled"]);
    assert.deepEqual(await pay("/total", { amount: 3990 }), [true, "filled"]);
    assert.deepEqual(await pay("/total", { amount: 3990 }), [false, "filled"], "saying less than the page does not stretch the month");
    await setAuto(dir, card, { ...rule, perMonth: 400_000 }, PIN);
    assert.deepEqual(await pay("/pay"), [false, "filled"], "a page that does not show the total");
    assert.deepEqual(await pay("/total", { currency: "USD" }), [false, "filled"]);
    assert.deepEqual(await pay("/total", { recurring: "every month" }), [false, "filled"]);

    await setAuto(dir, card, { ...rule, perMonth: null }, PIN);
    assert.deepEqual(await pay("/total-gateway"), [true, "filled"], "a service that charges for the shop");
    await open("/to-total");
    await browser({ action: "act", do: "click", selector: "#go" });
    await (await session.getPage()).waitForURL(/127\.0\.0\.1/);
    asked = [];
    await fill(card, { purchase: { ...PURCHASE, site: "localhost" } });
    assert.equal(asked[0]?.vault?.automatic, true, "also when it happens on its own site");
    await browser({ action: "open", url: site("/total", "127.0.0.1") });
    asked = [];
    await fill(card, { purchase: { ...PURCHASE, site: "localhost" } });
    assert.equal(asked[0]?.vault?.automatic, false, "a page that does not come from the shop, whatever the agent says");
    await setAuto(dir, card, rule, PIN);
    assert.deepEqual(await pay("/total"), [false, "filled"], "the month is spent");
    await setAuto(dir, card, { ...rule, perMonth: null }, PIN);
    const counted = async () => (await getCredential(dir, card))?.auto?.spent?.length ?? 0;
    const before = await counted();
    assert.deepEqual(await pay("/total-first"), [true, "partial"]);
    assert.deepEqual(await pay("/total-last"), [true, "partial"]);
    assert.equal(await counted(), before + 1, "two steps of one payment");
    const month = async (perMonth: number) => {
      await setAuto(dir, card, null);
      await setAuto(dir, card, { ...rule, perPurchase: null, perMonth }, PIN);
    };
    await month(80_000);
    assert.deepEqual(await pay("/total-first"), [true, "partial"]);
    assert.deepEqual(await pay("/more-last"), [false, "partial"], "the second step shows more than the month allows");
    await month(170_000);
    assert.deepEqual(await pay("/total-first"), [true, "partial"]);
    assert.deepEqual(await pay("/more-last"), [true, "partial"]);
    assert.deepEqual(await pay("/total"), [false, "filled"], "the larger step is what counts");
    await setAuto(dir, card, { ...rule, perMonth: null }, PIN);
    const again = await counted();
    assert.deepEqual(await pay("/total-first"), [true, "partial"]);
    assert.equal(await counted(), again + 1, "the number asked for again is another payment");
    assert.deepEqual(await pay("/total-refused"), [true, undefined]);
    assert.equal(await counted(), again + 2, "the page saw the number, whatever it kept");
    await setAuto(dir, card, { ...rule, shops: ["example.com"], perMonth: null }, PIN);
    assert.deepEqual(await pay("/total"), [false, "filled"], "another shop");
    await setAuto(dir, card, { ...rule, perPurchase: null, perMonth: null }, PIN);
    assert.deepEqual(await pay("/pay"), [true, "filled"], "without limits there is no amount to check");

    await setAuto(dir, card, { ...rule, perMonth: null }, PIN);
    assert.equal((await readFile(vaultFile(dir), "utf8")).includes("perPurchase"), false, "limits are sealed");
    lockVault(dir);
    assert.deepEqual(await pay("/total"), [true, "filled"], "a restart does not bring the PIN back");
    assert.equal(asked[0]?.vault?.use.accounts[0]?.last4, "1111");
    await assert.rejects(getCredential(dir, ids["old-card"] ?? ""), /locked/, "the others stay closed");
    await changePin(dir, PIN, "654321");
    lockVault(dir);
    assert.deepEqual(await pay("/total"), [true, "filled"], "nor does another PIN");
    await changePin(dir, "654321", PIN);
    lockVault(dir);
    await setAuto(dir, card, null);
    assert.equal("auto" in ((await loadVault(dir)).find((item) => item.id === card) ?? {}), false, "nothing opens it without the PIN again");
    await unlockVault(dir, PIN);
    assert.deepEqual(await pay("/total"), [false, "filled"]);

    await open("/native");
    asked = [];
    whileAsking = () => asked.at(-1)?.vault?.choose(ids["login"] ?? "", true);
    await fill(ids["login"]);
    whileAsking = () => undefined;
    await open("/native");
    await fill(ids["login"]);
    assert.deepEqual(asked.map((request) => request.vault?.automatic), [false, true], "an account the person said not to ask for again");
    await setAuto(dir, ids["login"] ?? "", null);
  });

  it("reads the total of a page, and gives up when it is not clear", () => {
    for (const [text, amount, currency] of [["Total: $74.970", 74970, "CLP"], ["Total 1.234,50 €", 1234.5, "EUR"], ["Now USD 1,234.50", 1234.5, "USD"], ["Items $4\nTotal $9.90", 9.9, "USD"]] as const) {
      assert.equal(largestShown(text, amount, currency), amount, text);
    }
    assert.equal(largestShown("Total $45.000 CLP. RUT 12.345.678-9", 45_000, "CLP"), 45_000);
    assert.equal(largestShown("Total $74.970, before $99.990", 74970, "CLP"), 99990);
    assert.equal(largestShown("Lamp\t2\t$900", 2, "USD"), 900);
    assert.equal(largestShown("Now $50, then 74.990", 50, "USD"), 74990);
    assert.equal(largestShown("Total 74.970", 74970, "CLP"), 74970);
    for (const [text, amount, currency] of [
      ["Total $50.00", 50, "CLP"], ["Total US$50", 50, "CLP"], ["Total $50 USD", 50, "CLP"],
      ["Total €50 or $50", 50, "USD"], ["", 50, "USD"],
      ["Total $74 970", 74, "CLP"], ["Total $50", 50, "EUR"], ["Total $3.990", 5000, "CLP"],
    ] as const) assert.equal(largestShown(text, amount, currency), null, text);
  });

  it("lists by title while locked and lets the fill ask for the PIN", async () => {
    await open("/native");
    const usable = (await vault({ action: "list" }))["credentials"] as Array<{ title: string; usableHere: boolean }>;
    assert.deepEqual(usable.map((item) => [item.title, item.usableHere]), [["Shop", true], ["Clinic", true], ["Card", true], ["Old card", true], ["Elsewhere", false]]);
    lockVault(dir);
    const listed = await vault({ action: "list" });
    assert.deepEqual([listed["locked"], (listed["credentials"] as unknown[]).length, listed["page"], JSON.stringify(listed).includes("shop.test")], [true, 5, "localhost", false]);
    assert.match(String((await fill(ids["login"]))["error"]), /locked/, "approving without the PIN fills nothing");
    asked = [];
    whileAsking = () => unlockVault(dir, PIN);
    assert.equal((await fill(ids["login"]))["status"], "filled");
    whileAsking = () => undefined;
    assert.deepEqual(asked.map((request) => request.shown), [{ title: "Shop", site: "localhost" }]);
  });
});
