(function () {
  const vscode =
    window.__kaggleVsCodeApi || (window.__kaggleVsCodeApi = acquireVsCodeApi());

  const appEl = document.getElementById('app');
  const settingsPane = document.getElementById('settingsPane');
  const paneSash = document.getElementById('paneSash');
  const workspacePane = document.getElementById('workspacePane');
  const workspaceToggleBtn = document.getElementById('workspaceToggle');
  const workspaceBodyWrap = document.getElementById('workspaceBodyWrap');
  const workspaceNewFileBtn = document.getElementById('workspaceNewFile');
  const workspaceNewFolderBtn = document.getElementById('workspaceNewFolder');
  const workspaceRefreshBtn = document.getElementById('workspaceRefresh');

  const urlInput = document.getElementById('url');
  const remoteDirInput = document.getElementById('remoteDir');
  const pathModeSelect = document.getElementById('pathMode');
  const workspaceLocationSelect = document.getElementById('workspaceLocation');
  const keepAliveSelect = document.getElementById('keepAlive');
  const keepAliveIntervalInput = document.getElementById('keepAliveInterval');
  const saveButton = document.getElementById('save');
  const metricsCard = document.getElementById('metricsCard');
  const metricsDot = document.getElementById('metricsDot');
  const metricsIntervalSelect = document.getElementById('metricsInterval');
  const metricsRefreshBtn = document.getElementById('metricsRefresh');
  const metricsBody = document.getElementById('metricsBody');
  const settingsDrawer = document.getElementById('settingsDrawer');
  const settingsDrawerBackdrop = document.getElementById('settingsDrawerBackdrop');
  const drawerCloseBtn = document.getElementById('drawerClose');
  const drawerBody = document.getElementById('drawerBody');
  const aiEnabledSelect = document.getElementById('aiEnabled');
  const aiPermissionModeSelect = document.getElementById('aiPermissionMode');
  const aiAllowOutsideCheckbox = document.getElementById('aiAllowOutsideRemoteDir');
  const aiBridgeStatusEl = document.getElementById('aiBridgeStatus');
  const aiMcpFormatSelect = document.getElementById('aiMcpFormat');
  const aiCopyMcpConfigBtn = document.getElementById('aiCopyMcpConfig');
  const metricsCheckboxes = Array.prototype.slice.call(
    document.querySelectorAll('input[data-metrics-region][data-metrics-key]')
  );
  const buttons = Array.prototype.slice.call(
    document.querySelectorAll(
      '.settings-pane button:not(.info-button):not(.metrics-icon-btn):not(.drawer-close-btn)'
    )
  );
  const settingsScrollArea = document.querySelector('.settings-scroll');
  const settingsScrollEl = document.getElementById('settingsBody');
  const settingsScrollbarEl = document.getElementById('settingsScrollbar');
  const settingsScrollbarThumb = document.getElementById('settingsScrollbarThumb');

  function setupOverlayScrollbar(scrollArea, scrollEl, trackEl, thumbEl) {
    let hovering = false;
    let dragging = false;
    let hideTimer;
    let dragStartY = 0;
    let dragStartScroll = 0;

    function update() {
      const clientHeight = scrollEl.clientHeight;
      const scrollHeight = scrollEl.scrollHeight;
      if (clientHeight <= 0 || scrollHeight <= clientHeight + 1) {
        trackEl.classList.add('disabled');
        return;
      }

      trackEl.classList.remove('disabled');
      const trackHeight = trackEl.clientHeight;
      if (trackHeight <= 0) {
        return;
      }

      const thumbHeight = Math.max(24, Math.round((clientHeight / scrollHeight) * trackHeight));
      const maxThumbTop = Math.max(0, trackHeight - thumbHeight);
      const maxScroll = Math.max(0, scrollHeight - clientHeight);
      const top =
        maxScroll > 0 ? Math.round((scrollEl.scrollTop / maxScroll) * maxThumbTop) : 0;

      thumbEl.style.height = thumbHeight + 'px';
      thumbEl.style.transform = 'translateY(' + top + 'px)';

      if (hovering) {
        trackEl.classList.add('visible');
      }
    }

    function show() {
      if (trackEl.classList.contains('disabled')) {
        return;
      }
      clearTimeout(hideTimer);
      trackEl.classList.add('visible');
    }

    function scheduleHide() {
      clearTimeout(hideTimer);
      hideTimer = setTimeout(function () {
        if (!hovering && !dragging) {
          trackEl.classList.remove('visible');
        }
      }, 1200);
    }

    scrollEl.addEventListener('scroll', function () {
      update();
      show();
      if (!hovering) {
        scheduleHide();
      }
    });

    scrollArea.addEventListener('mouseenter', function () {
      hovering = true;
      update();
      show();
    });

    scrollArea.addEventListener('mouseleave', function () {
      hovering = false;
      scheduleHide();
    });

    thumbEl.addEventListener('pointerdown', function (event) {
      dragging = true;
      dragStartY = event.clientY;
      dragStartScroll = scrollEl.scrollTop;
      clearTimeout(hideTimer);
      trackEl.classList.add('visible', 'dragging');
      try {
        thumbEl.setPointerCapture(event.pointerId);
      } catch (_) {
        // ignore
      }
      event.preventDefault();
      event.stopPropagation();
    });

    trackEl.addEventListener('pointerdown', function (event) {
      if (event.target === thumbEl) {
        return;
      }
      const thumbRect = thumbEl.getBoundingClientRect();
      const page = scrollEl.clientHeight * 0.9;
      scrollEl.scrollTop += event.clientY < thumbRect.top ? -page : page;
      update();
      event.preventDefault();
    });

    trackEl.addEventListener(
      'wheel',
      function (event) {
        if (trackEl.classList.contains('disabled')) {
          return;
        }
        scrollEl.scrollTop += event.deltaY;
        event.preventDefault();
      },
      { passive: false }
    );

    window.addEventListener('pointermove', function (event) {
      if (!dragging) {
        return;
      }
      const trackHeight = trackEl.clientHeight;
      const thumbHeight = thumbEl.offsetHeight;
      const maxThumbTop = Math.max(1, trackHeight - thumbHeight);
      const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
      const delta = event.clientY - dragStartY;
      scrollEl.scrollTop = dragStartScroll + (delta / maxThumbTop) * maxScroll;
      event.preventDefault();
    });

    function endDrag(event) {
      if (!dragging) {
        return;
      }
      dragging = false;
      trackEl.classList.remove('dragging');
      try {
        thumbEl.releasePointerCapture(event.pointerId);
      } catch (_) {
        // ignore
      }
      scheduleHide();
    }

    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(function () {
        update();
      });
      observer.observe(scrollArea);
      observer.observe(scrollEl);
    }

    update();
    window.requestAnimationFrame(update);
    return { update: update, show: show };
  }

  const settingsScrollbar = setupOverlayScrollbar(
    settingsScrollArea,
    settingsScrollEl,
    settingsScrollbarEl,
    settingsScrollbarThumb
  );

  const MIN_SETTINGS_HEIGHT = 110;
  const MIN_WORKSPACE_HEIGHT = 96;
  const savedUiState = vscode.getState() || {};
  let splitActive = false;
  let workspaceCollapsed = Boolean(savedUiState.workspaceCollapsed);
  let savedSettingsHeight =
    typeof savedUiState.settingsHeight === 'number' &&
    Number.isFinite(savedUiState.settingsHeight)
      ? savedUiState.settingsHeight
      : null;

  function persistSplitState() {
    const prev = vscode.getState() || {};
    vscode.setState(
      Object.assign({}, prev, {
        settingsHeight: savedSettingsHeight,
        workspaceCollapsed: workspaceCollapsed
      })
    );
  }

  function clampSettingsHeight(candidate) {
    const total = appEl ? appEl.clientHeight : window.innerHeight;
    if (!total || total <= MIN_SETTINGS_HEIGHT + MIN_WORKSPACE_HEIGHT) {
      return Math.max(80, Math.round(total * 0.55));
    }
    const maxHeight = Math.max(MIN_SETTINGS_HEIGHT, total - MIN_WORKSPACE_HEIGHT);
    return Math.min(maxHeight, Math.max(MIN_SETTINGS_HEIGHT, Math.round(candidate)));
  }

  function computeDefaultSettingsHeight() {
    const total = appEl ? appEl.clientHeight : window.innerHeight;
    const desired = settingsScrollEl ? settingsScrollEl.scrollHeight + 8 : 320;
    const cap = Math.round(total * 0.62);
    return clampSettingsHeight(Math.min(desired, Math.max(220, cap)));
  }

  function applySplitLayout() {
    if (!appEl || !settingsPane || !paneSash || !workspacePane) {
      return;
    }
    appEl.classList.toggle('split-active', splitActive);
    appEl.classList.toggle('workspace-collapsed', splitActive && workspaceCollapsed);
    paneSash.classList.toggle('hidden', !splitActive || workspaceCollapsed);
    workspacePane.classList.toggle('hidden', !splitActive);
    if (workspaceBodyWrap) {
      workspaceBodyWrap.classList.toggle('hidden', workspaceCollapsed);
    }
    if (workspaceToggleBtn) {
      workspaceToggleBtn.setAttribute('aria-expanded', workspaceCollapsed ? 'false' : 'true');
    }

    if (!splitActive || workspaceCollapsed) {
      settingsPane.style.height = '';
    } else {
      const target =
        savedSettingsHeight !== null
          ? clampSettingsHeight(savedSettingsHeight)
          : computeDefaultSettingsHeight();
      settingsPane.style.height = target + 'px';
    }
    settingsScrollbar.update();
  }

  function setWorkspaceLocationUi(location) {
    const normalized = location === 'sidebar' ? 'sidebar' : 'explorer';
    workspaceLocationSelect.value = normalized;
    splitActive = normalized === 'sidebar';
    applySplitLayout();
  }

  function applyConnectedUi(connected) {
    const isConnected = Boolean(connected);
    if (workspaceNewFileBtn) {
      workspaceNewFileBtn.classList.toggle('hidden', !isConnected);
    }
    if (workspaceNewFolderBtn) {
      workspaceNewFolderBtn.classList.toggle('hidden', !isConnected);
    }
  }

  if (paneSash) {
    let draggingSash = false;
    let dragStartY = 0;
    let dragStartHeight = 0;

    paneSash.addEventListener('pointerdown', function (event) {
      if (!splitActive || workspaceCollapsed) {
        return;
      }
      draggingSash = true;
      dragStartY = event.clientY;
      dragStartHeight = settingsPane.getBoundingClientRect().height;
      paneSash.classList.add('dragging');
      document.body.classList.add('resizing-sash');
      try {
        paneSash.setPointerCapture(event.pointerId);
      } catch (_) {
        // ignore
      }
      event.preventDefault();
    });

    window.addEventListener('pointermove', function (event) {
      if (!draggingSash) {
        return;
      }
      const next = clampSettingsHeight(dragStartHeight + (event.clientY - dragStartY));
      savedSettingsHeight = next;
      settingsPane.style.height = next + 'px';
      settingsScrollbar.update();
      event.preventDefault();
    });

    function endSashDrag(event) {
      if (!draggingSash) {
        return;
      }
      draggingSash = false;
      paneSash.classList.remove('dragging');
      document.body.classList.remove('resizing-sash');
      try {
        paneSash.releasePointerCapture(event.pointerId);
      } catch (_) {
        // ignore
      }
      persistSplitState();
    }

    window.addEventListener('pointerup', endSashDrag);
    window.addEventListener('pointercancel', endSashDrag);

    paneSash.addEventListener('keydown', function (event) {
      if (!splitActive || workspaceCollapsed) {
        return;
      }
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') {
        return;
      }
      event.preventDefault();
      const current = settingsPane.getBoundingClientRect().height;
      const step = event.shiftKey ? 40 : 16;
      const next = clampSettingsHeight(current + (event.key === 'ArrowDown' ? step : -step));
      savedSettingsHeight = next;
      settingsPane.style.height = next + 'px';
      settingsScrollbar.update();
      persistSplitState();
    });
  }

  if (workspaceToggleBtn) {
    workspaceToggleBtn.addEventListener('click', function () {
      workspaceCollapsed = !workspaceCollapsed;
      persistSplitState();
      applySplitLayout();
    });
  }

  if (workspaceNewFileBtn) {
    workspaceNewFileBtn.addEventListener('click', function () {
      if (workspaceCollapsed) {
        workspaceCollapsed = false;
        persistSplitState();
        applySplitLayout();
      }
      vscode.postMessage({ type: 'workspaceNewFile' });
    });
  }

  if (workspaceNewFolderBtn) {
    workspaceNewFolderBtn.addEventListener('click', function () {
      if (workspaceCollapsed) {
        workspaceCollapsed = false;
        persistSplitState();
        applySplitLayout();
      }
      vscode.postMessage({ type: 'workspaceNewFolder' });
    });
  }

  if (workspaceRefreshBtn) {
    workspaceRefreshBtn.addEventListener('click', function () {
      if (workspaceCollapsed) {
        workspaceCollapsed = false;
        persistSplitState();
        applySplitLayout();
      }
      vscode.postMessage({ type: 'refreshContents' });
    });
  }

  window.addEventListener('resize', function () {
    if (splitActive && !workspaceCollapsed) {
      applySplitLayout();
    }
  });

  let busyState = false;
  function setBusy(busy) {
    busyState = Boolean(busy);
    buttons.forEach(function (button) {
      button.disabled = busyState;
    });
  }

  function clampKeepAliveMinutes(raw) {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      return 10;
    }
    return Math.min(30, Math.max(1, Math.floor(parsed)));
  }

  function applyKeepAliveControls(enabled, intervalMinutes) {
    const isEnabled = enabled !== false;
    const minutes = clampKeepAliveMinutes(intervalMinutes);
    keepAliveSelect.value = isEnabled ? 'true' : 'false';
    keepAliveIntervalInput.value = String(minutes);
    keepAliveIntervalInput.disabled = !isEnabled;
  }

  function send(type) {
    if (busyState) {
      return;
    }
    setBusy(true);
    vscode.postMessage({
      type: type,
      url: urlInput.value,
      remoteDir: remoteDirInput.value,
      pathMode: pathModeSelect.value,
      workspaceLocation: workspaceLocationSelect.value,
      keepAlive: keepAliveSelect.value === 'true',
      keepAliveIntervalMinutes: clampKeepAliveMinutes(keepAliveIntervalInput.value)
    });
  }

  window.addEventListener('message', function (event) {
    const message = event.data;
    if (!message || !message.type) {
      return;
    }

    if (message.type === 'state') {
      const state = message.state || {};
      urlInput.value = state.url || '';
      remoteDirInput.value = state.remoteDir || '';
      pathModeSelect.value = state.pathMode || 'workspaceRelative';
      applyKeepAliveControls(state.keepAlive, state.keepAliveIntervalMinutes);
      applyConnectedUi(state.connected);
      setWorkspaceLocationUi(state.workspaceLocation || 'explorer');
      settingsScrollbar.update();
      return;
    }

    if (message.type === 'workspaceLocation') {
      setWorkspaceLocationUi(message.workspaceLocation || 'explorer');
      return;
    }

    if (message.type === 'connectionState') {
      applyConnectedUi(message.connected);
      return;
    }

    if (message.type === 'keepAliveSettings') {
      applyKeepAliveControls(message.keepAlive, message.keepAliveIntervalMinutes);
      return;
    }

    if (message.type === 'metricsConfig') {
      if (message.config) {
        metricsConfig = message.config;
        applyMetricsConfigControls(metricsConfig);
        renderMetricsCard();
      }
      return;
    }

    if (message.type === 'metricsState') {
      if (message.metrics) {
        metricsState = message.metrics;
        renderMetricsCard();
      }
      return;
    }

    if (message.type === 'aiState') {
      if (message.ai) {
        applyAiControls(message.ai);
      }
      return;
    }

    if (message.type === 'triggerSave') {
      send('save');
      return;
    }

    if (message.type === 'toggleSettingsDrawer') {
      if (typeof message.open === 'boolean') {
        setSettingsDrawerOpen(message.open);
      } else {
        setSettingsDrawerOpen(!settingsDrawerOpen);
      }
      return;
    }

    if (message.type === 'busy') {
      setBusy(message.busy);
    }
  });

  /* ---- Right slide-out settings drawer ---- */

  let settingsDrawerOpen = false;
  function setSettingsDrawerOpen(open) {
    const next = Boolean(open);
    if (settingsDrawerOpen === next) {
      return;
    }
    settingsDrawerOpen = next;
    closeHelp();
    if (settingsDrawer) {
      settingsDrawer.classList.toggle('is-open', next);
      settingsDrawer.setAttribute('aria-hidden', next ? 'false' : 'true');
    }
    if (settingsDrawerBackdrop) {
      settingsDrawerBackdrop.classList.toggle('is-open', next);
      settingsDrawerBackdrop.setAttribute('aria-hidden', next ? 'false' : 'true');
    }
    if (next && drawerCloseBtn) {
      drawerCloseBtn.focus();
    }
  }

  if (drawerCloseBtn) {
    drawerCloseBtn.addEventListener('click', function () {
      setSettingsDrawerOpen(false);
    });
  }

  if (settingsDrawerBackdrop) {
    settingsDrawerBackdrop.addEventListener('click', function () {
      setSettingsDrawerOpen(false);
    });
  }

  if (drawerBody) {
    drawerBody.addEventListener('scroll', closeHelp, { passive: true });
  }

  /* ---- Notebook status metrics card ---- */

  const GIB = 1024 * 1024 * 1024;
  const MIB = 1024 * 1024;
  const EMPTY_METRIC_VALUE = '-';
  let metricsConfig = {
    refreshIntervalSeconds: 10,
    sidebar: { cpu: true, ram: true, gpu: true, disk: true, sessionDuration: true },
    statusBar: { cpu: true, ram: true, gpu: true, disk: false, sessionDuration: false }
  };
  let metricsState = {
    connected: false,
    status: 'disconnected',
    refreshing: false
  };

  function hasAnySidebarMetric(sel) {
    return Boolean(sel && (sel.cpu || sel.ram || sel.gpu || sel.disk || sel.sessionDuration));
  }

  function fmtGiB(bytes) {
    const safe = Math.max(0, Number(bytes) || 0);
    const gib = safe / GIB;
    if (gib >= 100) {
      return Math.round(gib) + ' GiB';
    }
    if (gib >= 10) {
      const r = Number(gib.toFixed(1));
      return (Number.isInteger(r) ? r.toFixed(0) : r.toFixed(1)) + ' GiB';
    }
    if (gib >= 0.1) {
      return gib.toFixed(1) + ' GiB';
    }
    const mib = safe / MIB;
    if (mib >= 1) {
      return mib.toFixed(1) + ' MiB';
    }
    return Math.round(safe / 1024) + ' KiB';
  }

  function fmtGiBShort(bytes) {
    const gib = Math.max(0, Number(bytes) || 0) / GIB;
    if (gib >= 100) {
      return String(Math.round(gib));
    }
    const fixed = gib.toFixed(1);
    return fixed.endsWith('.0') && gib >= 10 ? fixed.slice(0, -2) : fixed;
  }

  function fmtPercent(val) {
    if (typeof val !== 'number' || !Number.isFinite(val)) {
      return EMPTY_METRIC_VALUE;
    }
    return val >= 10 ? Math.round(val) + '%' : val.toFixed(1) + '%';
  }

  function fmtDuration(ms) {
    const totalSeconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    if (hours > 0) {
      return hours + 'h ' + String(minutes).padStart(2, '0') + 'm';
    }
    if (minutes > 0) {
      return minutes + 'm';
    }
    return '<1m';
  }

  function fmtClock(epochMs) {
    const d = new Date(epochMs);
    return (
      String(d.getHours()).padStart(2, '0') +
      ':' +
      String(d.getMinutes()).padStart(2, '0') +
      ':' +
      String(d.getSeconds()).padStart(2, '0')
    );
  }

  function fmtCompactBytes(bytes) {
    const safe = Math.max(0, Number(bytes) || 0);
    const gib = safe / GIB;
    if (gib >= 0.1) {
      return fmtGiBShort(safe) + 'G';
    }
    const mib = safe / MIB;
    if (mib >= 1) {
      return Math.round(mib) + 'M';
    }
    return Math.round(safe / 1024) + 'K';
  }

  function applyMetricsIntervalControl(seconds) {
    if (!metricsIntervalSelect) {
      return;
    }
    const value = String(Math.max(0, Math.floor(Number(seconds) || 0)));
    const existing = Array.prototype.slice
      .call(metricsIntervalSelect.options)
      .some(function (opt) {
        return opt.value === value;
      });
    if (!existing) {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = value === '0' ? '手动刷新（不自动轮询）' : '每 ' + value + ' 秒刷新';
      metricsIntervalSelect.appendChild(opt);
    }
    metricsIntervalSelect.value = value;
  }

  function applyMetricsConfigControls(config) {
    applyMetricsIntervalControl(config.refreshIntervalSeconds);
    metricsCheckboxes.forEach(function (checkbox) {
      const region = checkbox.dataset.metricsRegion;
      const key = checkbox.dataset.metricsKey;
      if (region && key && config[region]) {
        checkbox.checked = Boolean(config[region][key]);
      }
    });
  }

  function createMetricRow(label, value, percent, tooltip, muted) {
    const row = document.createElement('div');
    row.className = 'metric-row' + (muted ? ' is-muted' : '');
    if (tooltip) {
      row.title = tooltip;
    }

    const head = document.createElement('div');
    head.className = 'metric-row-head';

    const labelEl = document.createElement('span');
    labelEl.className = 'metric-label';
    labelEl.textContent = label;

    const valueEl = document.createElement('span');
    valueEl.className = 'metric-value';
    valueEl.textContent = value;

    head.appendChild(labelEl);
    head.appendChild(valueEl);
    row.appendChild(head);

    if (typeof percent === 'number' && Number.isFinite(percent)) {
      const clamped = Math.min(100, Math.max(0, percent));
      const track = document.createElement('div');
      track.className = 'metric-bar-track';

      const fill = document.createElement('div');
      fill.className = 'metric-bar-fill';
      if (clamped >= 92) {
        fill.classList.add('is-danger');
      } else if (clamped >= 80) {
        fill.classList.add('is-warn');
      }
      fill.style.width = clamped.toFixed(1) + '%';

      track.appendChild(fill);
      row.appendChild(track);
    }

    return row;
  }

  function renderMetricsCard() {
    if (!metricsCard || !metricsBody) {
      return;
    }
    const sel = (metricsConfig && metricsConfig.sidebar) || {};
    const shouldShowCard = hasAnySidebarMetric(sel);
    metricsCard.classList.toggle('hidden', !shouldShowCard);
    if (!shouldShowCard) {
      settingsScrollbar.update();
      return;
    }

    const connected = Boolean(metricsState.connected);
    const snap = connected ? metricsState.snapshot : null;

    if (metricsDot) {
      metricsDot.className = 'metrics-dot';
      if (!connected) {
        metricsDot.classList.add('is-disconnected');
        metricsDot.title = '未连接';
      } else if (metricsState.status === 'error') {
        metricsDot.classList.add('is-error');
        metricsDot.title = '状态采集异常';
      } else if (metricsState.refreshing && !snap) {
        metricsDot.classList.add('is-loading');
        metricsDot.title = '正在采集运行状态';
      } else {
        metricsDot.classList.add('is-connected');
        metricsDot.title = '已连接';
      }
    }

    if (metricsRefreshBtn) {
      metricsRefreshBtn.disabled = !connected || Boolean(metricsState.refreshing);
      metricsRefreshBtn.classList.toggle('is-spinning', Boolean(metricsState.refreshing));
    }

    metricsBody.textContent = '';

    const unavailableTip = !connected
      ? '未连接到 Kaggle 会话'
      : metricsState.status === 'error'
        ? '采集失败：' + (metricsState.lastError || '未知错误')
        : '正在采集运行状态…';

    const grid = document.createElement('div');
    grid.className = 'metrics-grid';

    if (sel.cpu) {
      const cpu = snap && snap.cpu;
      const pct = cpu && typeof cpu.percent === 'number' ? cpu.percent : null;
      if (pct !== null) {
        const coresLabel =
          typeof cpu.limitCores === 'number'
            ? Number.isInteger(cpu.limitCores)
              ? String(cpu.limitCores)
              : cpu.limitCores.toFixed(1)
            : '';
        const tip =
          (typeof cpu.coresUsed === 'number'
            ? cpu.coresUsed.toFixed(2) + ' / ' + coresLabel + ' vCPU'
            : '配额 ' + coresLabel + ' vCPU') +
          '（' +
          cpu.source +
          '）';
        grid.appendChild(createMetricRow('CPU', fmtPercent(pct), pct, tip, false));
      } else {
        const tip = !snap
          ? unavailableTip
          : cpu && typeof cpu.limitCores === 'number'
            ? '配额 ' +
              (Number.isInteger(cpu.limitCores)
                ? String(cpu.limitCores)
                : cpu.limitCores.toFixed(1)) +
              ' vCPU（' +
              cpu.source +
              '）'
            : 'CPU 数据待刷新';
        grid.appendChild(createMetricRow('CPU', EMPTY_METRIC_VALUE, 0, tip, true));
      }
    }

    if (sel.ram) {
      const ram = snap && snap.ram;
      if (ram && ram.limitBytes > 0) {
        const pct = (ram.workingSetBytes / ram.limitBytes) * 100;
        const extras = [];
        if (typeof ram.anonBytes === 'number') {
          extras.push('匿名 ' + fmtGiB(ram.anonBytes));
        }
        if (typeof ram.fileBytes === 'number') {
          extras.push('页缓存 ' + fmtGiB(ram.fileBytes));
        }
        const tip =
          'Working Set ' +
          fmtGiB(ram.workingSetBytes) +
          ' / ' +
          fmtGiB(ram.limitBytes) +
          (extras.length ? '（' + extras.join(' · ') + '）' : '');
        grid.appendChild(
          createMetricRow(
            'RAM',
            fmtGiBShort(ram.workingSetBytes) + '/' + fmtGiBShort(ram.limitBytes) + 'G',
            pct,
            tip,
            false
          )
        );
      } else {
        const tip = !snap ? unavailableTip : '内存数据待刷新';
        grid.appendChild(createMetricRow('RAM', EMPTY_METRIC_VALUE, 0, tip, true));
      }
    }

    if (sel.gpu) {
      const gpus = snap && Array.isArray(snap.gpus) ? snap.gpus : [];
      if (gpus.length > 0) {
        gpus.forEach(function (gpu) {
          const label = gpus.length > 1 ? 'GPU ' + gpu.index : 'GPU';
          const utilText =
            typeof gpu.utilPercent === 'number'
              ? Math.round(gpu.utilPercent) + '%'
              : EMPTY_METRIC_VALUE;
          const hasVram =
            typeof gpu.memUsedMiB === 'number' &&
            typeof gpu.memTotalMiB === 'number' &&
            gpu.memTotalMiB > 0;
          const vramText = hasVram
            ? fmtGiBShort(gpu.memUsedMiB * MIB) + '/' + fmtGiBShort(gpu.memTotalMiB * MIB) + 'G'
            : '';
          const val = vramText ? utilText + ' ' + vramText : utilText;
          const barPct = hasVram
            ? (gpu.memUsedMiB / gpu.memTotalMiB) * 100
            : typeof gpu.utilPercent === 'number'
              ? gpu.utilPercent
              : 0;
          const tempText =
            typeof gpu.tempC === 'number' ? ' · ' + Math.round(gpu.tempC) + '°C' : '';
          const tip =
            gpu.name +
            ' · 算力 ' +
            utilText +
            (hasVram
              ? ' · 显存 ' +
                fmtGiB(gpu.memUsedMiB * MIB) +
                ' / ' +
                fmtGiB(gpu.memTotalMiB * MIB)
              : '') +
            tempText;
          grid.appendChild(createMetricRow(label, val, barPct, tip, false));
        });
      } else if (snap && snap.tpuDetected) {
        grid.appendChild(
          createMetricRow('TPU', '已启用', null, '检测到 TPU 加速环境', false)
        );
      } else {
        const tip = !snap ? unavailableTip : '当前会话无可用 GPU';
        grid.appendChild(createMetricRow('GPU', EMPTY_METRIC_VALUE, 0, tip, true));
      }
    }

    if (sel.disk) {
      const disk = snap && snap.disk;
      if (disk && disk.totalBytes > 0) {
        const pct = (disk.usedBytes / disk.totalBytes) * 100;
        const val = fmtCompactBytes(disk.usedBytes) + '/' + fmtGiBShort(disk.totalBytes) + 'G';
        const tip =
          '挂载路径：' +
          disk.path +
          '（' +
          fmtGiB(disk.usedBytes) +
          ' / ' +
          fmtGiB(disk.totalBytes) +
          '）';
        grid.appendChild(createMetricRow('磁盘', val, pct, tip, false));
      } else {
        const tip = !snap ? unavailableTip : '磁盘数据待刷新';
        grid.appendChild(createMetricRow('磁盘', EMPTY_METRIC_VALUE, 0, tip, true));
      }
    }

    if (sel.sessionDuration) {
      if (snap && typeof snap.sessionDurationMs === 'number') {
        const tipParts = [];
        if (snap.startedAt) {
          tipParts.push('启动于 ' + fmtClock(Date.parse(snap.startedAt)));
        }
        if (typeof snap.kernelsCount === 'number') {
          tipParts.push('活跃内核 ' + snap.kernelsCount);
        }
        grid.appendChild(
          createMetricRow(
            '时长',
            fmtDuration(snap.sessionDurationMs),
            null,
            tipParts.join(' · '),
            false
          )
        );
      } else {
        const tip = !snap ? unavailableTip : '会话时长暂不可用';
        grid.appendChild(createMetricRow('时长', EMPTY_METRIC_VALUE, null, tip, true));
      }
    }

    metricsBody.appendChild(grid);

    const footer = document.createElement('div');
    if (!connected) {
      footer.className = 'metrics-footer';
      footer.textContent = '未连接到 Kaggle 会话';
    } else if (!snap) {
      const isError = metricsState.status === 'error';
      footer.className = 'metrics-footer' + (isError ? ' has-error' : '');
      footer.textContent = isError
        ? '采集失败：' + (metricsState.lastError || '未知错误')
        : '正在采集运行状态…';
    } else {
      footer.className = 'metrics-footer' + (metricsState.lastError ? ' has-error' : '');
      footer.textContent = metricsState.lastError
        ? '刷新异常：' + metricsState.lastError
        : '更新于 ' + fmtClock(snap.collectedAt);
    }
    metricsBody.appendChild(footer);

    settingsScrollbar.update();
  }

  if (metricsRefreshBtn) {
    metricsRefreshBtn.addEventListener('click', function () {
      if (!metricsState.connected || metricsState.refreshing) {
        return;
      }
      vscode.postMessage({ type: 'refreshMetrics' });
    });
  }

  if (metricsIntervalSelect) {
    metricsIntervalSelect.addEventListener('change', function () {
      const nextSeconds = Number(metricsIntervalSelect.value);
      if (Number.isFinite(nextSeconds)) {
        metricsConfig.refreshIntervalSeconds = nextSeconds;
        vscode.postMessage({
          type: 'setMetricsRefreshInterval',
          refreshIntervalSeconds: nextSeconds
        });
      }
    });
  }

  metricsCheckboxes.forEach(function (checkbox) {
    checkbox.addEventListener('change', function () {
      const region = checkbox.dataset.metricsRegion;
      const key = checkbox.dataset.metricsKey;
      if (!region || !key || !metricsConfig[region]) {
        return;
      }
      metricsConfig[region][key] = checkbox.checked;
      if (region === 'sidebar') {
        renderMetricsCard();
      }
      vscode.postMessage({
        type: 'setMetricsVisibility',
        region: region,
        metric: key,
        visible: checkbox.checked
      });
    });
  });

  applyMetricsConfigControls(metricsConfig);
  renderMetricsCard();

  if (saveButton) {
    saveButton.addEventListener('click', function () {
      send('save');
    });
  }

  const helpPopover = document.getElementById('helpPopover');
  const HELP_TEXT = {
    url: 'Kaggle Notebook → Run → Kaggle Jupyter Server → 复制 VS Code Compatible URL。',
    remoteDir: '相对于 Jupyter 根目录；Kaggle 上是 /kaggle/working，不能为空。',
    pathMode: '保留相对路径可避免多选时同名文件互相覆盖。',
    workspaceLocation:
      '切换 Kaggle Workspace 远端目录树的显示位置。',
    keepAlive:
      '按设定间隔后台保活',
    statusMonitor:
      '设置获取状态的刷新频率。',
    aiMcp:
      '在本地回环（127.0.0.1）启动受随机令牌保护的 MCP Bridge，供 Antigravity、Claude Code、Cursor、Codex、VS Code Copilot 等 AI 客户端直接读写 Kaggle 云端文件；Kaggle JWT 凭据永不落盘。'
  };
  let helpAnchor = null;

  function closeHelp() {
    if (helpAnchor) {
      helpAnchor.setAttribute('aria-expanded', 'false');
      helpAnchor = null;
    }
    if (helpPopover) {
      helpPopover.classList.add('hidden');
    }
  }

  function openHelp(button) {
    const text = HELP_TEXT[button.dataset.help];
    if (!text || !helpPopover) {
      return;
    }
    helpPopover.textContent = text;
    helpPopover.classList.remove('hidden');
    helpPopover.style.left = '0px';
    helpPopover.style.top = '0px';

    const rect = button.getBoundingClientRect();
    const box = helpPopover.getBoundingClientRect();
    const margin = 8;
    let left = rect.right - box.width;
    left = Math.min(Math.max(margin, left), Math.max(margin, window.innerWidth - box.width - margin));
    let top = rect.bottom + 6;
    if (top + box.height > window.innerHeight - margin) {
      top = rect.top - box.height - 6;
    }
    top = Math.max(margin, top);
    helpPopover.style.left = left + 'px';
    helpPopover.style.top = top + 'px';

    button.setAttribute('aria-expanded', 'true');
    helpAnchor = button;
  }

  Array.prototype.slice.call(document.querySelectorAll('.info-button')).forEach(function (button) {
    button.addEventListener('click', function (event) {
      event.stopPropagation();
      if (helpAnchor === button) {
        closeHelp();
      } else {
        closeHelp();
        openHelp(button);
      }
    });
  });

  document.addEventListener(
    'pointerdown',
    function (event) {
      if (
        helpAnchor &&
        helpPopover &&
        !helpPopover.contains(event.target) &&
        !helpAnchor.contains(event.target)
      ) {
        closeHelp();
      }
    },
    true
  );
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') {
      if (helpAnchor) {
        const anchor = helpAnchor;
        closeHelp();
        anchor.focus();
      } else if (settingsDrawerOpen) {
        setSettingsDrawerOpen(false);
      }
    }
  });
  window.addEventListener('resize', closeHelp);
  window.addEventListener('blur', closeHelp);
  settingsScrollEl.addEventListener('scroll', closeHelp, { passive: true });

  let autosaveTimer;
  function scheduleAutosave() {
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(function () {
      vscode.postMessage({
        type: 'autosave',
        url: urlInput.value,
        remoteDir: remoteDirInput.value,
        pathMode: pathModeSelect.value
      });
    }, 250);
  }

  urlInput.addEventListener('change', scheduleAutosave);
  remoteDirInput.addEventListener('change', scheduleAutosave);
  pathModeSelect.addEventListener('change', scheduleAutosave);
  workspaceLocationSelect.addEventListener('change', function () {
    setWorkspaceLocationUi(workspaceLocationSelect.value);
    vscode.postMessage({
      type: 'setWorkspaceLocation',
      workspaceLocation: workspaceLocationSelect.value
    });
  });

  function postKeepAliveSettings() {
    const enabled = keepAliveSelect.value === 'true';
    const minutes = clampKeepAliveMinutes(keepAliveIntervalInput.value);
    keepAliveIntervalInput.value = String(minutes);
    keepAliveIntervalInput.disabled = !enabled;
    vscode.postMessage({
      type: 'setKeepAlive',
      keepAlive: enabled,
      keepAliveIntervalMinutes: minutes
    });
  }

  keepAliveSelect.addEventListener('change', postKeepAliveSettings);
  keepAliveIntervalInput.addEventListener('change', postKeepAliveSettings);

  function applyAiControls(ai) {
    if (!ai) {
      return;
    }
    const enabled = Boolean(ai.enabled);
    if (aiEnabledSelect) {
      aiEnabledSelect.value = enabled ? 'true' : 'false';
    }
    if (aiPermissionModeSelect) {
      const mode =
        ai.permissionMode === 'readOnly' || ai.permissionMode === 'full'
          ? ai.permissionMode
          : 'readWrite';
      aiPermissionModeSelect.value = mode;
    }
    if (aiAllowOutsideCheckbox) {
      aiAllowOutsideCheckbox.checked = Boolean(ai.allowOutsideRemoteDir);
    }
    if (aiBridgeStatusEl) {
      aiBridgeStatusEl.className = 'ai-bridge-status';
      if (ai.running && ai.port) {
        aiBridgeStatusEl.classList.add('is-running');
        aiBridgeStatusEl.textContent = '运行中 · 127.0.0.1:' + ai.port;
      } else if (enabled) {
        aiBridgeStatusEl.classList.add('is-starting');
        aiBridgeStatusEl.textContent = '正在启动本地 MCP Bridge…';
      } else {
        aiBridgeStatusEl.textContent = '未开启（开启后可供外部 MCP 客户端接入）';
      }
    }
  }

  function postAiSettings() {
    vscode.postMessage({
      type: 'setAiSettings',
      enabled: aiEnabledSelect ? aiEnabledSelect.value === 'true' : undefined,
      permissionMode: aiPermissionModeSelect ? aiPermissionModeSelect.value : undefined,
      allowOutsideRemoteDir: aiAllowOutsideCheckbox ? aiAllowOutsideCheckbox.checked : undefined
    });
  }

  if (aiEnabledSelect) {
    aiEnabledSelect.addEventListener('change', postAiSettings);
  }
  if (aiPermissionModeSelect) {
    aiPermissionModeSelect.addEventListener('change', postAiSettings);
  }
  if (aiAllowOutsideCheckbox) {
    aiAllowOutsideCheckbox.addEventListener('change', postAiSettings);
  }
  if (aiCopyMcpConfigBtn) {
    aiCopyMcpConfigBtn.addEventListener('click', function () {
      vscode.postMessage({
        type: 'copyMcpConfig',
        format: aiMcpFormatSelect ? aiMcpFormatSelect.value : 'mcpServers'
      });
    });
  }

  vscode.postMessage({ type: 'ready' });
})();
