// Reproduction contributed by @alexalok in PR #730.
import { expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { domChromium as chromium } from "../../../fixtures/dom-browser";
import { ChatGptBrowserWorker } from "../../../../src/adapters/chatgpt-web/browser/browser-worker";
import { CHATGPT_WEB_MODEL_ID } from "../../../../src/adapters/chatgpt-web/model";
import { readChatGptUsageModel } from "../../../../src/adapters/chatgpt-web/limits";
import { assertChatGptModelFamily, selectChatGptModelFamily } from "../../../../src/adapters/chatgpt-web/browser/model-selection";
import { activateChatGptEffortMenu, chatGptEffortSlider } from "../../../../src/browser/session";

test("family selection gives each action, advanced view and final confirmation its own allowance", async () => {
  for (const confirmed of [true, false]) {
    let now = 0, observations = 0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const action = async (options: { timeout: number }) => {
      expect(options.timeout).toBe(60_000); now += 59_000;
    };
    const trigger = { filter() { return this; }, count: async () => 1, click: action };
    const powerView = { count: async () => 1, getAttribute: async () => "simple", locator: () => trigger };
    const option = {
      count: async () => 1, isEnabled: async () => true, getAttribute: async (name: string) => name === "aria-checked" ? "false" : null, click: action,
      waitFor: async (options: unknown) => { expect(options).toEqual({ state: "visible", timeout: 30_000 }); now += 29_000; },
      evaluateAll: async (read: (rows: unknown[]) => unknown) => {
        now += ++observations === 1 ? 14_000 : 500;
        return read([{ getAttribute: () => String(confirmed && observations > 1) }]);
      },
    };
    const menu = { menu: { getByRole: () => option, locator: () => powerView } };
    try {
      const result = selectChatGptModelFamily(menu as never, "6", async () => { now += 119_000; return menu as never; });
      if (confirmed) {
        expect(await result).toBe(menu as never);
        expect(now).toBe(280_500);
      } else {
        await expect(result).rejects.toMatchObject({ code: "model_version_unavailable", retryable: false });
        expect(now).toBe(281_000);
      }
    } finally { clock.mockRestore(); }
  }
});

for (const initial of ["Latest", "6"]) {
  test.skipIf(!process.env.CHATGPT_DOM_TEST_BROWSER)(`owned explicit 6 wins over Latest in a real DOM picker (${initial} selected)`, async () => {
    const browser = await chromium.launch({ executablePath: process.env.CHATGPT_DOM_TEST_BROWSER, headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(`<form><div id="prompt-textarea" contenteditable="true">Draft</div>
        <button type="button" data-tone="neutral" aria-haspopup="menu" aria-controls="owned" aria-expanded="false">High</button></form>
        <div id="owned" role="menu" hidden><div data-model-picker-view="simple">
          <div id="simple"><div role="menuitem" data-model-picker-view-toggle="true">6 High</div>
            <div role="menuitem" aria-describedby="status"><span id="status">6 Sol High</span>
              <div data-model-picker-power-slider style="height:20px;width:200px">
                <span role="slider" aria-valuemin="0" aria-valuemax="4" aria-valuenow="2"></span>
              </div></div></div>
          <div id="advanced" aria-hidden="true" inert hidden>
            <div role="menuitemradio" aria-checked="${initial === "Latest"}">Latest</div>
            <div role="menuitemradio" aria-checked="${initial === "6"}">6</div>
            <div role="menuitemradio" aria-checked="false">GPT-5.6 Sol</div>
          </div></div></div>
        <div role="menu"><div role="menuitemradio" aria-checked="true">6</div></div>
        <script>
          window.modelClicks = [];
          const control = document.querySelector('button'), menu = document.querySelector('#owned');
          const simple = document.querySelector('#simple'), advanced = document.querySelector('#advanced');
          const view = menu.querySelector('[data-model-picker-view]');
          control.onclick = () => { menu.hidden = false; control.setAttribute('aria-expanded', 'true'); };
          simple.querySelector('[data-model-picker-view-toggle]').onclick = () => {
            view.setAttribute('data-model-picker-view', 'advanced'); simple.hidden = true;
            advanced.hidden = false; advanced.inert = false; advanced.setAttribute('aria-hidden', 'false');
          };
          for (const row of advanced.children) row.onclick = () => {
            window.modelClicks.push(row.textContent);
            for (const other of advanced.children) other.setAttribute('aria-checked', String(other === row));
            view.setAttribute('data-model-picker-view', 'simple'); simple.hidden = false;
            advanced.hidden = true; advanced.inert = true; advanced.setAttribute('aria-hidden', 'true');
          };
        </script>`);
      const control = page.locator('button');
      const activate = () => activateChatGptEffortMenu(page, control, { settleMs: 500 });
      const selected = await selectChatGptModelFamily(await activate(), "6", activate);
      await assertChatGptModelFamily(selected, "6", "high", 2);
      expect(await page.evaluate(() => (window as any).modelClicks)).toEqual(initial === "6" ? [] : ["6"]);
      expect(await page.locator('#prompt-textarea').innerText()).toBe('Draft');
      await page.locator('#status').evaluate(el => { el.textContent = '6.1 Sol High'; });
      await assert.rejects(assertChatGptModelFamily(selected, "6", "high", 2),
        { code: "model_version_unavailable" });
    } finally { await browser.close(); }
  }, 15_000);
}

// Mirrors ChatGPT's power picker as captured live on 2026-09-29 (English, Pro account): the slider
// announcement reads only "Pro, 5 of 5." and the model version appears in the "Select model"
// header as <span>6</span><span data-maximum>Pro</span>. Older pickers announced "6 Pro, 5 of 5.".
type Picker = {
  /** Header version per slider value; null removes the header like older pickers. */
  header: ((value: number) => string) | null;
  /** Slider announcement per effort label and slider value. */
  status: (effort: string, value: number) => string;
};

const PICKERS = {
  current: { header: (value: number) => value === 4 ? "6" : "5.6", status: (effort: string, value: number) => effort + ", " + (value + 1) + " of 5." },
  legacy: { header: null, status: (effort: string, value: number) => (value === 4 ? "6 " : "5.6 ") + effort + ", " + (value + 1) + " of 5." },
  future: { header: (value: number) => value === 4 ? "7" : "5.6", status: (effort: string, value: number) => effort + ", " + (value + 1) + " of 5." },
  versionless: { header: () => "", status: (effort: string, value: number) => effort + ", " + (value + 1) + " of 5." },
  conflicting: { header: (value: number) => value === 4 ? "6" : "5.6", status: (effort: string, value: number) => (value === 4 ? "5.6 " : "") + effort + ", " + (value + 1) + " of 5." },
} satisfies Record<string, Picker>;

const FIXTURE = `<form><div id="prompt-textarea" contenteditable="true">Draft</div>
  <button type="button" data-tone="neutral" aria-haspopup="menu" aria-controls="picker" aria-expanded="false">Medium</button></form>
  <div id="picker" role="menu" aria-label="Select ChatGPT model" hidden>
    <div data-model-picker-view="simple">
      <div aria-hidden="false" data-active="true">
        <div data-explicit-model="false">
          <div role="menuitem" aria-hidden="false" aria-label="Select model" data-model-picker-view-toggle="true" tabindex="0">
            <div data-menu-row-content="true"><span><span><span id="header-version"></span><span id="header-effort" data-accent="true"></span><svg></svg></span></span></div>
          </div>
          <span aria-hidden="true"><span>Consumes usage limits faster</span></span>
        </div>
        <span aria-live="polite" id="status" role="status"></span>
        <span id="hint">Use Left and Right arrow keys to adjust power</span>
        <div role="menuitem" aria-describedby="status hint" aria-label="Power" data-reasoning-slider="true" tabindex="-1">
          <div data-menu-row-content="true"><span><div data-model-picker-power-slider style="height:30px;width:250px"></div></span></div>
        </div>
      </div>
      <div aria-hidden="true" data-active="false" inert>
        <span>Locked, opens access options</span>
        <div role="menuitemradio" aria-checked="true" data-model-selected="true" tabindex="-1"><div data-menu-row-content="true"><span>Latest</span></div></div>
        <div role="menuitemradio" aria-checked="false" tabindex="-1"><div data-menu-row-content="true"><span>GPT-5.6 Sol</span></div></div>
        <div role="menuitemradio" aria-checked="false" tabindex="-1"><div data-menu-row-content="true"><div><span>GPT-5.5</span><span>Leaving on October 14</span></div></div></div>
      </div>
    </div>
  </div>
  <script>
    const efforts = ["Instant", "Medium", "High", "Extra High", "Pro"];
    const control = document.querySelector("button"), menu = document.querySelector("#picker");
    let value = 1;
    function render() {
      document.querySelector("[data-model-picker-power-slider]").innerHTML = '<span data-orientation="horizontal" aria-disabled="false">'
        + efforts.map((_, i) => '<span data-selected="' + (i <= value) + '"></span>').join("")
        + '<span role="slider" aria-hidden="true" aria-valuemin="0" aria-valuemax="4" aria-valuenow="' + value + '"></span></span>';
      document.querySelector("#status").textContent = window.pickerStatus(efforts[value], value);
      if (window.pickerHeader === null) document.querySelector("[data-model-picker-view-toggle]")?.remove();
      else {
        document.querySelector("#header-version").textContent = window.pickerHeader(value);
        document.querySelector("#header-effort").textContent = efforts[value];
      }
    }
    control.onclick = () => {
      menu.hidden = false; control.setAttribute("aria-expanded", "true"); control.textContent = "Thinking effort"; render();
    };
    document.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        menu.hidden = true; control.setAttribute("aria-expanded", "false"); control.textContent = efforts[value];
      } else if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
        value = Math.max(0, Math.min(4, value + (event.key === "ArrowRight" ? 1 : -1))); render(); event.preventDefault();
      }
    });
  </script>`;

async function selectGpt6Pro(picker: Picker) {
  const browser = await chromium.launch({ executablePath: process.env.CHATGPT_DOM_TEST_BROWSER, headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5_000);
    const config = "<script>window.pickerHeader = " + (picker.header ? picker.header.toString() : "null")
      + "; window.pickerStatus = " + picker.status.toString() + ";</script>";
    await page.setContent(config + FIXTURE);
    const worker = Object.create(ChatGptBrowserWorker.prototype) as any;
    try {
      const mode = await worker.selectModelAndEffort(page, CHATGPT_WEB_MODEL_ID, "max", {
        localToolsEnabled: false, solAvailable: true, extraHighAvailable: true, proAvailable: true,
      }, undefined, true, "6");
      return { ok: true, label: mode.selection.label, usageModel: mode.usageModel, draft: await page.locator("#prompt-textarea").innerText() };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error), draft: await page.locator("#prompt-textarea").innerText() };
    }
  } finally {
    await browser.close();
  }
}

