/* Small, screen-only conveniences. No patient data is stored; the only preference is the clarity toggle. */
(function () {
  'use strict';
  function init() {
    if (!document.body.classList.contains('ris-workspace')) return;
    const main = document.getElementById('workspaceMain');
    const skip = document.querySelector('.workspace-skip-link');
    if (skip && main) skip.addEventListener('click', () => main.focus({ preventScroll: false }));

    const page = location.pathname.split('/').pop() || 'index.html';
    document.querySelectorAll('.workspace-nav a').forEach(link => {
      if (link.getAttribute('href') === page) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });

    // Store only an explicit accessibility preference; never patient/session data.
    const clarityControls = [...document.querySelectorAll('[data-clarity-toggle]')];
    function setClarity(enabled) {
      document.body.classList.toggle('workspace-clarity', enabled);
      clarityControls.forEach(control => control.setAttribute('aria-pressed', String(enabled)));
    }
    try { setClarity(localStorage.getItem('ris_ui_clarity') === '1'); } catch (_) { setClarity(false); }
    clarityControls.forEach(control => control.addEventListener('click', () => {
      const enabled = !document.body.classList.contains('workspace-clarity');
      setClarity(enabled);
      try { localStorage.setItem('ris_ui_clarity', enabled ? '1' : '0'); } catch (_) { /* Private browsing may disallow storage. */ }
    }));
    document.querySelectorAll('[data-workspace-focus]').forEach(link => link.addEventListener('click', event => {
      const input = document.getElementById(link.dataset.workspaceFocus);
      if (!input || input.disabled) return;
      event.preventDefault();
      input.scrollIntoView?.({ block: 'center', behavior: 'auto' });
      input.focus({ preventScroll: true });
    }));

    // Fit the workstation below the actual (possibly wrapped) header, including
    // account controls inserted asynchronously after session resolution.
    const header = document.querySelector('.workspace-topbar');
    function measureHeader() {
      if (header) {
        const notice = document.getElementById('workspaceNetworkNotice');
        const height = header.getBoundingClientRect().height + (notice && !notice.hidden ? notice.getBoundingClientRect().height : 0);
        document.body.style.setProperty('--workspace-header-height', `${Math.ceil(height)}px`);
      }
    }
    if (header && typeof ResizeObserver !== 'undefined') new ResizeObserver(measureHeader).observe(header);
    window.addEventListener('resize', measureHeader);
    measureHeader();

    if (!document.body.classList.contains('ris-login')) {
      const banner = document.createElement('div');
      banner.id = 'workspaceNetworkNotice';
      banner.className = 'workspace-network-notice';
      banner.setAttribute('role', 'status');
      banner.textContent = 'الجهاز غير متصل بالشبكة. قد لا تُحفظ التعديلات؛ تأكد من الاتصال قبل المتابعة.';
      header?.after(banner);
      function updateConnection() { banner.hidden = navigator.onLine !== false; measureHeader(); }
      window.addEventListener('online', updateConnection);
      window.addEventListener('offline', updateConnection);
      updateConnection();
    }

    // Respect text entry (especially clinical content), IME composition,
    // browser shortcuts and open dialogs. Never hijack Ctrl+F or editor keys.
    document.addEventListener('keydown', event => {
      const editing = event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]');
      if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing && !editing && !Array.from(document.querySelectorAll('[role="dialog"], dialog[open]')).some(dialog => !dialog.closest('[hidden], .hidden, [aria-hidden="true"]') && getComputedStyle(dialog).display !== 'none')) {
        const search = document.getElementById('caseIdLookupInput') || document.getElementById('docCaseLookupInput');
        if (search && !search.disabled) { event.preventDefault(); search.focus(); }
      }
      if (event.key === 'Escape') {
        document.querySelectorAll('.workspace-account[open]').forEach(menu => {
          if (menu.contains(document.activeElement)) menu.querySelector('summary')?.focus();
          menu.open = false;
        });
      }
    });
    document.addEventListener('click', event => {
      document.querySelectorAll('.workspace-account[open]').forEach(menu => {
        if (!menu.contains(event.target)) menu.open = false;
      });
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
