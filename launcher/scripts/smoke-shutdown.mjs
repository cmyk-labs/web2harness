import assert from 'node:assert/strict';

export async function runShutdownSmoke({ context, origin, out, check, errors }) {
  for (const language of ['zh-CN', 'en']) {
    const t = (zh, en) => language === 'en' ? en : zh;
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewportSize({ width: 860, height: 580 });
    await page.goto(origin);
    await page.locator('.app-shell').waitFor();
    await page.evaluate(language => window.codexWebLauncher.setLanguage(language), language);
    await page.evaluate(() => window.__fixture.emitShutdown({ status: 'stopping', stage: 'session', admissionClosed: true }));
    await page.getByRole('heading', { name: t('正在退出', 'Quitting Web2Harness'), exact: true }).waitFor();
    check(`${language}: shutdown hides normal workspace`, await page.locator('.app-shell').count() === 0);
    check(`${language}: force quit is not offered while stopping`,
      await page.getByRole('button', { name: t('强制退出', 'Force quit'), exact: true }).count() === 0);
    await page.evaluate(() => window.__fixture.emitShutdown({ status: 'failed', stage: 'session', admissionClosed: true,
      message: 'Quit failed at session: fixture persistence failure' }));
    const retry = page.getByRole('button', { name: t('重试退出', 'Retry quitting'), exact: true });
    await retry.waitFor();
    await page.getByText(t('查看详情', 'View details'), { exact: true }).click();
    check(`${language}: failure details remain available`, await page.locator('.startup-details pre').isVisible());
    await page.getByRole('button', { name: t('导出诊断包', 'Export diagnostics'), exact: true }).click();
    check(`${language}: diagnostic export stays available`, await page.evaluate(() => window.__fixture.calls.some(call => call[0] === 'exportLogs')));
    // Force quit needs an explicit second confirmation and can be cancelled.
    const force = page.getByRole('button', { name: t('强制退出', 'Force quit'), exact: true });
    await force.click();
    const confirm = page.getByRole('button', { name: t('确认强制退出', 'Confirm force quit'), exact: true });
    await confirm.waitFor();
    check(`${language}: force quit warns before acting`, await page.getByRole('group', { name: t('确认强制退出', 'Confirm force quit') })
      .getByRole('alert').isVisible());
    check(`${language}: opening the confirmation does not force quit`,
      await page.evaluate(() => !window.__fixture.calls.some(call => call[0] === 'forceQuit')));
    await page.screenshot({ path: `${out}/shutdown-force-confirm-${language}.png` });
    check(`${language}: narrow recovery fits viewport`, await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByRole('button', { name: t('取消', 'Cancel'), exact: true }).click();
    await force.waitFor();
    check(`${language}: cancel restores the force quit entry`, await confirm.count() === 0);
    await page.evaluate(() => { window.__fixture.failQuit = true; });
    await retry.click();
    await page.getByText('Fixture quit failure', { exact: true }).waitFor();
    await page.evaluate(() => { window.__fixture.failQuit = false; });
    await retry.click();
    await page.getByRole('heading', { name: t('正在退出', 'Quitting Web2Harness'), exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.__fixture.calls.filter(call => call[0] === 'quit').length), 2);
    await page.evaluate(() => window.__fixture.emitShutdown({ status: 'failed', stage: 'runtime', admissionClosed: true,
      message: 'Quit failed at runtime: fixture forced-partial' }));
    await force.click(); await confirm.click();
    await page.waitForFunction(() => window.__fixture.calls.some(call => call[0] === 'forceQuit'));
    check(`${language}: confirmed force quit calls the force-quit API once`,
      await page.evaluate(() => window.__fixture.calls.filter(call => call[0] === 'forceQuit').length === 1));
    await page.close();
    const restored = await context.newPage();
    restored.on('pageerror', error => errors.push(error.message));
    await restored.addInitScript(language => {
      window.__fixture.state.language = language;
      window.__fixture.snapshot.shutdown = { status: 'failed', stage: 'session', admissionClosed: true };
    }, language);
    await restored.goto(origin);
    await restored.getByRole('button', { name: t('重试退出', 'Retry quitting'), exact: true }).waitFor();
    check(`${language}: initial snapshot restores shutdown gate`, await restored.locator('.app-shell').count() === 0);
    await restored.close();
  }
}
