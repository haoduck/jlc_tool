// ==UserScript==
// @name         立创分类页品牌券助手
// @namespace    https://github.com/haoduck/jlc_tool
// @version      1.0.0
// @description  立创商城分类页品牌筛选：一键勾选有「非新人券 / 品牌新人券 / 商城新人券」的品牌，并按券类型给品牌上色
// @author       haoduck
// @match        https://list.szlcsc.com/catalog**
// @icon         https://www.google.com/s2/favicons?sz=64&domain=szlcsc.com
// @grant        GM_xmlhttpRequest
// @connect      szlcsc.com
// @run-at       document-idle
// @license      MIT
// @homepageURL  https://github.com/haoduck/jlc_tool
// @supportURL   https://github.com/haoduck/jlc_tool/issues
// @updateURL    https://fastly.jsdelivr.net/gh/haoduck/jlc_tool@main/js/%E7%AB%8B%E5%88%9B%E5%88%86%E7%B1%BB%E9%A1%B5%E5%93%81%E7%89%8C%E5%88%B8%E5%8A%A9%E6%89%8B.js
// @downloadURL  https://fastly.jsdelivr.net/gh/haoduck/jlc_tool@main/js/%E7%AB%8B%E5%88%9B%E5%88%86%E7%B1%BB%E9%A1%B5%E5%93%81%E7%89%8C%E5%88%B8%E5%8A%A9%E6%89%8B.js
// ==/UserScript==

/**
 * 立创商城分类页（list.szlcsc.com/catalog/xxx.html）品牌券助手
 *
 * 为什么单独一个脚本：
 *   分类页的筛选区结构和搜索页完全不同，原脚本（JLC_SHOP_SEARCH_TOOL_2.0）的三色按钮
 *   只注入到搜索页，分类页一直没有该功能。本脚本只做分类页这一件事，不依赖原脚本，
 *   也可以和原脚本共存（上色时会让位给原脚本已处理过的元素）。
 *
 * 分类页结构（2026-12 实测）：
 *   品牌卡片：<div class="relative h-[290px] ...">
 *               <div><h2 title="品牌">品牌</h2><button>更多</button></div>
 *               <ul class="rc-virtual-list">...</ul>   <- 虚拟滚动，只渲染约 10 项
 *             </div>
 *   筛选弹窗：点「更多」后出现 position:fixed 的大弹窗「快速筛选」
 *             品牌项：<div data-id="品牌ID" data-status="true" title="品牌名">
 *                       <label><button role="checkbox" aria-checked="false">...
 *             提交按钮：<button>应用筛选</button>
 *   筛选请求：POST /category/product，参数 brandIdFilter="1$2$3"（美元符分隔）
 *
 * 关键注意点：
 *   1. 弹窗里品牌 ID 在卡片自身的 data-id 上，button.value 恒为 "on"。
 *   2. 原脚本会给已上色的元素追加「（非新人券）」等后缀到 title，读名字前必须剥掉。
 *   3. 弹窗左侧有多个筛选维度 tab，必须确保停在「品牌」tab 再读卡片，
 *      否则会把「封装/规格」等维度的卡片当成品牌。
 *   4. React 重渲染会让同步连点大面积失效，必须逐个点并回查 aria-checked。
 */