test.skipIf(!process.env.CHATGPT_DOM_TEST_BROWSER)("GPT-6 Pro is verified from the current picker header when the slider announces only the effort", async () => {
  expect(await selectGpt6Pro(PICKERS.current)).toEqual({ ok: true, label: "Pro", usageModel: "gpt-6-pro", draft: "Draft" });
}, 60_000);

test.skipIf(!process.env.CHATGPT_DOM_TEST_BROWSER)("GPT-6 Pro is still verified from the older versioned slider announcement", async () => {
  expect(await selectGpt6Pro(PICKERS.legacy)).toEqual({ ok: true, label: "Pro", usageModel: "gpt-6-pro", draft: "Draft" });
}, 60_000);

for (const scenario of ["future", "versionless", "conflicting"] as const)
test.skipIf(!process.env.CHATGPT_DOM_TEST_BROWSER)("GPT-6 Pro fails closed when the picker's model evidence is " + scenario, async () => {
  const result = await selectGpt6Pro(PICKERS[scenario]);
  expect(result.ok).toBe(false);
  expect(result.message).toContain("ChatGPT model 6 could not be selected and verified");
  expect(result.draft).toBe("Draft");
}, 60_000);

test.skipIf(!process.env.CHATGPT_DOM_TEST_BROWSER)("model evidence excludes inactive and foreign picker headers and rejects multiple active headers", async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHATGPT_DOM_TEST_BROWSER, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<div role="menu" id="owned">
      <div data-model-picker-view-toggle="true" id="active"><div data-menu-row-content>
        <span>6</span><span>Pro</span><span hidden>5.6</span>
      </div></div>
      <div role="menuitem" aria-describedby="status"><span role="slider"></span></div>
      <span id="status">Pro, 5 of 5.</span>
      <div hidden><div data-model-picker-view-toggle="true">5.6 Pro</div></div>
      <div inert><div data-model-picker-view-toggle="true">5.6 Pro</div></div>
      <div aria-hidden="true"><div data-model-picker-view-toggle="true">5.6 Pro</div></div>
      <div style="display:none"><div data-model-picker-view-toggle="true">5.6 Pro</div></div>
      <div role="menu"><div data-model-picker-view-toggle="true">5.6 Pro</div></div>
    </div><div role="menu"><div data-model-picker-view-toggle="true">5.6 Pro</div></div>`);
    const slider = page.getByRole("slider");
    expect(await readChatGptUsageModel(slider, true)).toBe("gpt-6-pro");
    await page.locator("#active").evaluate(element => element.setAttribute("hidden", ""));
    expect(await readChatGptUsageModel(slider, true)).toBe("pro-unknown");
    await page.locator("#active").evaluate(element => {
      element.removeAttribute("hidden");
      element.after(element.cloneNode(true));
    });
    await assert.rejects(readChatGptUsageModel(slider, true), /multiple active model headers/);
  } finally {
    await browser.close();
  }
}, 60_000);


// Observed Chinese power picker on 2026-10-08: a Pro response may show only the
// composer Stop button for over a minute before mounting an assistant group.
test.skipIf(!process.env.CHATGPT_DOM_TEST_BROWSER)("localized generation controls keep Pro DOM grace live without accepting unrelated stop buttons", async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHATGPT_DOM_TEST_BROWSER, headless: true });
  try {
    const worker = Object.create(ChatGptBrowserWorker.prototype) as any;
    for (const label of ["Stop", "停止"]) {
      const page = await browser.newPage();
      await page.setContent('<form data-chatgpt-composer><button type="button" aria-label="' + label + '">■</button></form>'
        + '<div data-turn-key="owned"><div data-user-message-bubble>Test</div></div>');
      expect((await worker.submissionDomState(page)).visibleStopButtonCount).toBe(1);
      await page.evaluate(() => setTimeout(() => {
        document.querySelector('[data-turn-key]')!.insertAdjacentHTML("beforeend", '<div data-conversation-role="assistant">Ready</div>');
        document.querySelector("button")!.remove();
      }, 500));
      const result = await worker.waitForNewAssistantTurn(page, { initialTurnIdentities: [], domCache: {} }, Date.now() + 5_000, undefined, undefined, 50);
      expect(result.identity).toBe("group:assistant:owned");
      await page.close();
    }
    const page = await browser.newPage();
    await page.setContent('<button type="button" aria-label="停止">Unrelated</button>'
      + '<form data-chatgpt-composer><button type="button" aria-label="停止" hidden>Hidden</button></form>');
    expect((await worker.submissionDomState(page)).visibleStopButtonCount).toBe(0);
    await assert.rejects(worker.waitForNewAssistantTurn(page, { initialTurnIdentities: [], domCache: {} }, Date.now() + 5_000, undefined, undefined, 0),
      /did not expose its assistant turn/);
  } finally { await browser.close(); }
}, 30_000);

test.skipIf(!process.env.CHATGPT_DOM_TEST_BROWSER)("model observation respects its settle budget when a picker closes or remounts", async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHATGPT_DOM_TEST_BROWSER, headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(30_000);
    await page.setContent(`<div role="menu"><div role="menuitemradio" aria-checked="true">Latest</div>
      <div role="menuitem" aria-describedby="status"><span id="status">6 Extra High</span>
      <div data-model-picker-power-slider style="height:20px;width:200px" hidden>
        <span role="slider" aria-valuemin="0" aria-valuemax="4" aria-valuenow="3"></span>
      </div></div></div>`);
    const menu = { method: "already-open", menu: page.getByRole("menu"), ...chatGptEffortSlider(page) } as const;
    const started = performance.now();
    const missing = await assertChatGptModelFamily(menu, "6", "xhigh", 3, 150).catch(error => error);
    expect(missing).toMatchObject({ code: "model_version_unavailable" });
    expect(performance.now() - started).toBeLessThan(2_000);
    await page.evaluate(() => setTimeout(() => document.querySelector('[data-model-picker-power-slider]')!.removeAttribute('hidden'), 100));
    await assertChatGptModelFamily(menu, "6", "xhigh", 3, 1_000);
    await page.locator('#status').evaluate(element => { element.textContent = '5.6 Extra High'; });
    const changed = await assertChatGptModelFamily(menu, "6", "xhigh", 3).catch(error => error);
    expect(changed).toMatchObject({ code: "model_version_unavailable" });
  } finally { await browser.close(); }
}, 10_000);

test.skipIf(!process.env.CHATGPT_DOM_TEST_BROWSER)("upstream 1035: expand the owned older list and select the renamed row by title", async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHATGPT_DOM_TEST_BROWSER, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<div role="menu"><div data-model-picker-view="advanced">
      <div role="menuitemradio" aria-checked="true">GPT-6.2</div>
      <div role="menuitem" aria-expanded="false" onclick="this.setAttribute('aria-expanded','true');older.hidden=false">Older models</div>
      <div id="older" hidden><div role="menuitemradio" aria-checked="false" onclick="this.setAttribute('aria-checked','true')">
      <div data-menu-row-content><div><span>GPT-5.6</span><span>Retiring soon</span></div></div></div></div>
      </div></div>`);
    const menu = { menu: page.getByRole("menu") } as Awaited<ReturnType<typeof activateChatGptEffortMenu>>;
    await selectChatGptModelFamily(menu, "5.6", async () => menu, AbortSignal.timeout(5000));
    assert.equal(await page.locator("#older [role=menuitemradio]").getAttribute("aria-checked"), "true");
  } finally { await browser.close(); }
}, 20000);

test.skipIf(!process.env.CHATGPT_DOM_TEST_BROWSER)("Radix activation uses Enter and a disabled explicit family cannot be replaced by a plain row", async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHATGPT_DOM_TEST_BROWSER, headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(`<div role="menu"><div data-model-picker-view="advanced">
      <div role="menuitemradio" tabindex="-1" data-radix-collection-item="" aria-checked="false"
        onkeydown="if(event.key==='Enter')this.setAttribute('aria-checked','true')">GPT-5.6</div>
      </div></div>`);
    const menu = { menu: page.getByRole("menu") } as Awaited<ReturnType<typeof activateChatGptEffortMenu>>;
    await selectChatGptModelFamily(menu, "5.6", async () => menu, AbortSignal.timeout(5000));
    await page.locator("[data-model-picker-view]").evaluate(element => {
      element.insertAdjacentHTML("beforeend", '<div role="menuitemradio" aria-disabled="true" aria-checked="false">GPT-5.6 Sol</div>');
    });
    await assert.rejects(selectChatGptModelFamily(menu, "5.6", async () => menu), { code: "model_version_unavailable" });
  } finally { await browser.close(); }
}, 20000);
