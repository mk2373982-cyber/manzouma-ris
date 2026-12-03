/* Small, screen-only conveniences. No patient data or preferences are stored. */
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
