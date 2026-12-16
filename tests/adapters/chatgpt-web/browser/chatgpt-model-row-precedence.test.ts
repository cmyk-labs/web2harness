import { expect, spyOn, test } from "bun:test";
import { parseDiagnosticLine, type DiagnosticRecord } from "../../../../launcher/shared/diagnostic-event.cjs";
import { assertChatGptModelFamily, selectChatGptModelFamily } from "../../../../src/adapters/chatgpt-web/browser/model-selection";

// DEV control-only observation, 2026-11-24: Latest/最新 and an explicit "6"
// coexist in one owned picker. No historical failed page DOM was recovered.
function picker(labels: string[], selected: string, description = "6 Sol High") {
  const rows = labels.map(label => ({ label, checked: label === selected, disabled: false }));
  const clicks: string[] = [];
  const menu = {
    menu: {
      getByRole: (_role: string, options: { name: RegExp; includeHidden: boolean }) => {
        expect(options.includeHidden).toBe(true);
        const matches = () => rows.filter(row => options.name.test(row.label));
        return {
          count: async () => matches().length,
          isEnabled: async () => !matches()[0]?.disabled,
          getAttribute: async (name: string) => name === "aria-checked" ? String(matches()[0]?.checked) : null,
          isVisible: async () => matches().length === 1,
          evaluateAll: async (read: (elements: { getAttribute: (name: string) => string }[]) => unknown) =>
            read(matches().map(row => ({ getAttribute: () => String(row.checked) }))),
          waitFor: async () => { expect(matches()).toHaveLength(1); },
          click: async () => {
            expect(matches()).toHaveLength(1);
            const row = matches()[0]!;
            if (row.disabled) throw new Error("Requested row is disabled");
            clicks.push(row.label);
            for (const item of rows) item.checked = item === row;
          },
        };
      },
      locator: () => ({ count: async () => 1, getAttribute: async () => "advanced" }),
    },
    slider: { evaluateAll: async () => ({ min: "0", max: "4", value: "2", descriptions: [description] }) },
  } as unknown as Parameters<typeof selectChatGptModelFamily>[0];
  return { menu, rows, clicks };
}

for (const alias of ["Latest", "最新", "최신"]) {
  test.each([alias, "6"])(`explicit 6 outranks ${alias} with %s initially selected`, async selected => {
    const p = picker([alias, "6", "GPT-5.6 Sol"], selected);
    expect(await selectChatGptModelFamily(p.menu, "6", async () => p.menu)).toBe(p.menu);
    expect(p.clicks).toEqual(selected === "6" ? [] : ["6"]);
    await assertChatGptModelFamily(p.menu, "6", "high", 2);
  });
}

test("alias-only legacy picker still requires the exact requested model and effort", async () => {
  for (const description of ["6 Sol High", "6.1 Sol High", "5.6 Sol High", "6 Sol Medium"]) {
    const p = picker(["Latest", "GPT-5.6 Sol"], "Latest", description);
    await selectChatGptModelFamily(p.menu, "6", async () => p.menu);
    const verified = assertChatGptModelFamily(p.menu, "6", "high", 2);
    if (description === "6 Sol High") await verified;
    else await expect(verified).rejects.toMatchObject({ code: "model_version_unavailable" });
    expect(p.clicks).toEqual([]);
  }
});

test("duplicate explicit rows or alias-only duplicates remain ambiguous", async () => {
  for (const labels of [["Latest", "6", "6"], ["Latest", "6", "GPT-6"], ["Latest", "最新"]]) {
    const p = picker(labels, "Latest");
    await expect(selectChatGptModelFamily(p.menu, "6", async () => p.menu))
      .rejects.toMatchObject({ code: "model_version_unavailable", retryable: false });
    expect(p.clicks).toEqual([]);
  }
});

test("an unavailable explicit row never falls back to a checked Latest alias", async () => {
  const p = picker(["Latest", "6"], "Latest");
  p.rows[1]!.disabled = true;
  await expect(selectChatGptModelFamily(p.menu, "6", async () => p.menu))
    .rejects.toMatchObject({ code: "model_version_unavailable", retryable: false });
  await expect(assertChatGptModelFamily(p.menu, "6", "high", 2))
    .rejects.toMatchObject({ code: "model_version_unavailable" });
  expect(p.clicks).toEqual([]);
});

test("final verification checks the explicit row and still rejects a wrong announcement", async () => {
  const p = picker(["Latest", "6"], "6", "6.1 Sol High");
  await selectChatGptModelFamily(p.menu, "6", async () => p.menu);
  await expect(assertChatGptModelFamily(p.menu, "6", "high", 2))
    .rejects.toMatchObject({ code: "model_version_unavailable" });
  const checkedAlias = picker(["Latest", "6"], "Latest");
  await expect(assertChatGptModelFamily(checkedAlias.menu, "6", "high", 2))
    .rejects.toMatchObject({ code: "model_version_unavailable" });
});

test("early selection ambiguity records counts without retaining option text", async () => {
  const records: DiagnosticRecord[] = [];
  const log = spyOn(console, "error").mockImplementation(line => {
    const record = parseDiagnosticLine(String(line)); if (record) records.push(record);
  });
  try {
    const p = picker(["Latest", "6", "6", "PRIVATE account label"], "Latest");
    await expect(selectChatGptModelFamily(p.menu, "6", async () => p.menu))
      .rejects.toMatchObject({ code: "model_version_unavailable" });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ event: "browser.model_family_selection_state",
      detail: { modelFamily: "6", stage: "family_radio", checks: { radio: { count: 2 } } } });
    expect(JSON.stringify(records)).not.toContain("PRIVATE");
    expect(JSON.stringify(records)).not.toContain("Latest");
  } finally { log.mockRestore(); }
});

test("explicit 5.6 and cancellation retain their existing semantics", async () => {
  const p = picker(["Latest", "6", "GPT-5.6 Sol"], "Latest", "5.6 Sol High");
  await selectChatGptModelFamily(p.menu, "5.6", async () => p.menu);
  await assertChatGptModelFamily(p.menu, "5.6", "high", 2);
  expect(p.clicks).toEqual(["GPT-5.6 Sol"]);
  const cancellation = new AbortController(); cancellation.abort();
  await expect(selectChatGptModelFamily(p.menu, "6", async () => p.menu, cancellation.signal))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(p.clicks).toEqual(["GPT-5.6 Sol"]);
});

test("a checked but disabled explicit family is unavailable even with Latest present", async () => {
  const p = picker(["Latest", "GPT-6", "GPT-6.2"], "GPT-6");
  p.rows[1]!.disabled = true;
  await expect(selectChatGptModelFamily(p.menu, "6", async () => p.menu))
    .rejects.toMatchObject({ code: "model_version_unavailable", retryable: false });
  expect(p.clicks).toEqual([]);
});
