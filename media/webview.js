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
  const keepAliveInput = document.getElementById('keepAlive');
  const keepAliveIntervalInput = document.getElementById('keepAliveInterval');
  const keepAliveIntervalGroup = document.getElementById('keepAliveIntervalGroup');
  const saveButton = document.getElementById('save');
  const metricsCard = document.getElementById('metricsCard');
  const metricsDot = document.getElementById('metricsDot');
  const metricsStatusText = document.getElementById('metricsStatusText');
  const metricsIntervalSelect = document.getElementById('metricsInterval');
  const metricsRefreshBtn = document.getElementById('metricsRefresh');
  const metricsBody = document.getElementById('metricsBody');
  const sidebarMetricsCount = document.getElementById('sidebarMetricsCount');
  const statusBarMetricsCount = document.getElementById('statusBarMetricsCount');
  const settingsDrawer = document.getElementById('settingsDrawer');
  const settingsDrawerBackdrop = document.getElementById('settingsDrawerBackdrop');
  const drawerCloseBtn = document.getElementById('drawerClose');
  const drawerBody = document.getElementById('drawerBody');
  const drawerScrollArea = document.querySelector('.drawer-scroll');
  const drawerScrollbarEl = document.getElementById('drawerScrollbar');
  const drawerScrollbarThumb = document.getElementById('drawerScrollbarThumb');
  const aiEnabledInput = document.getElementById('aiEnabled');
  const aiPermissionModeEl = document.getElementById('aiPermissionMode');
  const aiPermissionHintEl = document.getElementById('aiPermissionHint');
  const aiPermissionHintTextEl = document.getElementById('aiPermissionHintText');
  const aiAllowOutsideCheckbox = document.getElementById('aiAllowOutsideRemoteDir');
  const aiAllowCodeExecutionCheckbox = document.getElementById('aiAllowCodeExecution');
  const aiBridgeStatusEl = document.getElementById('aiBridgeStatus');
  const aiStatusLabelEl = document.getElementById('aiStatusLabel');
  const aiBridgeStatusTextEl = document.getElementById('aiBridgeStatusText');
  const aiSubControlsEl = document.getElementById('aiSubControls');
  const aiMcpFormatSelect = document.getElementById('aiMcpFormat');
  const aiCopyMcpConfigBtn = document.getElementById('aiCopyMcpConfig');
  const aiCopyMcpConfigLabelEl = document.getElementById('aiCopyMcpConfigLabel');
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
    if (!scrollArea || !scrollEl || !trackEl || !thumbEl) {
      return {
        update: function () {},
        show: function () {}
      };
    }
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
  const drawerScrollbar = setupOverlayScrollbar(
    drawerScrollArea,
    drawerBody,
    drawerScrollbarEl,
    drawerScrollbarThumb
  );

  function createSegmentedControl(container, defaultValue, onChange) {
    let currentValue = defaultValue;
    const items =
      container && typeof container.querySelectorAll === 'function'
        ? Array.prototype.slice.call(container.querySelectorAll('[data-value]'))
        : [];

    function syncDom() {
      items.forEach(function (item) {
        const active = item.dataset && item.dataset.value === currentValue;
        item.classList.toggle('is-active', active);
        item.setAttribute('aria-checked', active ? 'true' : 'false');
        item.setAttribute('tabindex', active ? '0' : '-1');
      });
    }

    function setValue(nextValue, notify) {
      const matched =
        items.length === 0 ||
        items.some(function (item) {
          return item.dataset && item.dataset.value === nextValue;
        });
      const resolved = matched ? nextValue : defaultValue;
      const changed = resolved !== currentValue;
      currentValue = resolved;
      syncDom();
      if (notify && changed && typeof onChange === 'function') {
        onChange(currentValue);
      }
    }

    items.forEach(function (item, index) {
      item.addEventListener('click', function () {
        const val = item.dataset ? item.dataset.value : defaultValue;
        setValue(val, true);
      });
      item.addEventListener('keydown', function (event) {
        if (!items.length) {
          return;
        }
        let nextIndex = -1;
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
          nextIndex = (index + 1) % items.length;
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
          nextIndex = (index - 1 + items.length) % items.length;
        } else if (event.key === 'Home') {
          nextIndex = 0;
        } else if (event.key === 'End') {
          nextIndex = items.length - 1;
        }
        if (nextIndex < 0) {
          return;
        }
        if (typeof event.preventDefault === 'function') {
          event.preventDefault();
        }
        const target = items[nextIndex];
        if (target) {
          if (typeof target.focus === 'function') {
            target.focus();
          }
          setValue(target.dataset ? target.dataset.value : defaultValue, true);
        }
      });
    });

    syncDom();

    return {
      getValue: function () {
        return currentValue;
      },
      setValue: function (val) {
        setValue(val, false);
      }
    };
  }

  const AI_PERMISSION_HINTS = {
    readOnly: '仅允许读取与检索文件',
    readWrite: '允许读取与修改，禁止删除',
    full: '包含读写与删除操作（受保护根目录除外）'
  };

  function updateAiPermissionHint(mode) {
    const key = mode === 'readOnly' || mode === 'full' ? mode : 'readWrite';
    if (aiPermissionHintTextEl) {
      aiPermissionHintTextEl.textContent = AI_PERMISSION_HINTS[key];
    } else if (aiPermissionHintEl) {
      aiPermissionHintEl.textContent = AI_PERMISSION_HINTS[key];
    }
    if (aiPermissionHintEl) {
      aiPermissionHintEl.classList.toggle('is-warn', key === 'full');
    }
  }

  const aiPermissionModeControl = createSegmentedControl(
    aiPermissionModeEl,
    'readWrite',
    function (nextMode) {
      updateAiPermissionHint(nextMode);
      postAiSettings();
    }
  );
  updateAiPermissionHint('readWrite');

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
      const total = appEl ? appEl.clientHeight : window.innerHeight;
      if (!total || total <= 0) {
        settingsPane.style.height = '';
        settingsScrollbar.update();
        return;
      }
      const target =
        savedSettingsHeight !== null
          ? clampSettingsHeight(savedSettingsHeight)
          : computeDefaultSettingsHeight();
      settingsPane.style.height = target + 'px';
    }
    settingsScrollbar.update();
  }

  let persistedUrl = '';
  let isConnectedState = false;
  let busyState = false;
  let busyAction = null;

  function setWorkspaceLocationUi(location) {
    const normalized = location === 'explorer' ? 'explorer' : 'sidebar';
    if (workspaceLocationSelect) {
      workspaceLocationSelect.value = normalized;
    }
    splitActive = normalized === 'sidebar';
    applySplitLayout();
  }

  function isDisconnectButtonMode() {
    const currentUrl = (urlInput ? urlInput.value : '').trim();
    const urlModified = currentUrl !== persistedUrl.trim();
    return isConnectedState && Boolean(currentUrl) && !urlModified;
  }

  function updateConnectButton() {
    if (!saveButton) {
      return;
    }
    if (busyState) {
      saveButton.disabled = true;
      const isDisconnecting = busyAction === 'disconnect';
      saveButton.classList.toggle('is-primary', !isDisconnecting);
      saveButton.classList.toggle('is-danger', isDisconnecting);
      saveButton.textContent = isDisconnecting ? '断开中…' : '连接中…';
      return;
    }
    saveButton.disabled = false;
    const showDisconnect = isDisconnectButtonMode();
    saveButton.classList.toggle('is-primary', !showDisconnect);
    saveButton.classList.toggle('is-danger', showDisconnect);
    saveButton.textContent = showDisconnect ? '断开' : '连接';
    saveButton.title = showDisconnect
      ? '断开当前 Kaggle 连接（保留已填写的 URL）'
      : '保存配置并连接到 Kaggle';
  }

  function applyConnectedUi(connected) {
    isConnectedState = Boolean(connected);
    if (workspaceNewFileBtn) {
      workspaceNewFileBtn.classList.toggle('hidden', !isConnectedState);
    }
    if (workspaceNewFolderBtn) {
      workspaceNewFolderBtn.classList.toggle('hidden', !isConnectedState);
    }
    updateConnectButton();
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

  if (appEl && typeof ResizeObserver !== 'undefined') {
    const appResizeObserver = new ResizeObserver(function () {
      if (splitActive && !workspaceCollapsed && appEl.clientHeight > 0) {
        applySplitLayout();
      }
    });
    appResizeObserver.observe(appEl);
  }

  function setBusy(busy) {
    busyState = Boolean(busy);
    if (!busyState) {
      busyAction = null;
    }
    buttons.forEach(function (button) {
      button.disabled = busyState;
    });
    updateConnectButton();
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
    if (keepAliveInput) {
      keepAliveInput.checked = isEnabled;
    }
    if (keepAliveIntervalInput) {
      keepAliveIntervalInput.value = String(minutes);
      keepAliveIntervalInput.disabled = !isEnabled;
    }
    if (keepAliveIntervalGroup) {
      keepAliveIntervalGroup.classList.toggle('is-disabled', !isEnabled);
    }
  }

  function send(type) {
    if (busyState) {
      return;
    }
    busyAction = type;
    setBusy(true);
    vscode.postMessage({
      type: type,
      url: urlInput.value,
      remoteDir: remoteDirInput.value,
      pathMode: pathModeSelect ? pathModeSelect.value : 'workspaceRelative',
      workspaceLocation: workspaceLocationSelect ? workspaceLocationSelect.value : 'sidebar',
      keepAlive: keepAliveInput ? Boolean(keepAliveInput.checked) : true,
      keepAliveIntervalMinutes: clampKeepAliveMinutes(
        keepAliveIntervalInput ? keepAliveIntervalInput.value : 10
      )
    });
  }

  function sendDisconnect() {
    if (busyState) {
      return;
    }
    busyAction = 'disconnect';
    setBusy(true);
    vscode.postMessage({ type: 'disconnect' });
  }

  window.addEventListener('message', function (event) {
    const message = event.data;
    if (!message || !message.type) {
      return;
    }

    if (message.type === 'state') {
      const state = message.state || {};
      persistedUrl = state.url || '';
      urlInput.value = persistedUrl;
      remoteDirInput.value = state.remoteDir || '';
      if (pathModeSelect) {
        pathModeSelect.value = state.pathMode || 'workspaceRelative';
      }
      applyKeepAliveControls(state.keepAlive, state.keepAliveIntervalMinutes);
      applyConnectedUi(state.connected);
      setWorkspaceLocationUi(state.workspaceLocation || 'sidebar');
      settingsScrollbar.update();
      return;
    }

    if (message.type === 'workspaceLocation') {
      setWorkspaceLocationUi(message.workspaceLocation || 'sidebar');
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

  const DRAWER_TRANSITION_FALLBACK_MS = 220;
  let settingsDrawerOpen = false;
  let drawerCloseTimer;
  let drawerTransitionHandler = null;

  function cancelPendingDrawerHide() {
    if (drawerCloseTimer !== undefined) {
      clearTimeout(drawerCloseTimer);
      drawerCloseTimer = undefined;
    }
    if (drawerTransitionHandler && settingsDrawer) {
      settingsDrawer.removeEventListener('transitionend', drawerTransitionHandler);
      drawerTransitionHandler = null;
    }
  }

  function finishDrawerHide() {
    cancelPendingDrawerHide();
    if (settingsDrawerOpen) {
      return;
    }
    if (settingsDrawer) {
      settingsDrawer.classList.remove('is-animated');
      settingsDrawer.setAttribute('hidden', '');
    }
    if (settingsDrawerBackdrop) {
      settingsDrawerBackdrop.classList.remove('is-animated');
      settingsDrawerBackdrop.setAttribute('hidden', '');
    }
  }

  function setSettingsDrawerOpen(open) {
    const next = Boolean(open);
    if (settingsDrawerOpen === next) {
      return;
    }
    settingsDrawerOpen = next;
    closeHelp();

    if (next) {
      cancelPendingDrawerHide();
      const wasHidden = settingsDrawer ? settingsDrawer.hasAttribute('hidden') : false;
      if (settingsDrawer) {
        settingsDrawer.removeAttribute('hidden');
        if (wasHidden) {
          settingsDrawer.classList.remove('is-animated');
        }
      }
      if (settingsDrawerBackdrop) {
        settingsDrawerBackdrop.removeAttribute('hidden');
        if (wasHidden) {
          settingsDrawerBackdrop.classList.remove('is-animated');
        }
      }
      if (wasHidden && settingsDrawer) {
        // Commit the closed off-screen geometry before enabling the open transition.
        void settingsDrawer.offsetWidth;
      }
      if (settingsDrawer) {
        settingsDrawer.classList.add('is-animated', 'is-open');
        settingsDrawer.setAttribute('aria-hidden', 'false');
      }
      if (settingsDrawerBackdrop) {
        settingsDrawerBackdrop.classList.add('is-animated', 'is-open');
        settingsDrawerBackdrop.setAttribute('aria-hidden', 'false');
      }
      if (drawerCloseBtn) {
        drawerCloseBtn.focus();
      }
      drawerScrollbar.update();
      window.requestAnimationFrame(drawerScrollbar.update);
      return;
    }

    cancelPendingDrawerHide();
    if (settingsDrawer) {
      settingsDrawer.classList.add('is-animated');
      settingsDrawer.classList.remove('is-open');
      settingsDrawer.setAttribute('aria-hidden', 'true');
    }
    if (settingsDrawerBackdrop) {
      settingsDrawerBackdrop.classList.add('is-animated');
      settingsDrawerBackdrop.classList.remove('is-open');
      settingsDrawerBackdrop.setAttribute('aria-hidden', 'true');
    }

    if (settingsDrawer) {
      drawerTransitionHandler = function (event) {
        if (event && event.target === settingsDrawer && event.propertyName === 'transform') {
          finishDrawerHide();
        }
      };
      settingsDrawer.addEventListener('transitionend', drawerTransitionHandler);
    }
    drawerCloseTimer = setTimeout(finishDrawerHide, DRAWER_TRANSITION_FALLBACK_MS);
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

  const METRIC_KEYS = ['cpu', 'ram', 'gpu', 'disk', 'sessionDuration'];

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
      opt.textContent = value === '0' ? '仅手动刷新' : '每 ' + value + ' 秒刷新';
      metricsIntervalSelect.appendChild(opt);
    }
    metricsIntervalSelect.value = value;
  }

  function syncMetricChipClass(checkbox) {
    const parent = checkbox && checkbox.parentElement;
    if (parent && parent.classList) {
      parent.classList.toggle('is-checked', Boolean(checkbox.checked));
    }
  }

  function updateMetricsStripCounts() {
    const countFor = function (sel) {
      return METRIC_KEYS.filter(function (k) {
        return Boolean(sel && sel[k]);
      }).length;
    };
    if (sidebarMetricsCount) {
      sidebarMetricsCount.textContent =
        countFor(metricsConfig && metricsConfig.sidebar) + '/' + METRIC_KEYS.length;
    }
    if (statusBarMetricsCount) {
      statusBarMetricsCount.textContent =
        countFor(metricsConfig && metricsConfig.statusBar) + '/' + METRIC_KEYS.length;
    }
  }

  function applyMetricsConfigControls(config) {
    applyMetricsIntervalControl(config.refreshIntervalSeconds);
    metricsCheckboxes.forEach(function (checkbox) {
      const region = checkbox.dataset.metricsRegion;
      const key = checkbox.dataset.metricsKey;
      if (region && key && config[region]) {
        checkbox.checked = Boolean(config[region][key]);
        syncMetricChipClass(checkbox);
      }
    });
    updateMetricsStripCounts();
  }

  function createMetricRow(label, value, percent, tooltip, muted) {
    const hasBar = typeof percent === 'number' && Number.isFinite(percent);
    const row = document.createElement('div');
    row.className =
      'metric-row' + (muted ? ' is-muted' : '') + (hasBar ? '' : ' is-barless');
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

    if (hasBar) {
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

    if (metricsStatusText) {
      metricsStatusText.className = 'metrics-status-text';
      if (!connected) {
        metricsStatusText.textContent = '未连接';
      } else if (metricsState.status === 'error') {
        metricsStatusText.classList.add('is-error');
        metricsStatusText.textContent = '采集异常';
      } else if (metricsState.refreshing && !snap) {
        metricsStatusText.classList.add('is-loading');
        metricsStatusText.textContent = '采集中';
      } else {
        metricsStatusText.classList.add('is-connected');
        metricsStatusText.textContent = '已连接';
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
            '运行时长',
            fmtDuration(snap.sessionDurationMs),
            null,
            tipParts.join(' · '),
            false
          )
        );
      } else {
        const tip = !snap ? unavailableTip : '会话时长暂不可用';
        grid.appendChild(createMetricRow('运行时长', EMPTY_METRIC_VALUE, null, tip, true));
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
      syncMetricChipClass(checkbox);
      metricsConfig[region][key] = checkbox.checked;
      updateMetricsStripCounts();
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
      if (isDisconnectButtonMode()) {
        sendDisconnect();
      } else {
        send('save');
      }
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
      '在本地回环（127.0.0.1）启动受随机令牌保护的 MCP Bridge，供 Antigravity、Claude Code、Cursor、Codex、VS Code Copilot 等 AI 客户端操作 Kaggle 云端文件、探索 /kaggle/input 数据集、查看硬件资源、结构化读写 Notebook（含看图），并在开启执行开关后运行云端代码与管理后台任务；Kaggle JWT 凭据永不落盘。'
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
        pathMode: pathModeSelect ? pathModeSelect.value : 'workspaceRelative'
      });
    }, 250);
  }

  urlInput.addEventListener('input', updateConnectButton);
  urlInput.addEventListener('change', scheduleAutosave);
  remoteDirInput.addEventListener('change', scheduleAutosave);
  if (pathModeSelect) {
    pathModeSelect.addEventListener('change', scheduleAutosave);
  }
  if (workspaceLocationSelect) {
    workspaceLocationSelect.addEventListener('change', function () {
      const nextLocation = workspaceLocationSelect.value === 'explorer' ? 'explorer' : 'sidebar';
      setWorkspaceLocationUi(nextLocation);
      vscode.postMessage({
        type: 'setWorkspaceLocation',
        workspaceLocation: nextLocation
      });
    });
  }

  function postKeepAliveSettings() {
    const enabled = keepAliveInput ? Boolean(keepAliveInput.checked) : true;
    const minutes = clampKeepAliveMinutes(
      keepAliveIntervalInput ? keepAliveIntervalInput.value : 10
    );
    if (keepAliveIntervalInput) {
      keepAliveIntervalInput.value = String(minutes);
      keepAliveIntervalInput.disabled = !enabled;
    }
    if (keepAliveIntervalGroup) {
      keepAliveIntervalGroup.classList.toggle('is-disabled', !enabled);
    }
    vscode.postMessage({
      type: 'setKeepAlive',
      keepAlive: enabled,
      keepAliveIntervalMinutes: minutes
    });
  }

  if (keepAliveInput) {
    keepAliveInput.addEventListener('change', postKeepAliveSettings);
  }
  if (keepAliveIntervalInput) {
    keepAliveIntervalInput.addEventListener('change', postKeepAliveSettings);
  }

  function syncAiEnabledVisuals(enabled) {
    if (aiSubControlsEl) {
      aiSubControlsEl.classList.toggle('is-inactive', !enabled);
    }
    if (aiCopyMcpConfigBtn) {
      aiCopyMcpConfigBtn.classList.toggle('is-muted', !enabled);
    }
  }

  function applyAiControls(ai) {
    if (!ai) {
      return;
    }
    const enabled = Boolean(ai.enabled);
    if (aiEnabledInput) {
      aiEnabledInput.checked = enabled;
    }
    syncAiEnabledVisuals(enabled);
    const mode =
      ai.permissionMode === 'readOnly' || ai.permissionMode === 'full'
        ? ai.permissionMode
        : 'readWrite';
    aiPermissionModeControl.setValue(mode);
    updateAiPermissionHint(mode);
    if (aiAllowOutsideCheckbox) {
      aiAllowOutsideCheckbox.checked = Boolean(ai.allowOutsideRemoteDir);
    }
    if (aiAllowCodeExecutionCheckbox) {
      aiAllowCodeExecutionCheckbox.checked = Boolean(ai.allowCodeExecution);
    }
    if (aiBridgeStatusEl) {
      aiBridgeStatusEl.className = 'ai-status-bar';
      let labelText = '已停止';
      let endpointText = '未监听端口';
      if (ai.running && ai.port) {
        aiBridgeStatusEl.classList.add('is-running');
        labelText = '运行中';
        endpointText = '127.0.0.1:' + ai.port;
      } else if (enabled) {
        aiBridgeStatusEl.classList.add('is-starting');
        labelText = '启动中';
        endpointText = '正在启动本地 MCP Bridge…';
      }
      aiBridgeStatusEl.title = labelText + ' · ' + endpointText;
      if (aiStatusLabelEl) {
        aiStatusLabelEl.textContent = labelText;
      }
      if (aiBridgeStatusTextEl) {
        aiBridgeStatusTextEl.textContent = endpointText;
      } else {
        aiBridgeStatusEl.textContent = labelText + ' · ' + endpointText;
      }
    }
  }

  function postAiSettings() {
    const enabled = aiEnabledInput ? Boolean(aiEnabledInput.checked) : undefined;
    if (typeof enabled === 'boolean') {
      syncAiEnabledVisuals(enabled);
    }
    vscode.postMessage({
      type: 'setAiSettings',
      enabled: enabled,
      permissionMode: aiPermissionModeControl.getValue(),
      allowOutsideRemoteDir: aiAllowOutsideCheckbox
        ? Boolean(aiAllowOutsideCheckbox.checked)
        : undefined,
      allowCodeExecution: aiAllowCodeExecutionCheckbox
        ? Boolean(aiAllowCodeExecutionCheckbox.checked)
        : undefined
    });
  }

  if (aiEnabledInput) {
    aiEnabledInput.addEventListener('change', postAiSettings);
  }
  if (aiAllowOutsideCheckbox) {
    aiAllowOutsideCheckbox.addEventListener('change', postAiSettings);
  }
  if (aiAllowCodeExecutionCheckbox) {
    aiAllowCodeExecutionCheckbox.addEventListener('change', postAiSettings);
  }

  let copyFeedbackTimer;
  if (aiCopyMcpConfigBtn) {
    aiCopyMcpConfigBtn.addEventListener('click', function () {
      vscode.postMessage({
        type: 'copyMcpConfig',
        format: aiMcpFormatSelect ? aiMcpFormatSelect.value : 'mcpServers'
      });
      aiCopyMcpConfigBtn.classList.add('is-copied');
      if (aiCopyMcpConfigLabelEl) {
        clearTimeout(copyFeedbackTimer);
        aiCopyMcpConfigLabelEl.textContent = '已复制 MCP 配置';
        copyFeedbackTimer = setTimeout(function () {
          aiCopyMcpConfigBtn.classList.remove('is-copied');
          aiCopyMcpConfigLabelEl.textContent = '复制 MCP 配置';
        }, 1800);
      }
    });
  }

  syncAiEnabledVisuals(false);
  vscode.postMessage({ type: 'ready' });
})();
