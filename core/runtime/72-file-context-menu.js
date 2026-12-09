  /**
   * Part 72: File Context Menu
   * Enhances right-click on file pills / file links in chat with:
   *   - Open File
   *   - Open With ▸ (submenu: Antigravity Preview, System Default, detected editors, Choose Another App...)
   *   - ──────────
   *   - Copy Path
   *   - Reveal in Explorer / Finder / Folder
   */
  if (ENABLED && MODULES.fileContextMenu !== false && !IS_SWARM_PLUGIN_FRAME) {
    const LOCAL_PATH_RE = /^(?:file:\/\/\/?|[A-Za-z]:[\\/]|\\\\[^\\]|\/(?:Users|home|tmp|var|opt|etc|mnt|Volumes)\/)/;
    const PLATFORM = String(boot.platform || '');
    const USE_ZH = MODULES.i18n !== false;

    const LABELS = USE_ZH
      ? {
          openFile: '打开文件',
          openWith: '打开方式',
          previewInAg: 'Antigravity 预览',
          systemDefault: '系统默认程序',
          chooseApp: '选择其他应用...',
          copyPath: '复制路径',
          reveal: PLATFORM === 'darwin' ? '在访达中显示' : PLATFORM === 'linux' ? '打开所在文件夹' : '在资源管理器打开',
          copied: (p) => `已复制路径: ${p}`,
          copyFailed: '复制路径失败',
          actionFailed: '操作失败'
        }
      : {
          openFile: 'Open File',
          openWith: 'Open With',
          previewInAg: 'Preview in Antigravity',
          systemDefault: 'System Default',
          chooseApp: 'Choose Another App...',
          copyPath: 'Copy Path',
          reveal: PLATFORM === 'darwin' ? 'Reveal in Finder' : PLATFORM === 'linux' ? 'Open Containing Folder' : 'Reveal in Explorer',
          copied: (p) => `Copied path: ${p}`,
          copyFailed: 'Failed to copy path',
          actionFailed: 'Action failed'
        };

    let menuEl = null;
    let submenuEl = null;
    let toastEl = null;
    let toastTimer = null;
    let hoverCloseTimer = null;
    let reqSeq = 0;
    const pendingReqs = new Map();
    let cachedApps = [];

    window.__ag_on_file_context_result = (reqId, result) => {
      const entry = pendingReqs.get(reqId);
      if (!entry) return;
      pendingReqs.delete(reqId);
      clearTimeout(entry.timer);
      entry.resolve(result || { ok: false });
    };

    function callHostFileAction(payload) {
      return new Promise((resolve) => {
        if (typeof window.__agFileContextAction !== 'function') {
          resolve({ ok: false, error: LABELS.actionFailed });
          return;
        }
        const reqId = `fc-${++reqSeq}`;
        const timer = setTimeout(() => {
          pendingReqs.delete(reqId);
          resolve({ ok: false, error: LABELS.actionFailed });
        }, 4000);
        pendingReqs.set(reqId, { resolve, timer });
        try {
          window.__agFileContextAction(JSON.stringify(Object.assign({ reqId }, payload)));
        } catch {
          pendingReqs.delete(reqId);
          clearTimeout(timer);
          resolve({ ok: false, error: LABELS.actionFailed });
        }
      });
    }

    callHostFileAction({ action: 'listApps' }).then((res) => {
      if (res && res.ok && Array.isArray(res.apps)) {
        cachedApps = res.apps;
      }
    });

    function normalizeClientPath(raw) {
      if (!raw || typeof raw !== 'string') return '';
      let p = raw.trim();
      if (p.startsWith('file://')) {
        p = p.replace(/^file:\/\/\/?/, '');
        try {
          p = decodeURIComponent(p);
        } catch {
          // ignore
        }
        if (/^\/[A-Za-z]:\//.test(p)) {
          p = p.slice(1);
        } else if (PLATFORM !== 'win32' && !p.startsWith('/') && !/^[A-Za-z]:/.test(p)) {
          p = '/' + p;
        }
      }
      p = p.replace(/#L\d+(?:-L\d+)?$/i, '');
      p = p.replace(/:(\d+)(?::(\d+))?$/, '');
      if (/^[A-Za-z]:\//.test(p)) {
        p = p.replace(/\//g, '\\');
      }
      return p;
    }

    function extractFileTarget(target) {
      if (!target || typeof target.closest !== 'function') return null;

      const pill = target.closest('button.inline-pill[title], [data-path], [data-file]');
      if (pill) {
        const candidate =
          pill.getAttribute('title') ||
          pill.getAttribute('data-path') ||
          pill.getAttribute('data-file') ||
          '';
        if (LOCAL_PATH_RE.test(candidate.trim())) {
          return { el: pill, path: normalizeClientPath(candidate) };
        }
      }

      const anchor = target.closest('a[href]');
      if (anchor) {
        const href = anchor.getAttribute('href') || '';
        if (LOCAL_PATH_RE.test(href.trim())) {
          return { el: anchor, path: normalizeClientPath(href) };
        }
      }

      const code = target.closest('code');
      if (code) {
        const text = (code.textContent || '').trim();
        if (LOCAL_PATH_RE.test(text) && !/\r|\n/.test(text)) {
          return { el: code, path: normalizeClientPath(text) };
        }
      }

      return null;
    }

    function showToast(message) {
      if (!toastEl) {
        toastEl = document.createElement('div');
        toastEl.id = 'ag-file-ctx-toast';
        document.body.appendChild(toastEl);
      }
      toastEl.textContent = message;
      toastEl.classList.add('is-visible');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        if (toastEl) toastEl.classList.remove('is-visible');
      }, 1800);
    }

    async function copyPathText(text) {
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text);
          showToast(LABELS.copied(text));
          return;
        }
      } catch {
        // Fallback below
      }
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        showToast(LABELS.copied(text));
      } catch {
        showToast(LABELS.copyFailed);
      } finally {
        ta.remove();
      }
    }

    async function runHostAction(payload) {
      const res = await callHostFileAction(payload);
      if (!res || !res.ok) {
        showToast((res && res.error) || LABELS.actionFailed);
      }
    }

    function svgIcon(pathD) {
      return (
        '<svg class="ag-ctx-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" ' +
        'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">' +
        pathD +
        '</svg>'
      );
    }

    const ICONS = {
      open: svgIcon(
        '<path d="M9.5 2.5H13.5V6.5"/><path d="M13.5 2.5L7.5 8.5"/>' +
          '<path d="M12.5 9.5V12.5C12.5 13.05 12.05 13.5 11.5 13.5H3.5C2.95 13.5 2.5 13.05 2.5 12.5V4.5C2.5 3.95 2.95 3.5 3.5 3.5H6.5"/>'
      ),
      openWith: svgIcon(
        '<rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/>' +
          '<rect x="9" y="2.5" width="4.5" height="4.5" rx="1"/>' +
          '<rect x="2.5" y="9" width="4.5" height="4.5" rx="1"/>' +
          '<rect x="9" y="9" width="4.5" height="4.5" rx="1"/>'
      ),
      copy: svgIcon(
        '<rect x="5.5" y="5.5" width="8" height="8" rx="1.2"/>' +
          '<path d="M10.5 5.5V3.7C10.5 3.04 9.96 2.5 9.3 2.5H3.7C3.04 2.5 2.5 3.04 2.5 3.7V9.3C2.5 9.96 3.04 10.5 3.7 10.5H5.5"/>'
      ),
      explorer: svgIcon(
        '<path d="M2.5 4.2C2.5 3.54 3.04 3 3.7 3H6.4L7.7 4.5H12.3C12.96 4.5 13.5 5.04 13.5 5.7V11.8C13.5 12.46 12.96 13 12.3 13H3.7C3.04 13 2.5 12.46 2.5 11.8V4.2Z"/>'
      ),
      preview: svgIcon(
        '<path d="M1.8 8C3.2 5.2 5.4 3.8 8 3.8C10.6 3.8 12.8 5.2 14.2 8C12.8 10.8 10.6 12.2 8 12.2C5.4 12.2 3.2 10.8 1.8 8Z"/><circle cx="8" cy="8" r="1.8"/>'
      ),
      chevron:
        '<svg class="ag-ctx-arrow" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5L10.5 8L6 12.5"/></svg>'
    };

    function closeMenus() {
      clearTimeout(hoverCloseTimer);
      if (submenuEl) {
        submenuEl.remove();
        submenuEl = null;
      }
      if (menuEl) {
        menuEl.remove();
        menuEl = null;
      }
    }

    function createMenuItem({ label, icon, hasSubmenu, onClick, onHover }) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ag-ctx-item';
      const left = document.createElement('span');
      left.className = 'ag-ctx-item-left';
      if (icon) left.innerHTML = icon;
      const textSpan = document.createElement('span');
      textSpan.textContent = label;
      left.appendChild(textSpan);
      btn.appendChild(left);
      if (hasSubmenu) {
        btn.insertAdjacentHTML('beforeend', ICONS.chevron);
      }
      if (onClick) {
        btn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          onClick();
        });
      }
      if (onHover) {
        btn.addEventListener('mouseenter', () => onHover(btn));
      }
      return btn;
    }

    function createSeparator() {
      const sep = document.createElement('div');
      sep.className = 'ag-ctx-sep';
      return sep;
    }

    function clampPosition(el, x, y) {
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      el.style.left = `${Math.max(8, Math.min(x, vw - rect.width - 8))}px`;
      el.style.top = `${Math.max(8, Math.min(y, vh - rect.height - 8))}px`;
    }

    function openSubmenu(anchorBtn, fileInfo) {
      clearTimeout(hoverCloseTimer);
      if (submenuEl) submenuEl.remove();
      anchorBtn.classList.add('is-active');

      submenuEl = document.createElement('div');
      submenuEl.id = 'ag-file-ctx-submenu';

      submenuEl.addEventListener('mouseenter', () => clearTimeout(hoverCloseTimer));
      submenuEl.addEventListener('mouseleave', () => {
        hoverCloseTimer = setTimeout(() => {
          if (submenuEl) {
            submenuEl.remove();
            submenuEl = null;
          }
          anchorBtn.classList.remove('is-active');
        }, 150);
      });

      submenuEl.appendChild(
        createMenuItem({
          label: LABELS.previewInAg,
          icon: ICONS.preview,
          onClick: () => {
            closeMenus();
            if (typeof fileInfo.el.click === 'function') fileInfo.el.click();
          }
        })
      );

      submenuEl.appendChild(
        createMenuItem({
          label: LABELS.systemDefault,
          icon: ICONS.open,
          onClick: () => {
            closeMenus();
            runHostAction({ action: 'openWith', appId: 'default', path: fileInfo.path });
          }
        })
      );

      for (let i = 0; i < cachedApps.length; i++) {
        const app = cachedApps[i];
        submenuEl.appendChild(
          createMenuItem({
            label: app.label,
            onClick: () => {
              closeMenus();
              runHostAction({ action: 'openWith', appId: app.id, path: fileInfo.path });
            }
          })
        );
      }

      if (PLATFORM === 'win32' || !PLATFORM) {
        submenuEl.appendChild(createSeparator());
        submenuEl.appendChild(
          createMenuItem({
            label: LABELS.chooseApp,
            onClick: () => {
              closeMenus();
              runHostAction({ action: 'openWith', appId: 'system-dialog', path: fileInfo.path });
            }
          })
        );
      }

      document.body.appendChild(submenuEl);
      const anchorRect = anchorBtn.getBoundingClientRect();
      const subRect = submenuEl.getBoundingClientRect();
      let x = anchorRect.right + 4;
      if (x + subRect.width > window.innerWidth - 8) {
        x = anchorRect.left - subRect.width - 4;
      }
      const y = Math.min(anchorRect.top - 4, window.innerHeight - subRect.height - 8);
      submenuEl.style.left = `${Math.max(8, x)}px`;
      submenuEl.style.top = `${Math.max(8, y)}px`;
    }

    function openContextMenu(x, y, fileInfo) {
      closeMenus();

      menuEl = document.createElement('div');
      menuEl.id = 'ag-file-ctx-menu';

      const scheduleCloseSubmenu = (openWithBtn) => {
        clearTimeout(hoverCloseTimer);
        hoverCloseTimer = setTimeout(() => {
          if (submenuEl) {
            submenuEl.remove();
            submenuEl = null;
          }
          openWithBtn.classList.remove('is-active');
        }, 120);
      };

      const openWithBtn = createMenuItem({
        label: LABELS.openWith,
        icon: ICONS.openWith,
        hasSubmenu: true,
        onClick: () => openSubmenu(openWithBtn, fileInfo),
        onHover: (btn) => openSubmenu(btn, fileInfo)
      });
      openWithBtn.addEventListener('mouseleave', () => scheduleCloseSubmenu(openWithBtn));

      menuEl.appendChild(
        createMenuItem({
          label: LABELS.openFile,
          icon: ICONS.open,
          onHover: () => scheduleCloseSubmenu(openWithBtn),
          onClick: () => {
            closeMenus();
            runHostAction({ action: 'open', path: fileInfo.path });
          }
        })
      );

      menuEl.appendChild(openWithBtn);
      menuEl.appendChild(createSeparator());

      menuEl.appendChild(
        createMenuItem({
          label: LABELS.copyPath,
          icon: ICONS.copy,
          onHover: () => scheduleCloseSubmenu(openWithBtn),
          onClick: () => {
            closeMenus();
            copyPathText(fileInfo.path);
          }
        })
      );

      menuEl.appendChild(
        createMenuItem({
          label: LABELS.reveal,
          icon: ICONS.explorer,
          onHover: () => scheduleCloseSubmenu(openWithBtn),
          onClick: () => {
            closeMenus();
            runHostAction({ action: 'reveal', path: fileInfo.path });
          }
        })
      );

      document.body.appendChild(menuEl);
      clampPosition(menuEl, x, y);
    }

    const onContextMenu = (ev) => {
      const fileInfo = extractFileTarget(ev.target);
      if (!fileInfo) {
        closeMenus();
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      openContextMenu(ev.clientX, ev.clientY, fileInfo);
    };

    const onMouseDown = (ev) => {
      if (!menuEl) return;
      if (menuEl.contains(ev.target) || (submenuEl && submenuEl.contains(ev.target))) return;
      closeMenus();
    };

    const onKeyDown = (ev) => {
      if (ev.key === 'Escape' && menuEl) {
        closeMenus();
      }
    };

    const onBlur = () => closeMenus();

    document.addEventListener('contextmenu', onContextMenu, true);
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
    window.addEventListener('resize', onBlur);

    if (Array.isArray(window.__ag_cleanup_fns)) {
      window.__ag_cleanup_fns.push(() => {
        closeMenus();
        for (const [, entry] of pendingReqs) {
          clearTimeout(entry.timer);
        }
        pendingReqs.clear();
        if (toastEl) {
          toastEl.remove();
          toastEl = null;
        }
        document.removeEventListener('contextmenu', onContextMenu, true);
        document.removeEventListener('mousedown', onMouseDown, true);
        document.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('blur', onBlur);
        window.removeEventListener('resize', onBlur);
      });
    }
  }