(function () {
    'use strict';

    // ========================================================
    // 券类型定义（配色与标签对齐原脚本，便于两个脚本共存时观感一致）
    // ========================================================
    const CATEGORY = {
        notNew: 'not_new',
        brandNew: 'brand_new',
        mallNew: 'mall_new',
    };

    const CATEGORY_META = {
        [CATEGORY.notNew]: { label: '非新人', fullLabel: '非新人券', color: '#7fffd4b8', className: 'jlc-isNotNew' },
        [CATEGORY.brandNew]: { label: '品牌新人', fullLabel: '品牌新人券', color: '#ffd166cc', className: 'jlc-isBrandNew' },
        [CATEGORY.mallNew]: { label: '商城新人', fullLabel: '商城新人券', color: '#00bfffb8', className: 'jlc-isMallNew' },
    };

    // 同一品牌有多种券时取"门槛最高"的那个：品牌新人 > 商城新人 > 非新人
    const CATEGORY_PRIORITY = {
        [CATEGORY.brandNew]: 3,
        [CATEGORY.mallNew]: 2,
        [CATEGORY.notNew]: 1,
    };

    const ORDER = [CATEGORY.notNew, CATEGORY.brandNew, CATEGORY.mallNew];

    // 原脚本上色时追加到 title 的后缀，例如「ABC(千如)（非新人券）」
    const LABEL_SUFFIX_RE = /（(?:非新人券|品牌新人券|商城新人券)）\s*$/;

    // 优惠券缓存键（与原脚本一致，可直接复用其已拉取的数据，避免重复请求）
    const COUPON_CACHE_KEY = 'COUPON_DATA';

    const BTN_ID = '_jlc_catalog_coupon_remind';
    const STYLE_ID = '_jlc_catalog_coupon_style';
    const COLORED_ATTR = 'data-jlc-coupon-colored';

    // ========================================================
    // 运行时状态
    // ========================================================
    const state = {
        brandIdCategory: new Map(),   // 品牌ID -> 券类型
        brandNameCategory: new Map(), // 规范化品牌名 -> 券类型
        couponLoaded: false,
        couponLoading: null,
        busy: false,
    };

    // ========================================================
    // 工具
    // ========================================================
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    /** 剥离原脚本追加的券类型后缀，并规范化出中文品牌名 */
    function normalizeBrandName(rawTitle) {
        let text = String(rawTitle == null ? '' : rawTitle).trim().replace(LABEL_SUFFIX_RE, '').trim();
        if (!text) return '';
        if (text.includes('(')) {
            const parts = text.split(/\(|\)/g).filter(Boolean);
            if (parts.length === 1) return parts[0].trim();
            if (parts.length > 1) return parts[parts.length - 1].trim();
        }
        if (text.includes('（')) {
            const parts = text.split(/（|）/g).filter(Boolean);
            if (parts.length === 1) return parts[0].trim();
            if (parts.length > 1) return parts[parts.length - 1].trim();
        }
        return text;
    }

    function classifyCoupon(couponName) {
        const name = String(couponName || '');
        if (name.includes('品牌新人')) return CATEGORY.brandNew;
        if (name.includes('商城新人') || name.includes('新人专享')) return CATEGORY.mallNew;
        return CATEGORY.notNew;
    }

    /** 轻量提示，不依赖任何外部组件 */
    let toastTimer = null;
    function toast(message, type) {
        let $box = document.getElementById('_jlc_coupon_toast');
        if (!$box) {
            $box = document.createElement('div');
            $box.id = '_jlc_coupon_toast';
            document.body.appendChild($box);
        }
        const colors = {
            info: '#0093E6',
            success: '#00A870',
            warning: '#E37318',
            error: '#D54941',
        };
        $box.textContent = message;
        $box.style.cssText = [
            'position:fixed', 'top:18px', 'left:50%', 'transform:translateX(-50%)',
            'z-index:2147483647', 'padding:9px 18px', 'border-radius:6px',
            'font-size:13px', 'line-height:1.5', 'color:#fff', 'pointer-events:none',
            'box-shadow:0 4px 14px rgba(0,0,0,.18)', 'transition:opacity .2s',
            'max-width:80vw', 'word-break:break-all',
            `background:${colors[type] || colors.info}`,
        ].join(';');
        $box.style.opacity = '1';
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
            $box.style.opacity = '0';
        }, 2600);
    }

    // ========================================================
    // 券数据
    // ========================================================
    function buildIndexFromJson(jsonText) {
        let json;
        try {
            json = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
        } catch (e) {
            return false;
        }
        if (!json || json.code !== 200) return false;
        const listMap = json.result && json.result.couponModelVOListMap;
        if (!listMap) return false;

        const all = Object.values(listMap).flat();
        const idMap = new Map();
        const nameMap = new Map();

        const setWithPriority = (map, key, category) => {
            if (!key) return;
            const prev = map.get(key);
            if (!prev || CATEGORY_PRIORITY[category] > CATEGORY_PRIORITY[prev]) {
                map.set(key, category);
            }
        };

        for (const item of all) {
            // 只统计 1 元购（实付 1 元）
            if ((item.minOrderMoney - item.couponAmount) !== 1) continue;
            const category = classifyCoupon(item.couponName);

            String(item.brandIds || '')
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
                .forEach((id) => setWithPriority(idMap, id, category));

            // 名称索引：couponTypeName（纯中文）+ brandNames（英文(中文)）都登记
            setWithPriority(nameMap, normalizeBrandName(item.couponTypeName), category);
            String(item.brandNames || '')
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
                .forEach((n) => setWithPriority(nameMap, normalizeBrandName(n), category));
        }

        state.brandIdCategory = idMap;
        state.brandNameCategory = nameMap;
        state.couponLoaded = idMap.size > 0;
        return state.couponLoaded;
    }

    function fetchCouponText() {
        return new Promise((resolve, reject) => {
            const url = 'https://activity.szlcsc.com/activity/coupon';
            if (typeof GM_xmlhttpRequest === 'function') {
                GM_xmlhttpRequest({
                    url,
                    method: 'GET',
                    onload: (res) => (res && res.responseText ? resolve(res.responseText) : reject(new Error('空响应'))),
                    onerror: () => reject(new Error('请求失败')),
                    ontimeout: () => reject(new Error('请求超时')),
                    timeout: 20000,
                });
                return;
            }
            fetch(url, { credentials: 'include' })
                .then((r) => r.text())
                .then(resolve)
                .catch(reject);
        });
    }

    /** 加载券数据：优先用 sessionStorage 缓存（原脚本也写这个键），没有再自己拉 */
    async function ensureCouponLoaded() {
        if (state.couponLoaded) return true;
        if (state.couponLoading) return state.couponLoading;

        state.couponLoading = (async () => {
            // 1. 先试缓存
            try {
                const cached = sessionStorage.getItem(COUPON_CACHE_KEY);
                if (cached && buildIndexFromJson(cached)) return true;
            } catch (e) {
                /* 忽略缓存异常 */
            }

            // 2. 自己拉
            try {
                const text = await fetchCouponText();
                try {
                    sessionStorage.setItem(COUPON_CACHE_KEY, text);
                } catch (e) {
                    /* 配额或隐私模式，忽略 */
                }
                if (buildIndexFromJson(text)) return true;
                console.warn('[品牌券助手] 券数据解析失败');
                return false;
            } catch (e) {
                console.warn('[品牌券助手] 券数据请求失败', e);
                return false;
            }
        })();

        const ok = await state.couponLoading;
        state.couponLoading = null;
        return ok;
    }

    // ========================================================
    // 页面元素定位
    // ========================================================

    /** 品牌筛选卡片容器 */
    function getBrandCard() {
        const h2 = document.querySelector('h2[title="品牌"]');
        if (!h2) return null;
        const header = h2.parentElement;
        if (!header) return null;

        let el = header.parentElement;
        for (let i = 0; i < 4 && el; i++) {
            const cls = String(el.className || '');
            if (cls.includes('h-[290px]')) return el;
            if (el.querySelector && el.querySelector('ul.rc-virtual-list, ul[class*="StyleScrollbarUl"]')) return el;
            el = el.parentElement;
        }
        return header.parentElement;
    }

    function findButtonByText(root, text) {
        if (!root) return null;
        const nodes = root.querySelectorAll('button');
        for (const b of nodes) {
            if (b.textContent.trim() === text) return b;
        }
        return null;
    }

    /** 品牌筛选弹窗（position:fixed 且含「应用筛选」按钮） */
    let dialogCache = null;
    function getDialog() {
        // 弹窗节点会被 React 复用/移除，先校验缓存，避免每次都全页扫描
        if (dialogCache && document.body.contains(dialogCache) && dialogCache.offsetWidth >= 800) {
            return dialogCache;
        }
        dialogCache = null;

        let found = null;
        for (const d of document.querySelectorAll('div')) {
            // 按「代价从低到高」过滤，避免对每个 div 都算 getComputedStyle
            if (d.offsetWidth < 800) continue;
            if (!d.textContent || !d.textContent.includes('应用筛选')) continue;
            if (getComputedStyle(d).position !== 'fixed') continue;
            if (!findButtonByText(d, '应用筛选')) continue;
            found = d;
        }
        dialogCache = found;
        return found;
    }

    /** 弹窗里左侧的维度 tab（品牌 / 封装/规格 / 品牌归属地 ...） */
    function getDialogTab(name) {
        const dlg = getDialog();
        if (!dlg) return null;
        const candidates = dlg.querySelectorAll('div,li,span');
        for (const el of candidates) {
            if (el.children.length > 0) continue;
            if (el.textContent.trim() !== name) continue;
            const cls = String(el.className || '');
            const parentCls = String((el.parentElement && el.parentElement.className) || '');
            // tab 的特征类名（站点用 hover:text-[#0096EE] 标记可点击项）
            if (cls.includes('hover:text-[#0096EE]') || parentCls.includes('hover:text-[#0096EE]')) {
                return cls.includes('hover:text-[#0096EE]') ? el : el.parentElement;
            }
        }
        return null;
    }

    /** 收集弹窗内的品牌卡片 [{ id, title, checkbox }] */
    function collectDialogCards(dlg) {
        if (!dlg) return [];
        const result = [];
        const seen = new Set();
        dlg.querySelectorAll('[data-id][title]').forEach((card) => {
            const checkbox = card.querySelector('button[role="checkbox"]');
            if (!checkbox) return;
            const id = String(card.getAttribute('data-id') || '').trim();
            if (!id || seen.has(id)) return;
            seen.add(id);
            result.push({
                id,
                title: card.getAttribute('title') || '',
                checkbox,
            });
        });
        return result;
    }

    function isChecked(checkbox) {
        if (!checkbox) return false;
        return checkbox.getAttribute('aria-checked') === 'true' || checkbox.getAttribute('data-state') === 'checked';
    }

    async function waitFor(fn, timeout = 8000, step = 250) {
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            const v = fn();
            if (v) return v;
            await sleep(step);
        }
        return null;
    }

    // ========================================================
    // 上色
    // ========================================================
    function paint(el, category) {
        if (!el || !category) return;
        if (el.getAttribute(COLORED_ATTR) === '1') return;
        // 让位给原脚本：它已处理的元素带 data-brand-colored，且已有背景色
        if (el.getAttribute('data-brand-colored')) return;
        if (el.style && el.style.backgroundColor) return;
        el.setAttribute(COLORED_ATTR, '1');
        el.style.backgroundColor = CATEGORY_META[category].color;
        el.classList.add(CATEGORY_META[category].className);
    }

    function colorize() {
        if (!state.couponLoaded) return;

        // 1. 筛选弹窗：按 data-id 精确匹配
        document.querySelectorAll('div[data-id][title]').forEach((card) => {
            if (!card.querySelector('button[role="checkbox"]')) return;
            const id = String(card.getAttribute('data-id') || '').trim();
            const category = state.brandIdCategory.get(id);
            if (!category) return;
            const textEl = card.querySelector('div.truncate') || card;
            paint(textEl, category);
        });

        // 2. 品牌卡片：虚拟列表里的 li 没有 ID，按品牌名匹配
        const card = getBrandCard();
        if (!card) return;
        card.querySelectorAll('li[title]').forEach((li) => {
            const name = normalizeBrandName(li.getAttribute('title'));
            if (!name) return;
            const category = state.brandNameCategory.get(name);
            if (!category) return;
            paint(li, category);
        });
    }

    // ========================================================
    // 按钮
    // ========================================================
    function injectStyle() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            #${BTN_ID} {
                display: inline-flex;
                align-items: center;
                flex-wrap: wrap;
                gap: 4px;
                margin-left: auto;
                padding-left: 4px;
                box-sizing: border-box;
                max-width: 100%;
                font-size: 12px;
                line-height: 1;
                color: #0093E6;
                white-space: nowrap;
                flex-shrink: 0;
            }
            #${BTN_ID} .jlc-coupon-btn {
                display: inline-flex;
                align-items: center;
                padding: 1px 2px;
                border-radius: 3px;
                cursor: pointer;
                user-select: none;
            }
            #${BTN_ID} .jlc-coupon-btn:hover {
                background: #E5F5FF;
            }
            #${BTN_ID} .jlc-coupon-btn[data-busy="1"] {
                opacity: .45;
                pointer-events: none;
            }
            #${BTN_ID} .jlc-coupon-swatch {
                width: 8px;
                height: 7px;
                border-radius: 2px;
                flex-shrink: 0;
            }
        `;
        document.head.appendChild(style);
    }

    function buildButtons() {
        const wrap = document.createElement('div');
        wrap.id = BTN_ID;
        ORDER.forEach((category) => {
            const meta = CATEGORY_META[category];
            const btn = document.createElement('span');
            btn.className = 'jlc-coupon-btn';
            btn.dataset.category = category;
            btn.title = `勾选所有「${meta.fullLabel}」品牌`;
            const swatch = document.createElement('p');
            swatch.className = 'jlc-coupon-swatch';
            swatch.style.backgroundColor = meta.color;
            swatch.style.margin = '0 3px 0 0';
            btn.appendChild(swatch);
            btn.appendChild(document.createTextNode(meta.label));            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                handleButtonClick(category, btn);
            });
            wrap.appendChild(btn);
        });
        return wrap;
    }

    function renderButtons() {
        const card = getBrandCard();
        if (!card) return;
        if (document.getElementById(BTN_ID)) return;

        const h2 = card.querySelector('h2[title="品牌"]');
        const header = h2 && h2.parentElement;
        if (!header) return;

        // 卡片头部被 h2 的固定宽度占满，塞按钮会把标题挤成 0 宽。
        // 这里让 h2 自适应并允许换行，按钮排到第二行。
        header.style.flexWrap = 'wrap';
        h2.style.width = 'auto';
        h2.style.flex = '1 1 auto';
        h2.style.minWidth = '0';

        // 卡片是固定 290px 高，多出的一行按钮（约 16px）会把品牌列表挤到卡片外，
        // 这里把列表的上边距收掉一部分，保证内容仍在卡片内。
        const list = card.querySelector('ul[class*="StyleScrollbarUl"], ul.rc-virtual-list');
        if (list && list.style.marginTop !== '0px') {
            list.style.marginTop = '0px';
        }

        header.appendChild(buildButtons());
        injectStyle();
    }

    // ========================================================
    // 主流程：一键勾选
    // ========================================================
    function setButtonsBusy(busy) {
        document.querySelectorAll(`#${BTN_ID} .jlc-coupon-btn`).forEach((b) => {
            if (busy) b.setAttribute('data-busy', '1');
            else b.removeAttribute('data-busy');
        });
    }

    async function handleButtonClick(category, btn) {
        if (state.busy) return;
        state.busy = true;
        setButtonsBusy(true);
        const meta = CATEGORY_META[category];
        try {
            const ok = await ensureCouponLoaded();
            if (!ok) {
                toast('券数据加载失败，请刷新页面重试', 'error');
                return;
            }

            // 有些分类页本身没有品牌数据（卡片直接显示「没有找到相关的选项」），提前退出
            const cardNow = getBrandCard();
            if (cardNow && cardNow.textContent.includes('没有找到相关的选项')) {
                toast('当前分类下没有品牌数据', 'info');
                return;
            }

            // 若弹窗已开着，先判断是不是从别的入口开的，直接复用
            let dlg = getDialog();
            if (!dlg) {
                // 筛选应用后页面会重渲染，此刻点「更多」偶尔会点在已脱离文档的节点上，
                // 所以这里重试几次，每次都重新定位按钮。
                for (let attempt = 0; attempt < 3 && !dlg; attempt++) {
                    const card = getBrandCard();
                    const moreBtn = findButtonByText(card, '更多');
                    if (!moreBtn) {
                        await sleep(500);
                        continue;
                    }
                    moreBtn.click();
                    dlg = await waitFor(getDialog, 3000);
                }
                if (!dlg) {
                    toast('品牌筛选弹窗未出现，请重试', 'error');
                    return;
                }
            }

            // 确保停在「品牌」维度，避免读到封装/规格等其它维度的卡片
            const brandTab = getDialogTab('品牌');
            if (brandTab) {
                brandTab.click();
                await sleep(600);
            }

            let cards = await waitFor(() => {
                const d = getDialog();
                if (!d) return null;
                const list = collectDialogCards(d);
                if (list.length > 0) return list;
                // 弹窗里也没有品牌项时，别死等，尽快收尾
                if (d.textContent.includes('没有找到相关的选项')) return [];
                return null;
            }, 6000);
            if (!cards || cards.length === 0) {
                toast('品牌列表为空，当前分类可能没有品牌数据', 'warning');
                closeDialog();
                return;
            }

            // 计算目标品牌
            const targets = cards.filter((c) => state.brandIdCategory.get(c.id) === category);
            if (targets.length === 0) {
                toast(`当前分类下没有「${meta.fullLabel}」品牌`, 'info');
                closeDialog();
                return;
            }

            // 逐个勾选（React 重渲染会让同步连点失效，必须每步回查）
            let success = 0;
            for (const target of targets) {
                let done = false;
                for (let attempt = 0; attempt < 3 && !done; attempt++) {
                    const cur = collectDialogCards(getDialog()).find((c) => c.id === target.id);
                    if (!cur) break;
                    if (isChecked(cur.checkbox)) {
                        done = true;
                        break;
                    }
                    cur.checkbox.click();
                    await sleep(80);
                    const after = collectDialogCards(getDialog()).find((c) => c.id === target.id);
                    if (after && isChecked(after.checkbox)) done = true;
                }
                if (done) success++;
            }

            // 点「应用筛选」
            await sleep(200);
            const applyBtn = findButtonByText(getDialog(), '应用筛选');
            if (!applyBtn || applyBtn.disabled) {
                toast(`勾选失败，「应用筛选」不可用（已选 ${success}/${targets.length}）`, 'warning');
                closeDialog();
                return;
            }
            applyBtn.click();

            if (success < targets.length) {
                toast(`${meta.fullLabel}：应选 ${targets.length} 个，实际选中 ${success} 个`, 'warning');
            } else {
                toast(`${meta.fullLabel}：已选中 ${success} 个品牌`, 'success');
            }
        } catch (e) {
            console.error('[品牌券助手] 执行异常', e);
            toast('执行出错，请查看控制台', 'error');
        } finally {
            state.busy = false;
            setButtonsBusy(false);
        }
    }

    function closeDialog() {
        const dlg = getDialog();
        if (!dlg) return;
        const closeBtn = Array.from(dlg.querySelectorAll('button')).find(
            (b) => b.textContent.trim() === 'Close' || b.getAttribute('aria-label') === 'Close'
        );
        if (closeBtn) {
            closeBtn.click();
            return;
        }
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }

    // ========================================================
    // 启动 + DOM 变化监听
    // ========================================================
    let scheduled = false;
    function scheduleRefresh() {
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(() => {
            scheduled = false;
            renderButtons();
            colorize();
        });
    }

    async function start() {
        const ok = await ensureCouponLoaded();
        if (!ok) {
            console.warn('[品牌券助手] 券数据不可用，按钮与上色将不可用');
        }
        renderButtons();
        colorize();

        const observer = new MutationObserver((mutations) => {
            for (const m of mutations) {
                if (m.addedNodes && m.addedNodes.length > 0) {
                    scheduleRefresh();
                    return;
                }
            }
        });
        observer.observe(document.body, { childList: true, subtree: true });

        // 兜底轮询：虚拟滚动、tab 切换等场景下 MutationObserver 可能漏事件
        setInterval(() => {
            renderButtons();
            colorize();
        }, 3000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
        start();
    }
})();
