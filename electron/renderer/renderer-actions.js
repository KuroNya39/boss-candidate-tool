// renderer-actions.js —— 由原 renderer.js 第 817–1008 行按顺序拆分；加载顺序即文件排列顺序，请勿调整
//
// ===== 按钮事件 =====

// 启动提取管道。主进程若已有任务运行中会返回 { error }，此时回到初始态并提示，
// 避免用户误以为已开始运行而卡在运行态（连点「开始」或取消后未完全收尾时触发）。
async function startPipeline(opts) {
  const res = await window.electronAPI.startExtraction(opts);
  if (res?.error) {
    showToast(res.error, 'warning', 4000);
    showState('state-initial');
    return false;
  }
  return true;
}

// 开始
btnStart.addEventListener('click', async () => {
  const count = parseInt(countInput.value, 10);
  if (!count || count < 1) {
    countInput.focus();
    return;
  }

  // 获取选中的来源
  const activeToggle = document.querySelector('.toggle-btn.active');
  selectedSource = activeToggle ? activeToggle.dataset.source : 'chat';

  // 开始前的 Chrome 预检：没运行则自动启动 Chrome（连不上时由下方「Chrome 未连接」提示）；
  // 没装 Chrome 则提示。曾经的「边用边跑」模式已移除，Chrome 在跑就直接用当前窗口继续，不再询问重启。
  //
  // 预检全程给按钮挂加载态：ensureChromeOpen 可能要拉起 Chrome、retryCdpConnection 还要等重连，
  // 这几秒里按钮必须看得出在忙、且点不动，否则用户会重复点击（§8 loading = 转圈 + 真禁用，文字不变）。
  // 放在 finally 里收尾，本段任何一条 return / 抛错路径都能还原。
  setLoading(btnStart, true);
  try {
    const st = await window.electronAPI.ensureChromeOpen();
    if (st && !st.ok) {
      await confirmDialog({
        title: '未找到 Chrome',
        message: st.message || '没有在常见位置找到 Chrome。请先打开 Chrome，开启远程调试后使用。',
        okText: '知道了',
        showCancel: false,
      });
      return;
    }
    if (st && st.launched) {
      // 软件刚自动拉起 Chrome，先触发一次重连；连不上就交给下方统一的
      // 「Chrome 未连接」提示（请检查连接状态、允许远程调试），不再单独弹「Chrome 已启动」。
      await window.electronAPI.retryCdpConnection();
    }

    // CDP 未连接（黄点连接中 / 红点出错）时先弹窗提醒，避免直接进运行页干等后才报错
    const cdp = await updateCdpStatus();
    if (cdp && cdp.state !== 'connected') {
      await confirmDialog({
        title: 'Chrome 未连接',
        message: '请检查软件连接状态，并允许 Chrome 远程调试。',
        okText: '知道了',
        showCancel: false,
      });
      return;
    }
  } catch (e) {
    // 预检失败不阻塞，继续（Chrome 若真没开，主进程启动流程里也会兜底自动拉起）
  } finally {
    setLoading(btnStart, false);
  }

  // 目标岗位检查放在 Chrome 连接确认之后：先弹连接问题，连接正常再查岗位。
  // 推荐牛人页 / 搜索页必须先选岗位；消息页在勾选「指定目标岗位」时同样必选。
  const { useJobJd, needsJob } = runJobPlan();
  if (needsJob && !selectedJob) {
    // 点「去选择岗位」后由 swapTo 直接把「目标岗位」弹窗互切出来（与弹窗内「编辑」按钮那一跳同一套过渡），
    // 不再是「本弹窗消失 → 目标弹窗的遮罩从透明淡入」——中间那一帧空遮罩就是用户看到的「闪一下」。
    // 两条路径（点确定 / 点取消）这里都是回初始态等用户自己操作，不需要确认结果
    await confirmDialog({
      title: '请选择目标岗位',
      message: '选择已有岗位，或点击「+ 添加新岗位」新建岗位。',
      okText: '去选择岗位',
      cancelText: '取消',
      swapTo: { overlay: jobPickerOverlay, open: showJobPicker },
    });
    return;
  }
  // 岗位描述是软件里的文件：没填（或只有几行字）就别开始——空 JD 会让模型自己编一份岗位描述。
  // 评分发第一个请求前还有一道同样的检查（那时岗位可能已经被改名了），这里拦在提取之前，省得白跑一趟
  if (needsJob) {
    let jd = null;
    try { jd = await window.electronAPI.checkJobDescription(selectedJob); } catch {}
    if (jd && jd.state !== 'ok') {
      // 去编辑：编辑器从本弹窗互切出来；保存/取消后整条链关掉，回到初始页由用户再点开始
      await confirmDialog({
        title: '缺少岗位描述',
        message: `目标岗位「${selectedJob}」尚未填写岗位描述，请补全后再开始提取分析。`,
        okText: '去编辑',
        cancelText: '取消',
        swapTo: { overlay: jobDialogOverlay, open: () => showEditJobDialog(selectedJob, { fromJdCheck: true }) },
      });
      return;
    }
  }

  resetSteps();
  showState('state-running');
  autoGreetEnabled = autoGreetCheck.checked;
  const greetLevel2 = parseInt(autoGreetLevel.value, 10);
  // 消息页不勾「指定目标岗位」时，job 传空：整批按候选人各自投递的岗位评分，
  // 也避免把上次在推荐/搜索页选的岗位误写进这一批的 meta
  const jobForRun = needsJob ? selectedJob : '';
  await startPipeline({ count, source: selectedSource, job: jobForRun, useJobJd, autoGreet: autoGreetEnabled, greetLevel: greetLevel2, enableCopy: enableCopyCheck.checked });
});

