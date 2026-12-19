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
  const languageSelect = document.getElementById('language');
  const pathModeSelect = document.getElementById('pathMode');
  const workspaceLocationSelect = document.getElementById('workspaceLocation');
  const syncInput = document.getElementById('workingDirSync');
  if (syncInput) syncInput.addEventListener('change', () => {
    syncInput.checked = !syncInput.checked;
    vscode.postMessage({ type: 'toggleWorkingDir' });
  });
  const saveButton = document.getElementById('save');
  const testButton = document.getElementById('testConnection');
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
  const mcpEnabledInput = document.getElementById('mcpEnabled');
  const mcpPermissionModeEl = document.getElementById('mcpPermissionMode');
  const mcpPermissionHintEl = document.getElementById('mcpPermissionHint');
  const mcpPermissionHintTextEl = document.getElementById('mcpPermissionHintText');
  const mcpAllowOutsideCheckbox = document.getElementById('mcpAllowOutsideRemoteDir');
  const mcpAllowCodeExecutionCheckbox = document.getElementById('mcpAllowCodeExecution');
  const mcpSubControlsEl = document.getElementById('mcpSubControls');
  const mcpFormatSelect = document.getElementById('mcpFormat');
  const mcpCopyConfigBtn = document.getElementById('mcpCopyConfig');
  const mcpCopyConfigLabelEl = document.getElementById('mcpCopyConfigLabel');
  const projectErrorBanner = document.getElementById('projectErrorBanner');
  const projectErrorReasonEl = document.getElementById('projectErrorReason');
  const projectErrorPathEl = document.getElementById('projectErrorPath');
  const projectErrorOpenBtn = document.getElementById('projectErrorOpen');
  const projectErrorRetryBtn = document.getElementById('projectErrorRetry');
  const metricsCheckboxes = Array.prototype.slice.call(
    document.querySelectorAll('input[data-metrics-region][data-metrics-key]')
  );
  const buttons = Array.prototype.slice.call(
    document.querySelectorAll(
      '.settings-pane button:not(.info-button):not(.metrics-icon-btn):not(.drawer-close-btn):not(.project-error-btn)'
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

  const I18N = {
    'metrics.disabled': 'Monitoring disabled',
    'metrics.disconnected': 'Disconnected',
    'metrics.connected': 'Connected',
    'metrics.error': 'Error',
    'metrics.errorDot': 'Status collection error',
    'metrics.loading': 'Collecting',
    'metrics.loadingDot': 'Collecting runtime status',
    'metrics.notConnectedSession': 'Not connected to a Kaggle session',
    'metrics.collectFailed': 'Collection failed: {error}',
    'metrics.unknownError': 'Unknown error',
    'metrics.manualHint': 'Click refresh to collect metrics.',
    'metrics.collecting': 'Collecting runtime status…',
    'metrics.quota': 'Quota {cores} vCPU',
    'metrics.cpuPending': 'CPU data pending refresh',
    'metrics.ramAnon': 'Anon {value}',
    'metrics.ramCache': 'Cache {value}',
    'metrics.ramPending': 'RAM data pending refresh',
    'metrics.gpuUtil': ' · Util ',
    'metrics.gpuVram': ' · VRAM ',
    'metrics.tpuEnabled': 'Enabled',
    'metrics.tpuTip': 'TPU accelerator detected',
    'metrics.noGpu': 'No GPU available in current session',
    'metrics.mountPath': 'Mount path: ',
    'metrics.diskLabel': 'Disk',
    'metrics.diskPending': 'Disk data pending refresh',
    'metrics.startedAt': 'Started at ',
    'metrics.activeKernels': 'Active kernels ',
    'metrics.durationLabel': 'Duration',
    'metrics.durationUnavailable': 'Session duration unavailable',
    'metrics.refreshError': 'Refresh error: {error}',
    'metrics.updatedAt': 'Updated {time}',
    'form.connect': 'Connect',
    'form.disconnect': 'Disconnect',
    'form.connecting': 'Connecting…',
    'form.disconnecting': 'Disconnecting…',
    'form.projectBlockedTitle': 'Project configuration failed to load; repair or retry first',
    'form.disconnectTitle': 'Disconnect current Kaggle session (keeps saved URL)',
    'form.connectTitle': 'Save settings and connect to Kaggle',
    'drawer.refreshOff': 'Off',
    'drawer.refreshManual': 'Manual only',
    'drawer.refreshEvery': 'Every {seconds}s',
    'drawer.mcpPermReadOnlyHint': 'Allow reading and searching files only',
    'drawer.mcpPermReadWriteHint': 'Allow reading and editing; deletion forbidden',
    'drawer.mcpPermFullHint': 'Allow reading, editing, and deleting (except protected roots)',
    'drawer.mcpCopyBtn': 'Copy MCP Config',
    'drawer.mcpCopiedBtn': 'Copied MCP Config',
    'help.url':
      'Kaggle Notebook → Run → Kaggle Jupyter Server → copy VS Code Compatible URL (stored encrypted per workspace).',
    'help.remoteDir':
      'Relative to Jupyter root (/kaggle/working on Kaggle); required and stored per workspace.',
    'help.pathMode': 'Preserving relative paths prevents same-name files from overwriting each other.',
    'help.workspaceLocation': 'Switch where the Kaggle Workspace remote tree is displayed.',
    'help.statusMonitor': 'Configure how often Notebook runtime metrics are refreshed.',
    'help.mcp':
      'Authorize external AI clients to access this project via MCP, even when VS Code is closed. Enabling code execution lets Python and Shell access files outside REMOTE_DIR.'
  };

  function tr(key, params) {
    let text = Object.prototype.hasOwnProperty.call(I18N, key) ? I18N[key] : key;
    if (params) {
      Object.keys(params).forEach(function (k) {
        text = text.replace(new RegExp('\\{' + k + '\\}', 'g'), String(params[k]));
      });
    }
    return text;
  }

  let currentMcpPermissionMode = 'readWrite';

  function updateMcpPermissionHint(mode) {
    const key = mode === 'readOnly' || mode === 'full' ? mode : 'readWrite';
    currentMcpPermissionMode = key;
    const hintKey =
      key === 'readOnly'
        ? 'drawer.mcpPermReadOnlyHint'
        : key === 'full'
          ? 'drawer.mcpPermFullHint'
          : 'drawer.mcpPermReadWriteHint';
    const text = tr(hintKey);
    if (mcpPermissionHintTextEl) {
      mcpPermissionHintTextEl.textContent = text;
    } else if (mcpPermissionHintEl) {
      mcpPermissionHintEl.textContent = text;
    }
    if (mcpPermissionHintEl) {
      mcpPermissionHintEl.classList.toggle('is-warn', key === 'full');
    }
  }

  const mcpPermissionModeControl = createSegmentedControl(
    mcpPermissionModeEl,
    'readWrite',
    function (nextMode) {
      updateMcpPermissionHint(nextMode);
      postMcpPatch({ permissionMode: nextMode });
    }
  );
  updateMcpPermissionHint('readWrite');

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
  let projectBlocked = false;
  let currentProjectErrorFile = '';
  let mcpMutationSeq = 0;

  function setWorkspaceLocationUi(location) {
    const normalized = location === 'explorer' ? 'explorer' : 'sidebar';
    if (languageSelect) {
    languageSelect.addEventListener('change', function () {
      vscode.postMessage({
        type: 'setLanguage',
        language: languageSelect.value || 'auto'
      });
    });
  }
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
    testButton.disabled = busyState || projectBlocked;
    if (!saveButton) {
      return;
    }
    if (busyState) {
      saveButton.disabled = true;
      if (busyAction === 'test') return;
      const isDisconnecting = busyAction === 'disconnect';
      saveButton.classList.toggle('is-primary', !isDisconnecting);
      saveButton.classList.toggle('is-danger', isDisconnecting);
      saveButton.textContent = isDisconnecting ? tr('form.disconnecting') : tr('form.connecting');
      return;
    }
    if (projectBlocked) {
      saveButton.disabled = true;
      saveButton.classList.add('is-primary');
      saveButton.classList.remove('is-danger');
      saveButton.textContent = tr('form.connect');
      saveButton.title = tr('form.projectBlockedTitle');
      return;
    }
    saveButton.disabled = false;
    const showDisconnect = isDisconnectButtonMode();
    saveButton.classList.toggle('is-primary', !showDisconnect);
    saveButton.classList.toggle('is-danger', showDisconnect);
    saveButton.textContent = showDisconnect ? tr('form.disconnect') : tr('form.connect');
    saveButton.title = showDisconnect ? tr('form.disconnectTitle') : tr('form.connectTitle');
  }

  function applyProjectErrorUi(err) {
    projectBlocked = Boolean(err);
    currentProjectErrorFile = err && err.file ? String(err.file) : '';
    if (projectErrorBanner) {
      projectErrorBanner.classList.toggle('hidden', !projectBlocked);
    }
    if (projectErrorReasonEl) {
      projectErrorReasonEl.textContent = err && err.reason ? String(err.reason) : '';
    }
    if (projectErrorPathEl) {
      projectErrorPathEl.textContent = currentProjectErrorFile;
      projectErrorPathEl.classList.toggle('hidden', !currentProjectErrorFile);
    }
    if (projectErrorOpenBtn) {
      projectErrorOpenBtn.classList.toggle('hidden', !currentProjectErrorFile);
    }
    const disabledInputs = [
      urlInput,
      remoteDirInput,
      pathModeSelect,
      mcpEnabledInput,
      mcpAllowOutsideCheckbox,
      mcpAllowCodeExecutionCheckbox,
      mcpCopyConfigBtn
    ];
    disabledInputs.forEach(function (el) {
      if (el) el.disabled = projectBlocked;
    });
    if (extraControlsDisabledSync) {
      extraControlsDisabledSync(projectBlocked);
    }
    updateConnectButton();
  }

  if (projectErrorOpenBtn) {
    projectErrorOpenBtn.addEventListener('click', function () {
      vscode.postMessage({ type: 'openProjectConfig', file: currentProjectErrorFile });
    });
  }
  if (projectErrorRetryBtn) {
    projectErrorRetryBtn.addEventListener('click', function () {
      vscode.postMessage({ type: 'retryLoadProject' });
    });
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

  let extraControlsDisabledSync = null;
  let extraStateApply = null;
  let extraMessageHandler = null;
  let extraSendFields = null;
  let extraLocaleApply = null;

  function applyLocale(locale, language, strings) {
    if (strings && typeof strings === 'object') {
      Object.assign(I18N, strings);
    }
    if (locale && document.documentElement && document.documentElement.setAttribute) {
      document.documentElement.setAttribute('lang', String(locale));
    }
    if (languageSelect && typeof language === 'string') {
      languageSelect.value = language;
    }
    HELP_TEXT.url = tr('help.url');
    HELP_TEXT.remoteDir = tr('help.remoteDir');
    HELP_TEXT.pathMode = tr('help.pathMode');
    HELP_TEXT.workspaceLocation = tr('help.workspaceLocation');
    HELP_TEXT.statusMonitor = tr('help.statusMonitor');
    HELP_TEXT.mcp = tr('help.mcp');
    if (extraLocaleApply) {
      extraLocaleApply(strings || I18N);
    }
    if (document.querySelectorAll) {
      Array.prototype.slice.call(document.querySelectorAll('[data-i18n]')).forEach(function (el) {
        const key = el.getAttribute && el.getAttribute('data-i18n');
        if (key && Object.prototype.hasOwnProperty.call(I18N, key)) {
          el.textContent = I18N[key];
        }
      });
      Array.prototype.slice
        .call(document.querySelectorAll('[data-i18n-title]'))
        .forEach(function (el) {
          const key = el.getAttribute && el.getAttribute('data-i18n-title');
          if (key && Object.prototype.hasOwnProperty.call(I18N, key)) {
            el.title = I18N[key];
          }
        });
      Array.prototype.slice
        .call(document.querySelectorAll('[data-i18n-placeholder]'))
        .forEach(function (el) {
          const key = el.getAttribute && el.getAttribute('data-i18n-placeholder');
          if (key && Object.prototype.hasOwnProperty.call(I18N, key)) {
            el.placeholder = I18N[key];
          }
        });
      Array.prototype.slice
        .call(document.querySelectorAll('[data-i18n-aria-label]'))
        .forEach(function (el) {
          const key = el.getAttribute && el.getAttribute('data-i18n-aria-label');
          if (key && Object.prototype.hasOwnProperty.call(I18N, key)) {
            el.setAttribute('aria-label', I18N[key]);
          }
        });
    }
    if (metricsIntervalSelect && metricsIntervalSelect.options) {
      Array.prototype.slice.call(metricsIntervalSelect.options).forEach(function (opt) {
        if (opt.value === 'off') {
          opt.textContent = tr('drawer.refreshOff');
          return;
        }
        opt.textContent =
          opt.value === '0'
            ? tr('drawer.refreshManual')
            : tr('drawer.refreshEvery', { seconds: opt.value });
      });
    }
    updateConnectButton();
    updateMcpPermissionHint(currentMcpPermissionMode);
    if (mcpCopyConfigLabelEl && mcpCopyConfigBtn && !mcpCopyConfigBtn.classList.contains('is-copied')) {
      mcpCopyConfigLabelEl.textContent = tr('drawer.mcpCopyBtn');
    }
    renderMetricsCard();
    closeHelp();
  }

  function send(type) {
    if (busyState || projectBlocked) {
      return;
    }
    busyAction = type;
    setBusy(true);
    const payload = {
      type: type,
      url: urlInput.value,
      remoteDir: remoteDirInput.value,
      pathMode: pathModeSelect ? pathModeSelect.value : 'workspaceRelative',
      workspaceLocation: workspaceLocationSelect ? workspaceLocationSelect.value : 'sidebar'
    };
    if (extraSendFields) {
      Object.assign(payload, extraSendFields());
    }
    vscode.postMessage(payload);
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

    if (message.type === 'locale') {
      applyLocale(message.locale, message.language, message.strings);
      return;
    }

    if (message.type === 'state') {
      const state = message.state || {};
      if (syncInput) syncInput.checked = Boolean(state.syncEnabled);
      persistedUrl = state.url || '';
      urlInput.value = persistedUrl;
      remoteDirInput.value = state.remoteDir || '';
      if (languageSelect && typeof state.language === 'string') {
        languageSelect.value = state.language;
      }
      if (pathModeSelect) {
        pathModeSelect.value = state.pathMode || 'workspaceRelative';
      }
      if (extraStateApply) {
        extraStateApply(state);
      }
      applyConnectedUi(state.connected);
      applyProjectErrorUi(state.projectError || null);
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

    if (extraMessageHandler && extraMessageHandler(message)) {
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

    if (message.type === 'mcpState') {
      if (message.mcp) {
        applyMcpControls(message.mcp);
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
    enabled: false,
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
      opt.textContent =
        value === '0'
          ? tr('drawer.refreshManual')
          : tr('drawer.refreshEvery', { seconds: value });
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
    if (config.enabled) {
      applyMetricsIntervalControl(config.refreshIntervalSeconds);
    } else if (metricsIntervalSelect) {
      metricsIntervalSelect.value = 'off';
    }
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
    const off = !metricsConfig.enabled;
    metricsCard.classList.toggle('is-off', off);
    const shouldShowCard = off || hasAnySidebarMetric(sel);
    metricsBody.classList.toggle('hidden', off);
    if (metricsRefreshBtn) metricsRefreshBtn.classList.toggle('hidden', off);
    if (metricsDot) metricsDot.classList.toggle('hidden', off);
    metricsCard.classList.toggle('hidden', !shouldShowCard);
    if (!shouldShowCard) {
      settingsScrollbar.update();
      return;
    }

    if (off) {
      metricsBody.textContent = '';
      if (metricsStatusText) {
        metricsStatusText.className = 'metrics-status-text';
        metricsStatusText.textContent = tr('metrics.disabled');
      }
      if (metricsRefreshBtn) {
        metricsRefreshBtn.disabled = true;
        metricsRefreshBtn.classList.remove('is-spinning');
      }
      settingsScrollbar.update();
      return;
    }

    const connected = Boolean(metricsState.connected);
    const snap = connected ? metricsState.snapshot : null;

    if (metricsDot) {
      metricsDot.className = 'metrics-dot';
      if (!connected) {
        metricsDot.classList.add('is-disconnected');
        metricsDot.title = tr('metrics.disconnected');
      } else if (metricsState.status === 'error') {
        metricsDot.classList.add('is-error');
        metricsDot.title = tr('metrics.errorDot');
      } else if (metricsState.refreshing && !snap) {
        metricsDot.classList.add('is-loading');
        metricsDot.title = tr('metrics.loadingDot');
      } else {
        metricsDot.classList.add('is-connected');
        metricsDot.title = tr('metrics.connected');
      }
    }

    if (metricsStatusText) {
      metricsStatusText.className = 'metrics-status-text';
      if (!connected) {
        metricsStatusText.textContent = tr('metrics.disconnected');
      } else if (metricsState.status === 'error') {
        metricsStatusText.classList.add('is-error');
        metricsStatusText.textContent = tr('metrics.error');
      } else if (metricsState.refreshing && !snap) {
        metricsStatusText.classList.add('is-loading');
        metricsStatusText.textContent = tr('metrics.loading');
      } else {
        metricsStatusText.classList.add('is-connected');
        metricsStatusText.textContent = tr('metrics.connected');
      }
    }

    if (metricsRefreshBtn) {
      metricsRefreshBtn.disabled = !connected || Boolean(metricsState.refreshing);
      metricsRefreshBtn.classList.toggle('is-spinning', Boolean(metricsState.refreshing));
    }

    metricsBody.textContent = '';

    const unavailableTip = !connected
      ? tr('metrics.notConnectedSession')
      : metricsState.status === 'error'
        ? tr('metrics.collectFailed', { error: metricsState.lastError || tr('metrics.unknownError') })
        : metricsConfig.refreshIntervalSeconds === 0 && !metricsState.refreshing
          ? tr('metrics.manualHint')
          : tr('metrics.collecting');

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
            : tr('metrics.quota', { cores: coresLabel })) +
          ' (' +
          cpu.source +
          ')';
        grid.appendChild(createMetricRow('CPU', fmtPercent(pct), pct, tip, false));
      } else {
        const tip = !snap
          ? unavailableTip
          : cpu && typeof cpu.limitCores === 'number'
            ? tr('metrics.quota', {
                cores: Number.isInteger(cpu.limitCores)
                  ? String(cpu.limitCores)
                  : cpu.limitCores.toFixed(1)
              }) +
              ' (' +
              cpu.source +
              ')'
            : tr('metrics.cpuPending');
        grid.appendChild(createMetricRow('CPU', EMPTY_METRIC_VALUE, 0, tip, true));
      }
    }

    if (sel.ram) {
      const ram = snap && snap.ram;
      if (ram && ram.limitBytes > 0) {
        const pct = (ram.workingSetBytes / ram.limitBytes) * 100;
        const extras = [];
        if (typeof ram.anonBytes === 'number') {
          extras.push(tr('metrics.ramAnon', { value: fmtGiB(ram.anonBytes) }));
        }
        if (typeof ram.fileBytes === 'number') {
          extras.push(tr('metrics.ramCache', { value: fmtGiB(ram.fileBytes) }));
        }
        const tip =
          'Working Set ' +
          fmtGiB(ram.workingSetBytes) +
          ' / ' +
          fmtGiB(ram.limitBytes) +
          (extras.length ? ' (' + extras.join(' · ') + ')' : '');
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
        const tip = !snap ? unavailableTip : tr('metrics.ramPending');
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
            tr('metrics.gpuUtil') +
            utilText +
            (hasVram
              ? tr('metrics.gpuVram') +
                fmtGiB(gpu.memUsedMiB * MIB) +
                ' / ' +
                fmtGiB(gpu.memTotalMiB * MIB)
              : '') +
            tempText;
          grid.appendChild(createMetricRow(label, val, barPct, tip, false));
        });
      } else if (snap && snap.tpuDetected) {
        grid.appendChild(
          createMetricRow('TPU', tr('metrics.tpuEnabled'), null, tr('metrics.tpuTip'), false)
        );
      } else {
        const tip = !snap ? unavailableTip : tr('metrics.noGpu');
        grid.appendChild(createMetricRow('GPU', EMPTY_METRIC_VALUE, 0, tip, true));
      }
    }

    if (sel.disk) {
      const disk = snap && snap.disk;
      if (disk && disk.totalBytes > 0) {
        const pct = (disk.usedBytes / disk.totalBytes) * 100;
        const val = fmtCompactBytes(disk.usedBytes) + '/' + fmtGiBShort(disk.totalBytes) + 'G';
        const tip =
          tr('metrics.mountPath') +
          disk.path +
          ' (' +
          fmtGiB(disk.usedBytes) +
          ' / ' +
          fmtGiB(disk.totalBytes) +
          ')';
        grid.appendChild(createMetricRow(tr('metrics.diskLabel'), val, pct, tip, false));
      } else {
        const tip = !snap ? unavailableTip : tr('metrics.diskPending');
        grid.appendChild(
          createMetricRow(tr('metrics.diskLabel'), EMPTY_METRIC_VALUE, 0, tip, true)
        );
      }
    }

    if (sel.sessionDuration) {
      if (snap && typeof snap.sessionDurationMs === 'number') {
        const tipParts = [];
        if (snap.startedAt) {
          tipParts.push(tr('metrics.startedAt') + fmtClock(Date.parse(snap.startedAt)));
        }
        if (typeof snap.kernelsCount === 'number') {
          tipParts.push(tr('metrics.activeKernels') + snap.kernelsCount);
        }
        grid.appendChild(
          createMetricRow(
            tr('metrics.durationLabel'),
            fmtDuration(snap.sessionDurationMs),
            null,
            tipParts.join(' · '),
            false
          )
        );
      } else {
        const tip = !snap ? unavailableTip : tr('metrics.durationUnavailable');
        grid.appendChild(
          createMetricRow(tr('metrics.durationLabel'), EMPTY_METRIC_VALUE, null, tip, true)
        );
      }
    }

    metricsBody.appendChild(grid);

    const footer = document.createElement('div');
    if (!connected) {
      footer.className = 'metrics-footer';
      footer.textContent = tr('metrics.notConnectedSession');
    } else if (!snap) {
      const isError = metricsState.status === 'error';
      footer.className = 'metrics-footer' + (isError ? ' has-error' : '');
      footer.textContent = unavailableTip;
    } else {
      footer.className = 'metrics-footer' + (metricsState.lastError ? ' has-error' : '');
      footer.textContent = metricsState.lastError
        ? tr('metrics.refreshError', { error: metricsState.lastError })
        : tr('metrics.updatedAt', { time: fmtClock(snap.collectedAt) });
    }
    metricsBody.appendChild(footer);

    settingsScrollbar.update();
  }

  if (metricsRefreshBtn) {
    metricsRefreshBtn.addEventListener('click', function () {
      if (!metricsConfig.enabled || !metricsState.connected || metricsState.refreshing) {
        return;
      }
      vscode.postMessage({ type: 'refreshMetrics' });
    });
  }

  if (metricsIntervalSelect) {
    metricsIntervalSelect.addEventListener('change', function () {
      const nextSeconds = metricsIntervalSelect.value === 'off' ? null : Number(metricsIntervalSelect.value);
      if (nextSeconds === null || Number.isFinite(nextSeconds)) {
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
    url: tr('help.url'),
    remoteDir: tr('help.remoteDir'),
    pathMode: tr('help.pathMode'),
    workspaceLocation: tr('help.workspaceLocation'),
    statusMonitor: tr('help.statusMonitor'),
    mcp: tr('help.mcp')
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
  // A click moves focus before firing click. Do not persist the draft on blur.
  testButton.addEventListener('mousedown', function (event) {
    event.preventDefault();
  });
  testButton.addEventListener('click', function () {
    clearTimeout(autosaveTimer);
    send('test');
  });
  function scheduleAutosave() {
    clearTimeout(autosaveTimer);
    if (busyAction === 'test') return;
    autosaveTimer = setTimeout(function () {
      if (document.activeElement === testButton) return;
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
  if (languageSelect) {
    languageSelect.addEventListener('change', function () {
      vscode.postMessage({
        type: 'setLanguage',
        language: languageSelect.value || 'auto'
      });
    });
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

  if (typeof __KC_KEEP_ALIVE__ === 'undefined' || __KC_KEEP_ALIVE__) {
    const keepAliveInput = document.getElementById('keepAlive');
    const keepAliveIntervalInput = document.getElementById('keepAliveInterval');
    const keepAliveIntervalGroup = document.getElementById('keepAliveIntervalGroup');

    HELP_TEXT.keepAlive = 'Keep the Kaggle session alive in the background on the configured interval.';

    extraLocaleApply = function (strings) {
      if (strings && strings['keepAlive.helpText']) {
        HELP_TEXT.keepAlive = strings['keepAlive.helpText'];
      }
    };

    const clampKeepAliveMinutes = function (raw) {
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) {
        return 10;
      }
      return Math.min(30, Math.max(1, Math.floor(parsed)));
    };

    const applyKeepAliveControls = function (enabled, intervalMinutes) {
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
    };

    const postKeepAliveSettings = function () {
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

    extraControlsDisabledSync = function (blocked) {
      if (keepAliveInput) {
        keepAliveInput.disabled = blocked;
      }
      if (keepAliveIntervalInput) {
        keepAliveIntervalInput.disabled = blocked || (keepAliveInput ? !keepAliveInput.checked : false);
      }
    };

    extraStateApply = function (state) {
      applyKeepAliveControls(state.keepAlive, state.keepAliveIntervalMinutes);
    };

    extraMessageHandler = function (message) {
      if (message.type === 'keepAliveSettings') {
        applyKeepAliveControls(message.keepAlive, message.keepAliveIntervalMinutes);
        return true;
      }
      return false;
    };

    extraSendFields = function () {
      return {
        keepAlive: keepAliveInput ? Boolean(keepAliveInput.checked) : true,
        keepAliveIntervalMinutes: clampKeepAliveMinutes(
          keepAliveIntervalInput ? keepAliveIntervalInput.value : 10
        )
      };
    };

    if (keepAliveInput) {
      keepAliveInput.addEventListener('change', postKeepAliveSettings);
    }
    if (keepAliveIntervalInput) {
      keepAliveIntervalInput.addEventListener('change', postKeepAliveSettings);
    }
  }

  function syncMcpEnabledVisuals(enabled) {
    if (mcpSubControlsEl) {
      mcpSubControlsEl.classList.toggle('is-inactive', !enabled);
    }
    if (mcpCopyConfigBtn) {
      mcpCopyConfigBtn.classList.toggle('is-muted', !enabled);
    }
  }

  function applyMcpControls(mcp) {
    if (!mcp) {
      return;
    }
    if (typeof mcp.ackSeq === 'number' && mcp.ackSeq < mcpMutationSeq && !mcp.force) {
      return;
    }
    if (mcp.force && typeof mcp.ackSeq === 'number' && mcp.ackSeq > mcpMutationSeq) {
      mcpMutationSeq = mcp.ackSeq;
    }
    const enabled = Boolean(mcp.enabled);
    if (mcpEnabledInput) {
      mcpEnabledInput.checked = enabled;
    }
    syncMcpEnabledVisuals(enabled);
    const mode =
      mcp.permissionMode === 'readOnly' || mcp.permissionMode === 'full'
        ? mcp.permissionMode
        : 'readWrite';
    mcpPermissionModeControl.setValue(mode);
    updateMcpPermissionHint(mode);
    if (mcpAllowOutsideCheckbox) {
      mcpAllowOutsideCheckbox.checked = Boolean(mcp.allowOutsideRemoteDir);
    }
    if (mcpAllowCodeExecutionCheckbox) {
      mcpAllowCodeExecutionCheckbox.checked = Boolean(mcp.allowCodeExecution);
    }
  }

  function postMcpPatch(patch) {
    if (projectBlocked) {
      return;
    }
    if (typeof patch.enabled === 'boolean') {
      syncMcpEnabledVisuals(patch.enabled);
    }
    mcpMutationSeq += 1;
    vscode.postMessage(Object.assign({ type: 'setMcpSettings', seq: mcpMutationSeq }, patch));
  }

  if (mcpEnabledInput) {
    mcpEnabledInput.addEventListener('change', function () {
      postMcpPatch({ enabled: Boolean(mcpEnabledInput.checked) });
    });
  }
  if (mcpAllowOutsideCheckbox) {
    mcpAllowOutsideCheckbox.addEventListener('change', function () {
      postMcpPatch({ allowOutsideRemoteDir: Boolean(mcpAllowOutsideCheckbox.checked) });
    });
  }
  if (mcpAllowCodeExecutionCheckbox) {
    mcpAllowCodeExecutionCheckbox.addEventListener('change', function () {
      postMcpPatch({ allowCodeExecution: Boolean(mcpAllowCodeExecutionCheckbox.checked) });
    });
  }

  let copyFeedbackTimer;
  if (mcpCopyConfigBtn) {
    mcpCopyConfigBtn.addEventListener('click', function () {
      vscode.postMessage({
        type: 'copyMcpConfig',
        format: mcpFormatSelect ? mcpFormatSelect.value : 'mcpServers'
      });
      mcpCopyConfigBtn.classList.add('is-copied');
      if (mcpCopyConfigLabelEl) {
        clearTimeout(copyFeedbackTimer);
        mcpCopyConfigLabelEl.textContent = tr('drawer.mcpCopiedBtn');
        copyFeedbackTimer = setTimeout(function () {
          mcpCopyConfigBtn.classList.remove('is-copied');
          mcpCopyConfigLabelEl.textContent = tr('drawer.mcpCopyBtn');
        }, 1800);
      }
    });
  }

  syncMcpEnabledVisuals(false);
  vscode.postMessage({ type: 'ready' });
})();
