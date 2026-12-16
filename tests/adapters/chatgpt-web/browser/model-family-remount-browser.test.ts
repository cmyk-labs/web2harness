import { expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { domChromium } from "../../../fixtures/dom-browser";
import { ChatGptBrowserWorker } from "../../../../src/adapters/chatgpt-web/browser/browser-worker";
import * as selection from "../../../../src/adapters/chatgpt-web/browser/model-selection";

type Fault = "closed" | "rebuilt" | "applied" | "twice" | "unchanged" | "disabled" | "wrong-family" | "cancel";
async function fixture(page: Page, fault: Fault) {
  await page.route("**/*", route => route.abort());
  await page.setContent(`<form><div id="prompt-textarea" contenteditable="true">Unchanged draft</div>
    <button type="button" data-tone="neutral" aria-haspopup="menu" aria-controls="picker" aria-expanded="false">High</button></form>
    <div id="foreign" role="menu"><div role="menuitemradio" aria-checked="true">6</div></div>
    <div id="picker" role="menu" hidden>
      <div data-model-picker-view="advanced"><div role="menuitemradio" aria-checked="true">Latest</div>
      <button type="button" id="six" role="menuitemradio" aria-checked="false" ${fault === "disabled" ? "disabled" : ""}>6</button></div>
      <span id="announcement">${fault === "wrong-family" ? "6.1" : "6"} High, 3 of 4.</span>
      <div role="menuitem" tabindex="0" aria-describedby="announcement"><div data-model-picker-power-slider style="width:250px;height:30px">
        <span data-orientation="horizontal" aria-disabled="false"><span data-selected="true"></span><span data-selected="true"></span><span data-selected="true"></span><span data-selected="false"></span>
        <span role="slider" aria-hidden="true" aria-valuemin="0" aria-valuemax="3" aria-valuenow="2"></span></span>
      </div></div>
    </div><script>
      window.fixture={opens:0,familyClicks:0,submissions:0};
      const control=document.querySelector('[data-tone]');
      control.onclick=()=>{window.fixture.opens++;document.querySelector('#picker').hidden=false;control.setAttribute('aria-expanded','true');};
      window.closeFixtureMenu=()=>{document.querySelector('#picker').hidden=true;control.setAttribute('aria-expanded','false');};
      document.addEventListener('click',e=>{if(e.target.id==='six'){window.fixture.familyClicks++;e.target.setAttribute('aria-checked','true');}});
      document.addEventListener('keydown',e=>{if(e.key==='Escape')window.closeFixtureMenu();});
      document.querySelector('form').onsubmit=e=>{e.preventDefault();window.fixture.submissions++;};
    </script>`);
}

for (const fault of ["closed", "rebuilt", "applied", "twice", "unchanged", "disabled", "wrong-family", "cancel"] as const)
test.skipIf(!process.env.CHATGPT_DOM_TEST_BROWSER)(`family selection handles ${fault} without replaying messages or changing the request`, async () => {
  const browser = await domChromium.launch({ executablePath: process.env.CHATGPT_DOM_TEST_BROWSER, headless: true });
  const select = selection.selectChatGptModelFamily, verify = selection.assertChatGptModelFamily;
  const abort = new AbortController();
  let attempts = 0;
  const verification = spyOn(selection, "assertChatGptModelFamily").mockImplementation((menu, family, effort, index, _settle, signal) =>
    verify(menu, family, effort, index, 300, signal));
  let selecting: ReturnType<typeof spyOn> | undefined;
  try {
    const page = await browser.newPage(); await fixture(page, fault);
    selecting = spyOn(selection, "selectChatGptModelFamily").mockImplementation(async (menu, family, activate, signal) => {
      const attempt = ++attempts, getByRole = menu.menu.getByRole.bind(menu.menu);
      const lookup = spyOn(menu.menu, "getByRole").mockImplementation((role, options) => {
        const option = getByRole(role, options), click = option.click.bind(option);
        option.click = async options => {
          // Keep real locator reads/actionability. Only injected failure deadlines
          // are shorter; production action and outer fixture deadlines are unchanged.
          if (fault === "disabled") return click({ ...options, timeout: 200 });
          if (attempt === 1 || fault === "twice") {
            if (fault === "applied") await click(options);
            if (fault === "rebuilt") await menu.menu.evaluate(e => e.replaceWith(e.cloneNode(true)));
            else if (fault !== "unchanged") await page.evaluate(() => (window as any).closeFixtureMenu());
            if (fault === "cancel") abort.abort();
            if (["rebuilt", "applied", "unchanged"].includes(fault)) throw Object.assign(new Error("Fixture model-row observation lost"), { name: "TimeoutError" });
            return click({ ...options, timeout: 200 });
          }
          return click(options);
        };
        return option;
      });
      try { return await select(menu, family, activate, signal); }
      finally { lookup.mockRestore(); }
    });
    const worker = Object.create(ChatGptBrowserWorker.prototype) as any;
    const result = worker.selectModelAndEffort(page, "gpt-5.6-sol", "high", {
      localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: true,
    }, undefined, false, "6", abort.signal);
    const success = ["closed", "rebuilt", "applied"].includes(fault);
    if (success) expect(await result).toMatchObject({ modelFamily: "6", effort: "high" });
    else await assert.rejects(result, fault === "cancel" ? { name: "AbortError" } : { code: "model_version_unavailable", retryable: false });
    expect(attempts).toBe(["unchanged", "disabled", "cancel"].includes(fault) ? 1 : 2);
    expect(await page.locator("#prompt-textarea").innerText()).toBe("Unchanged draft");
    const state = await page.evaluate(() => (window as any).fixture);
    expect(state.submissions).toBe(0);
    expect(state.familyClicks).toBe(success || fault === "wrong-family" ? 1 : 0);
    expect(await page.locator("#foreign [role=menuitemradio]").getAttribute("aria-checked")).toBe("true");
  } finally { selecting?.mockRestore(); verification.mockRestore(); await browser.close(); }
}, 30_000);