// 三个阶段取消后留下的东西不一样，弹窗与 toast 各说各的：
//   提取 → 进度落盘，能「继续提取」；评分 → 本次分数不落盘（简历还在，能重评）；导出 → 本次无 Excel。
// 阶段取 stepStates（handleProgress 写的那份），不读卡片的 data-state——那是给 CSS 用的。
function cancelDialogCopy() {
  const s = stepStates;
  // 导出中（含评分刚完、步骤 3 还没点亮的空档）
  if (s[3] === 'running' || s[2] === 'done') {
    return { message: '导出会被中断，本次不会生成 Excel 文件。', toast: '已取消，本次未生成 Excel 文件' };
  }
  // 提取已结束 → 在评分，或评分还没点亮的空档（这时候丢的是本次评分，不是提取进度）
  if (s[1] === 'done') {
    return { message: '已提取的数据会保存，但本次已评出的分数不会保留。', toast: '已取消，已提取的数据可在「历史记录」里重新评分' };
  }
  // 提取中（增量评分可能同时在跑，此时用户要停的仍是提取）/ 还没开始
  return { message: '已提取的数据会保存，之后可在「历史记录」里继续提取。', toast: '已保存进度，可在「历史记录」里继续提取' };
}

// 取消。运行中点一下就停，所以先问一句。
// 按钮刻意不用「取消」：弹窗自己的取消键和动作名「取消」撞在一起，用户得反应一下才知道哪个是不要停。
// 改成「继续运行 / 确定」——左键直接说结果，右键「确定」就是确认要停。
// 进度有落盘、能接着跑，不按破坏性动作处理（不给 danger 红钮）。
btnCancel.addEventListener('click', async () => {
  const { message, toast } = cancelDialogCopy();
  const ok = await confirmDialog({
    title: '取消本次任务？',
    message,
    cancelText: '继续运行',
  });
  if (!ok) return;
  await window.electronAPI.cancelExtraction();
  resetSteps();
  syncAutoGreetUI();
  showState('state-initial');
  showToast(toast, 'info', 5000);
});

