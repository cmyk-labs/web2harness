import { setWindowFixtureSize } from './window-fixture-size.mjs';

export async function runRuntimeParametersSmoke({ context, origin, out, check, errors }) {
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.getByRole('region', { name: '概览', exact: true }).waitFor();
  await page.getByRole('navigation').getByRole('button', { name: '运行参数', exact: true }).click();
  await page.getByRole('region', { name: '运行参数', exact: true }).waitFor();
  const select = name => page.getByLabel(name, { exact: true });
  const save = () => page.getByRole('button', { name: '保存设置', exact: true });
  const budget = name => select(name).textContent();
  const compaction = name => select(`${name} 自动压缩`).textContent();
  // The fixture account is Pro: the web-safe default publishes 111.2k windows compacting at 95k.
  const restarted = '已保存，运行服务已重启。请重启使用 Web 模型的 Codex，使新的上下文预算生效。';
  check('Queue timeout offers 120 minutes', await select('排队超时').locator('option[value="120"]').count() === 1);
  await page.locator('.content').evaluate(el => { el.scrollTop = 0; });
  check('The save bar stays in view while the form scrolls', await page.locator('.settings-save-bar').evaluate(el => {
    const bar = el.getBoundingClientRect(), view = document.querySelector('.content').getBoundingClientRect();
    return getComputedStyle(el).position === 'sticky' && bar.bottom <= view.bottom + 1 && bar.top >= view.top;
  }));
  check('No retention hint while the tab target exceeds concurrency', await page.locator('.runtime-hint').count() === 0);
  await select('Web 同时执行数').selectOption('5');
  check('Retention hint and unsaved state appear when tabs do not exceed concurrency', await page.locator('.runtime-hint').count() === 1
    && await page.getByText('有未保存的修改', { exact: true }).isVisible());
  await page.getByRole('button', { name: '撤销修改', exact: true }).click();
  check('Revert restores saved values and clears the unsaved state', await select('Web 同时执行数').inputValue() === '4'
    && await page.locator('.runtime-hint').count() === 0 && await page.getByText('有未保存的修改', { exact: true }).count() === 0
    && await page.getByRole('button', { name: '撤销修改', exact: true }).count() === 0);
  await page.getByRole('button', { name: '查看任务队列', exact: true }).click();
  await page.getByRole('region', { name: '运行控制', exact: true }).waitFor();
  check('The scheduling section links to the task queue', await page.locator('.request-queue').count() === 1);
  await page.getByRole('navigation').getByRole('button', { name: '运行参数', exact: true }).click();
  await page.getByRole('region', { name: '运行参数', exact: true }).waitFor();
  const files = page.getByRole('switch',{name:'超长上下文用文件发送',exact:true});
  check('Web-safe budget is the default with read-only Pro values',
    await page.getByRole('radio',{name:'网页安全预算（推荐）',exact:true}).isChecked()
    && await budget('低（即时）') === '111.2' && await budget('中 / 高 / 极高') === '111.2' && await budget('Pro') === '112.2'
    && await compaction('低（即时）') === '95' && await compaction('中 / 高 / 极高') === '95'
    && await page.locator('.context-budget-settings input').count() === 0
    && (await page.locator('.context-budget-notes').innerText()).includes('网页安全预算'));
  check('Context and conversation settings share one section', await files.count() === 1
    && await page.getByRole('radiogroup',{name:'ChatGPT 对话复用',exact:true}).count() === 1
    && await page.getByRole('radiogroup',{name:'ChatGPT 历史记录',exact:true}).count() === 1);
  await page.locator('.context-budget-settings').screenshot({path:out+'/budget-web-zh.png'});
  await page.getByRole('radio',{name:'标准预算',exact:true}).click();
  check('Standard preview uses the native 80k and 272k windows with 90% compaction', await budget('低（即时）') === '80'
    && await budget('中 / 高 / 极高') === '272' && await compaction('中 / 高 / 极高') === '244.8'
    && (await page.locator('.context-budget-notes').innerText()).includes('90%'));
  await page.locator('.context-budget-settings').screenshot({path:out+'/budget-zh.png'});
  // The fixture user turned the file fallback off; triple appears only once the draft turns it on.
  check('Triple budget waits for the file fallback', await page.getByRole('radio',{name:'三倍预算（实验性）',exact:true}).count() === 0);
  await files.click();
  await page.getByRole('radio',{name:'三倍预算（实验性）',exact:true}).click();
  check('Triple preview uses 240k and 816k without changing persisted choice', await budget('低（即时）') === '240'
    && await budget('中 / 高 / 极高') === '816' && await page.evaluate(() => !window.__fixture.state.experimentalContextTripleBudget));
  await files.click();
  check('Turning the file fallback off returns a triple draft to web-safe', await page.getByRole('radio',{name:'网页安全预算（推荐）',exact:true}).isChecked()
    && await page.getByRole('radio',{name:'三倍预算（实验性）',exact:true}).count() === 0);
  await files.click();
  await page.getByRole('radio',{name:'三倍预算（实验性）',exact:true}).click();
  await page.evaluate(() => { window.__fixture.failBudgetSave = true; });
  await save().click();await page.getByRole('alert').filter({hasText:'Fixture budget save failed'}).waitFor();
  check('Failed budget transaction preserves the selected mode', await budget('低（即时）') === '240');
  await page.evaluate(() => { window.__fixture.failBudgetSave = false; window.__fixture.holdQueueSave = true; });
  await save().click();
  check('Saving context settings says the runtime restarts', await page.getByRole('button',{name:'正在应用并重启运行服务…',exact:true}).isVisible());
  await page.evaluate(() => { window.__fixture.holdQueueSave = false; window.__fixture.releaseQueueSave(); });
  await page.getByText(restarted,{exact:true}).waitFor();
  check('One save sends only changed context settings and retains fixed windows', await page.evaluate(() => {
    const calls=window.__fixture.calls.filter(c=>c[0]==='saveRuntimeSettings'), call=calls.at(-1);
    return JSON.stringify(call[1])===JSON.stringify({contextBudget:'triple',experimentalContextFiles:true})
      && window.__fixture.state.contextWindows.fast===80000 && window.__fixture.state.contextWindows.standard===272000
      && window.__fixture.calls.filter(c=>c[0]==='setContextBudget'||c[0]==='setContextFiles').length===0;
  }));
  await page.getByRole('radio',{name:'网页安全预算（推荐）',exact:true}).click();
  check('Web-safe selection restores the 111.2k preview', await budget('中 / 高 / 极高') === '111.2');
  await page.getByRole('radio',{name:'每轮新建',exact:true}).click();
  await page.getByRole('radio',{name:'保存到历史',exact:true}).click();
  await save().click();await page.getByText(restarted,{exact:true}).waitFor();
  check('Budget, conversation reuse and history apply in one transaction', await page.evaluate(() => {
    const call=window.__fixture.calls.filter(c=>c[0]==='saveRuntimeSettings').at(-1), s=window.__fixture.state;
    return JSON.stringify(call[1])===JSON.stringify({contextBudget:'web',experimentalFreshConversationPerTurn:true,useSavedChats:true})
      && s.contextBudget==='web' && s.experimentalFreshConversationPerTurn && s.useSavedChats;
  }));
  await page.getByRole('radio',{name:'继续已有对话',exact:true}).click();
  await page.getByRole('radio',{name:'临时聊天',exact:true}).click();
  await save().click();await page.getByText('已保存，运行服务已重启并生效。',{exact:true}).waitFor();
  check('Current execution defaults remain visible', await select('标签页保留数量').inputValue() === '5'
    && await select('空闲标签保留时间').inputValue() === '30' && await select('网页无进展超时').inputValue() === '5'
    && await select('附件处理超时').inputValue() === '2');
  check('Manual-only settings are absent in automatic mode', await select('普通请求提交超时').count() === 0);
  check('Advanced retry choices start collapsed', !await page.locator('.runtime-advanced').evaluate(el => el.open));
  await select('标签页保留数量').selectOption('12');
  await select('附件处理超时').selectOption('10');
  await page.locator('.runtime-advanced summary').click();
  await select('失败重试次数').selectOption('0');
  check('Editing leaves persisted values alone', await page.evaluate(() => window.__fixture.state.runtimeParameters.retainedTabTarget === 5));
  await save().click(); await page.getByText('已保存并生效', { exact: true }).waitFor();
  check('One save includes execution and scheduling values', await page.evaluate(() => {
    const call = window.__fixture.calls.filter(c => c[0] === 'saveQueueSettings').at(-1);
    return call[1].maxConcurrent === 4 && call[3].retainedTabTarget === 12 && call[3].attachmentMinutes === 10 && call[3].maxRetries === 0
      && call[4].retainedTabTarget === 'user' && call[4].attachmentMinutes === 'user' && call[4].maxRetries === 'user';
  }));
  await select('空闲标签保留时间').selectOption('120');
  await page.getByRole('navigation').getByRole('button', { name: '偏好设置', exact: true }).click();
  await page.getByRole('dialog', { name: '有未保存的修改' }).waitFor();
  await page.getByRole('button', { name: '继续编辑', exact: true }).click();
  check('Unsaved execution choices survive cancelled navigation', await select('空闲标签保留时间').inputValue() === '120');
  await page.evaluate(() => { window.__fixture.failQueueSave = true; });
  await save().click(); await page.getByRole('alert').filter({ hasText: 'Fixture queue save failed' }).waitFor();
  check('Save failure preserves execution draft', await select('空闲标签保留时间').inputValue() === '120');
  await page.evaluate(() => { window.__fixture.failQueueSave = false; window.__fixture.patch({ requestSchedulingRevision: 10 }); });
  await save().click(); await page.getByRole('alert').filter({ hasText: 'Queue settings changed' }).waitFor();
  check('Revision conflicts do not overwrite runtime settings', await page.evaluate(() => window.__fixture.state.runtimeParameters.idleTabMinutes === 30));
  await page.getByRole('navigation').getByRole('button', { name: '偏好设置', exact: true }).click();
  await page.getByRole('button', { name: '放弃修改', exact: true }).click();
  await page.getByRole('region', { name: '偏好设置', exact: true }).waitFor();
  await page.getByRole('navigation').getByRole('button', { name: '运行参数', exact: true }).click();
  await page.getByRole('region', { name: '运行参数', exact: true }).waitFor();
  check('Discard returns to saved execution values', await select('空闲标签保留时间').inputValue() === '30');
  await page.getByRole('button', { name: '恢复默认值', exact: true }).click();
  check('Restore defaults remains an unsaved edit', await select('标签页保留数量').inputValue() === '5'
    && await page.evaluate(() => window.__fixture.state.runtimeParameters.retainedTabTarget === 12));
  check('Reset provenance is retained with the unsaved draft', await page.evaluate(() => {
    const draft = JSON.parse(localStorage.getItem('web2harness.runtimeParametersDraft.v1'));
    return Object.keys(draft.parameterEdits).length === 7 && Object.values(draft.parameterEdits).every(source => source === 'default');
  }));
  await save().click(); await page.getByText('已保存并生效', { exact: true }).waitFor();
  check('Restore sends explicit default intent for every runtime parameter', await page.evaluate(() => {
    const call = window.__fixture.calls.filter(c => c[0] === 'saveQueueSettings').at(-1);
    return Object.values(call[4]).every(source => source === 'default') && Object.keys(call[4]).length === 7;
  }));
  await select('空闲标签保留时间').selectOption('60');
  await select('空闲标签保留时间').selectOption('30');
  check('An explicit choice equal to the default remains saveable', await save().isEnabled());
  await save().click(); await page.getByText('已保存并生效', { exact: true }).waitFor();
  check('Explicit numeric default is marked user, not inferred default', await page.evaluate(() => {
    const call = window.__fixture.calls.filter(c => c[0] === 'saveQueueSettings').at(-1);
    return call[3].idleTabMinutes === 30 && call[4].idleTabMinutes === 'user';
  }));
  await page.getByRole('button', { name: '恢复默认值', exact: true }).click();
  check('Restoring only provenance remains saveable even when all numbers match', await save().isEnabled());
  await save().click(); await page.getByText('已保存并生效', { exact: true }).waitFor();
  await page.screenshot({ path: out + '/parameters-zh.png', fullPage: true });
  await page.evaluate(() => window.__fixture.patch({ browserInteractionMode: 'manual' }));
  await select('普通请求提交超时').waitFor();
  check('Manual request submission offers 600 seconds', await select('普通请求提交超时').locator('option[value="600"]').count() === 1);
  check('Manual submission defaults and supported controls are scoped', await select('普通请求提交超时').inputValue() === '60'
    && await select('压缩请求提交超时').inputValue() === '120' && await select('附件处理超时').count() === 0);
  check('Manual interaction explains its fixed budget and keeps only chat history editable',
    (await page.locator('.context-budget-settings').innerText()).includes('手动交互（Zero Risk）使用固定的手动档位预算')
    && await page.locator('.context-budget-table').count() === 0
    && await page.getByRole('switch',{name:'超长上下文用文件发送',exact:true}).isDisabled()
    && await page.getByRole('radio',{name:'每轮新建',exact:true}).isDisabled()
    && await page.getByRole('radio',{name:'保存到历史',exact:true}).isEnabled());
  await select('普通请求提交超时').selectOption('300'); await select('压缩请求提交超时').selectOption('600');
  await save().click(); await page.getByText('已保存并生效', { exact: true }).waitFor();
  check('Manual timeout values save together', await page.evaluate(() => window.__fixture.state.runtimeParameters.manualSubmitSeconds === 300 && window.__fixture.state.runtimeParameters.manualCompactionSubmitSeconds === 600));
  await page.screenshot({ path: out + '/parameters-manual-zh.png', fullPage: true });
  await page.evaluate(() => window.__fixture.patch({ browserInteractionMode: 'automatic' }));
  await page.locator('.language-toggle').click();
  await page.getByRole('region', { name: 'Runtime parameters', exact: true }).waitFor();
  check('Existing save feedback follows language changes', await page.getByText('Saved and applied', { exact: true }).isVisible()
    && await page.getByText('已保存并生效', { exact: true }).count() === 0);
  check('Runtime parameter labels follow English locale', await select('Attachment processing timeout').count() === 1 && await select('Idle tab retention').count() === 1);
  await page.locator('.context-budget-settings').screenshot({path:out+'/budget-en.png'});
  await page.screenshot({ path: out + '/parameters-en.png', fullPage: true });
  await setWindowFixtureSize(page, { width: 900, height: 600 });
  await page.waitForTimeout(350);
  check('Small desktop window retains controls without horizontal overflow', await page.locator('.content').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await page.locator('.context-budget-settings').screenshot({path:out+'/budget-small.png'});
  await page.screenshot({ path: out + '/parameters-small.png', fullPage: true });
  await page.close();
}
