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
  const buttons = Array.prototype.slice.call(
    document.querySelectorAll('.settings-pane button:not(.info-button)')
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

    if (message.type === 'triggerSave') {
      send('save');
      return;
    }

    if (message.type === 'busy') {
      setBusy(message.busy);
    }
  });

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
      '切换 Kaggle Workspace 远端目录树的显示位置：放在左侧资源管理器（Explorer）中，或显示在当前设置面板下方。切换后立即生效。',
    keepAlive:
      '连接期间按设定间隔（1~30 分钟）后台保活：优先复用 __notebook_source__.ipynb 主内核执行静默心跳（pass）并校验内核 last_activity，不可用时回退 API 探活。悬停右下角状态栏可查看状态，修改后立即生效。'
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
    if (event.key === 'Escape' && helpAnchor) {
      const anchor = helpAnchor;
      closeHelp();
      anchor.focus();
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

  vscode.postMessage({ type: 'ready' });
})();