// 跳过提取，直接评分
btnSkipExtract.addEventListener('click', async () => {
  const ok = await confirmDialog({
    title: '跳过提取？',
    message: '跳过剩余候选人，用已提取的数据开始 AI 评分？',
  });
  if (!ok) return;
  setLoading(btnSkipExtract, true);
  const msgEl = stepCards[1].msg;
  if (msgEl) msgEl.textContent = '正在停止提取，恢复已提取数据…';
  try {
    await window.electronAPI.skipExtraction();
  } finally {
    // 无论跳过是否收尾成功都释放按钮，避免异常路径（提取已结束、不再发进度）让它一直灰着转圈
    setLoading(btnSkipExtract, false);
  }
});

// 暂停/继续 步骤1 提取
btnPauseExtract.addEventListener('click', async () => {
  if (extractPaused) {
    // 当前已暂停 → 点「继续」恢复提取
    const res = await window.electronAPI.resumeCurrentExtraction();
    if (!res?.ok) {
      showToast('提取进程已结束或不在提取进程中，无法继续', 'warning', 3000);
      return;
    }
    extractPaused = false;
    renderPauseButton();
    const msgEl = stepCards[1].msg;
    if (msgEl) msgEl.textContent = '提取中…';
    return;
  }
  // 当前在提取 → 点「暂停」
  const res = await window.electronAPI.pauseExtraction();
  if (!res?.ok) {
    showToast('当前没有可暂停的提取任务', 'warning', 3000);
    return;
  }
  extractPaused = true;
  renderPauseButton();
  const msgEl = stepCards[1].msg;
  if (msgEl) msgEl.textContent = '已暂停，点击「继续」恢复提取…';
});

// 重新开始（完成状态）
btnRestart.addEventListener('click', () => {
  resetSteps();
  autoGreetEnabled = false;
  syncAutoGreetUI();
  showState('state-initial');
});

// 返回主界面（错误状态）：不重试，回到初始页调整来源/岗位/设置后再开始
btnErrorBack.addEventListener('click', () => {
  resetSteps();
  showState('state-initial');
});

// 重试（错误状态）
btnRetry.addEventListener('click', async () => {
  const count = parseInt(countInput.value, 10);
  if (!count || count < 1) {
    showState('state-initial');
    return;
  }

  // 获取选中的来源
  const activeToggle = document.querySelector('.toggle-btn.active');
  selectedSource = activeToggle ? activeToggle.dataset.source : 'chat';

  const { useJobJd, needsJob } = runJobPlan();
  const jobForRun = needsJob ? selectedJob : '';

  resetSteps();
  showState('state-running');
  // retry：让主进程按输出目录里已有的数据决定从哪一步接着跑（步骤 2 失败 → 只重评分，
  // 步骤 3 失败 → 只重新导出），不再从步骤 1 重新提取
  await startPipeline({ count, source: selectedSource, job: jobForRun, useJobJd, enableCopy: enableCopyCheck.checked, retry: true });
});

// 打开目录（目录被删 / 资源管理器打不开时给提示，别让点了像没点）
btnOpenDir.addEventListener('click', async () => {
  const res = await window.electronAPI.openOutputDir();
  if (res?.error) showToast('打开输出目录失败：' + res.error, 'error', 4000);
});

// Chrome 重连
btnRetryChrome.addEventListener('click', async () => {
  setLoading(btnRetryChrome, true);
  try {
    await window.electronAPI.retryCdpConnection();
    await updateCdpStatus();
  } finally {
    // 无论成败都复位，避免连接报错时按钮一直灰着转圈
    setLoading(btnRetryChrome, false);
  }
});

// 选择输出目录
btnSelectDir.addEventListener('click', async () => {
  const result = await window.electronAPI.selectOutputDir();
  if (result?.path) {
    outputDirSpan.textContent = result.path;
  }
});

