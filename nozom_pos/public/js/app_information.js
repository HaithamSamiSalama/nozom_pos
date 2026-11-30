/* NOZOM POS Stage87 — About Application, mounted in the NOZOM Style Desk sidebar. */
(() => {
    'use strict';
    if (window.__nzPosAppInfoStage87) return;
    window.__nzPosAppInfoStage87 = true;

    const BTN_ID = 'nozom-pos-about-btn';
    const STYLE_ID = 'nozom-pos-about-styles';
    const MODULE_HINTS = new Set(['nozom pos', 'nozom-pos', 'nozom_pos']);
    let scheduled = false;
    let dialogActive = false;

    function ar() {
        return String(frappe.boot?.lang || frappe.boot?.user?.language || 'ar').toLowerCase().startsWith('ar');
    }
    function t(en, arabic) { return ar() ? arabic : en; }
    function escape(value) {
        return frappe.utils?.escape_html?.(String(value ?? '')) ||
            String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    function isPosWorkspace() {
        const current = String(frappe.app?.sidebar?.current_module || '').trim().toLowerCase();
        if (MODULE_HINTS.has(current)) return true;
        const route = frappe.get_route?.() || [];
        if (route[0] === 'Workspaces' || route[0] === 'Workspace') {
            const slug = String(route[route.length - 1] || '').toLowerCase().replace(/\s+/g, '-');
            if (MODULE_HINTS.has(slug)) return true;
        }
        const header = document.querySelector(
            '.body-sidebar .sidebar-header .sidebar-item-label, .body-sidebar .sidebar-header'
        );
        const text = String(header?.textContent || '').trim().toLowerCase();
        return MODULE_HINTS.has(text);
    }

    function mountElement() {
        return document.querySelector('.body-sidebar-container .body-sidebar > .body-sidebar-bottom') ||
            document.querySelector('.body-sidebar-container .body-sidebar');
    }

    function ensureStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const node = document.createElement('style');
        node.id = STYLE_ID;
        node.textContent = `
          #${BTN_ID}{display:flex;align-items:center;gap:10px;width:100%;box-sizing:border-box;
            padding:10px 13px;cursor:pointer;font:inherit;text-align:start;
            color:var(--text-color,#334155);background:transparent;border:0;border-radius:8px}
          #${BTN_ID}:hover{background:var(--control-bg,#eef4f8)}
          #${BTN_ID}:focus-visible{outline:2px solid var(--primary,#0b7184);outline-offset:-2px}
          /* NOZOM STAGE88 — POS sidebar hover contrast */
          body.nozom-pos-about-active #${BTN_ID},
          body.nozom-pos-about-active #${BTN_ID} .sidebar-item-label,
          body.nozom-pos-about-active #${BTN_ID} .sidebar-item-icon{
            color:#e9f3ff!important;
          }
          body.nozom-pos-about-active #${BTN_ID}:hover,
          body.nozom-pos-about-active #${BTN_ID}:focus-visible,
          body.nozom-pos-about-active #${BTN_ID}.active{
            background:rgba(255,255,255,.105)!important;
            color:#fff!important;
            border-color:transparent!important;
          }
          body.nozom-pos-about-active .body-sidebar .sidebar-header:hover,
          body.nozom-pos-about-active .body-sidebar .sidebar-header:focus-within,
          body.nozom-pos-about-active .body-sidebar .sidebar-header .standard-sidebar-item:hover,
          body.nozom-pos-about-active .body-sidebar .sidebar-header .sidebar-item:hover{
            background:rgba(255,255,255,.105)!important;
            color:#fff!important;
          }
          body.nozom-pos-about-active .body-sidebar .sidebar-header:hover *,
          body.nozom-pos-about-active .body-sidebar .sidebar-header:focus-within *{
            color:#fff!important;
          }
          /* END NOZOM STAGE88 */

          #${BTN_ID} .sidebar-item-icon{display:inline-flex;align-items:center;justify-content:center;flex:none}
          #${BTN_ID} .sidebar-item-label{font-size:13px;font-weight:550;white-space:nowrap}
          .nozom-pos-about-dialog .modal-dialog{max-width:490px}
          .nozom-pos-about-dialog .modal-content{border-radius:13px;overflow:hidden}
          .nozom-pos-about{font-family:inherit;color:var(--text-color,#344054);font-size:13px}
          .nozom-pos-about__brand{display:flex;align-items:center;gap:12px;margin-bottom:16px}
          .nozom-pos-about__logo{width:46px;height:46px;object-fit:contain}
          .nozom-pos-about__title{font-size:19px;font-weight:750}
          .nozom-pos-about__desc{line-height:1.75;margin:0 0 17px}
          .nozom-pos-about__meta{display:grid;gap:11px}
          .nozom-pos-about__meta>div{display:grid;grid-template-columns:1fr 1.5fr;align-items:start;gap:12px}
          .nozom-pos-about__meta span{color:var(--text-muted,#667085)}
          .nozom-pos-about__meta strong{font-weight:650;overflow-wrap:anywhere;text-align:start}
          .nozom-pos-about__meta a{color:var(--primary,#08718a)}
        `;
        document.head.appendChild(node);
    }

    function removeButton() { document.getElementById(BTN_ID)?.remove(); document.body.classList.remove('nozom-pos-about-active'); }

    function ensureButton() {
        if (!isPosWorkspace()) { removeButton(); return; }
        document.body.classList.add('nozom-pos-about-active');
        const mount = mountElement();
        if (!mount) return;
        ensureStyles();
        let btn = document.getElementById(BTN_ID);
        if (!btn) {
            btn = document.createElement('button');
            btn.id = BTN_ID;
            btn.type = 'button';
            btn.className = 'nozom-pos-about-btn standard-sidebar-item';
            btn.setAttribute('data-nozom-pos-about', '1');
            const icon = document.createElement('span');
            icon.className = 'sidebar-item-icon';
            icon.setAttribute('aria-hidden', 'true');
            icon.innerHTML = typeof frappe.utils?.icon === 'function'
                ? frappe.utils.icon('info', 'sm', '', '', 'current-color', true)
                : '<svg class="icon icon-sm" aria-hidden="true"><use href="#icon-info"></use></svg>';
            const label = document.createElement('span');
            label.className = 'sidebar-item-label';
            btn.append(icon, label);
            btn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); openDialog(); });
        }
        btn.setAttribute('aria-label', t('About Application', 'معلومات التطبيق'));
        btn.querySelector('.sidebar-item-label').textContent = t('About Application', 'معلومات التطبيق');
        const collapse = document.getElementById('nozom-style-collapse-btn');
        if (collapse && collapse.parentElement === mount) {
            if (btn.parentElement !== mount || btn.nextElementSibling !== collapse) {
                mount.insertBefore(btn, collapse);
            }
        } else if (btn.parentElement !== mount || mount.firstElementChild !== btn) {
            mount.prepend(btn);
        }
        mount.querySelectorAll(':scope > [data-nozom-pos-about="1"]').forEach(el => {
            if (el !== btn) el.remove();
        });
        // Remove the obsolete Stage85/86 launcher if it exists in the Desk.
        document.getElementById('nz-pos-app-info-launcher')?.remove();
    }

    async function openDialog() {
        if (dialogActive) return;
        dialogActive = true;
        try {
            const response = await frappe.call({method: 'nozom_pos.api.app_information.get_pos_app_information'});
            const info = response.message || {};
            const body = `
              <section class="nozom-pos-about">
                <div class="nozom-pos-about__brand">
                  <img class="nozom-pos-about__logo" src="/assets/nozom_pos/images/nozom-pos.svg" alt="" />
                  <strong class="nozom-pos-about__title">NOZOM POS</strong>
                </div>
                <p class="nozom-pos-about__desc">${escape(t(
                    'Manage point-of-sale invoices, customer collections, and cashier opening and closing periods.',
                    'إدارة فواتير نقاط البيع وتحصيلات العملاء وفتح وإقفال ورديات الكاشير.'
                ))}</p>
                <div class="nozom-pos-about__meta">
                  <div><span>${escape(t('Version', 'الإصدار'))}</span><strong>${escape(info.version || '—')}</strong></div>
                  <div><span>${escape(t('Developer', 'المطوّر'))}</span><strong>${escape(info.developer || 'NOZOM Cloud Solutions')}</strong></div>
                  <div><span>${escape(t('Compatible with', 'متوافق مع'))}</span><strong>${escape(info.compatible || 'Frappe v16 / ERPNext v16')}</strong></div>
                  <div><span>${escape(t('Official Website', 'الموقع الرسمي'))}</span><strong><a href="https://www.nozom.cloud" target="_blank" rel="noopener noreferrer">https://www.nozom.cloud</a></strong></div>
                </div>
              </section>`;
            const dialog = new frappe.ui.Dialog({
                title: t('About Application', 'معلومات التطبيق'),
                size: 'small',
                fields: [{fieldtype: 'HTML', fieldname: 'about_body', options: body}],
                primary_action_label: t('Close', 'إغلاق'),
                primary_action() { dialog.hide(); },
            });
            dialog.$wrapper.addClass('nozom-pos-about-dialog');
            dialog.onhide = () => { dialogActive = false; };
            dialog.show();
        } catch (error) {
            dialogActive = false;
            console.warn('[nozom_pos] Failed to load app information', error);
            frappe.show_alert({message: t('Could not load application information.', 'تعذر تحميل معلومات التطبيق.'), indicator: 'red'});
        }
    }

    function schedule() {
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(() => {
            scheduled = false;
            ensureButton();
        });
    }

    function bind() {
        frappe.router?.on?.('change', schedule);
        $(document).on('page-change.nozom_pos_about sidebar-expand.nozom_pos_about', schedule);
        const observer = new MutationObserver(mutations => {
            if (mutations.some(m => m.target.closest?.('.body-sidebar-container') ||
                [...m.addedNodes].some(n => n.nodeType === 1 &&
                    (n.matches?.('.body-sidebar-container') || n.querySelector?.('.body-sidebar-container'))))) {
                schedule();
            }
        });
        observer.observe(document.body, {childList: true, subtree: true});
        schedule();
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind, {once: true});
    else bind();
})();
