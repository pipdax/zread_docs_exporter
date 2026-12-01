// ==UserScript==
// @name         Zread 文档通用离线导出 (层级目录 + 缓存 + 自动重试)
// @namespace    http://tampermonkey.net/
// @version      2.0.0
// @description  适用于 Zread 任意仓库：保留目录层级、自动重试防漏页、清除残留 zread.ai 链接、内置缓存，一键导出离线网页 ZIP 与带目录 PDF
// @author       Zread Docs Exporter
// @match        https://zread.ai/*
// @require      https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const RESERVED_PATHS = new Set([
        'explore', 'trending', 'private', 'subscriptions', 'bookmarks',
        'pricing', 'login', 'signup', 'settings', 'about', 'search', 'api'
    ]);

    // 内存缓存：key = "owner/repo", value = { pages, tocNodes, htmlMap: Map<path, string> }
    const repoCache = new Map();

    // ================= 1. 识别当前仓库 =================
    function getRepoInfo() {
        const parts = location.pathname.split('/').filter(Boolean);
        if (parts.length < 2) return null;
        const [owner, repo] = parts;
        if (RESERVED_PATHS.has(owner.toLowerCase())) return null;

        return {
            owner,
            repo,
            fullName: `${owner}/${repo}`,
            safeFileName: `${owner}-${repo}`.replace(/[^a-zA-Z0-9._-]/g, '_'),
            basePath: `/${owner}/${repo}`
        };
    }

    // ================= 2. 提取带层级结构的目录 =================
    function collectSidebarStructure(repoInfo) {
        const allDocLinks = Array.from(document.querySelectorAll(`a[href^="${repoInfo.basePath}/"]`))
            .filter(a => {
                const txt = (a.textContent || '').trim();
                return txt && !/报告问题|刷新仓库|添加徽章/.test(txt);
            });

        if (!allDocLinks.length) return { pages: [], tocNodes: [] };

        // 定位左侧目录容器（向上寻找包含所有章节链接的最小公共容器，优先 aside/nav）
        let sidebarRoot = allDocLinks[0].closest('aside, nav');
        if (!sidebarRoot || sidebarRoot.querySelectorAll(`a[href^="${repoInfo.basePath}/"]`).length < allDocLinks.length * 0.5) {
            sidebarRoot = allDocLinks[0].parentElement;
            while (sidebarRoot && sidebarRoot !== document.body) {
                if (sidebarRoot.querySelectorAll(`a[href^="${repoInfo.basePath}/"]`).length >= allDocLinks.length * 0.7) {
                    break;
                }
                sidebarRoot = sidebarRoot.parentElement;
            }
        }

        const seenPaths = new Set();
        const pages = [];
        const tocNodes = []; // { type: 'group', title, level } | { type: 'page', page }

        const ignoreGroupRe = /^(上次索引|刷新仓库|报告问题|添加徽章|搜索|Ask AI|分享|目录|来源|\d{4}\s*年)/i;

        // 按 DOM 顺序遍历侧边栏，同时捕获分组标题与页面链接
        const walker = document.createTreeWalker(sidebarRoot, NodeFilter.SHOW_ELEMENT);
        let node;
        while ((node = walker.nextNode())) {
            // 1) 文档链接
            if (node.tagName === 'A' && node.getAttribute('href')) {
                try {
                    const url = new URL(node.getAttribute('href'), location.origin);
                    const cleanPath = url.pathname.replace(/\/+$/, '');
                    if (!cleanPath.startsWith(repoInfo.basePath + '/') || cleanPath === repoInfo.basePath) continue;
                    if (seenPaths.has(cleanPath)) continue;

                    const title = (node.textContent || '').trim().replace(/\s+/g, ' ');
                    if (!title || ignoreGroupRe.test(title)) continue;

                    seenPaths.add(cleanPath);
                    const rawSlug = decodeURIComponent(cleanPath.split('/').pop() || `page-${pages.length + 1}`);
                    const safeSlug = rawSlug.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, '_');

                    const page = {
                        index: pages.length,
                        title,
                        url: url.origin + cleanPath,
                        path: cleanPath,
                        filename: `${String(pages.length + 1).padStart(2, '0')}-${safeSlug}.html`
                    };
                    pages.push(page);
                    tocNodes.push({ type: 'page', page });
                } catch (_) {}
                continue;
            }

            // 2) 分组标题（不含子链接、不在链接内部、文本简短）
            if (node.closest('a')) continue;
            if (node.querySelector('a')) continue;

            // 只取叶子级文本容器或按钮/标题元素，避免重复捕获父子元素
            const hasTextChildEl = Array.from(node.children).some(
                ch => ch.tagName !== 'SVG' && ch.tagName !== 'PATH' && (ch.textContent || '').trim().length > 0
            );
            if (hasTextChildEl) continue;

            const text = (node.textContent || '').trim().replace(/\s+/g, ' ');
            if (!text || text.length > 35 || ignoreGroupRe.test(text)) continue;

            // 判断层级：包含折叠按钮(button)的通常是二级分组，纯文本小标题通常是一级大类
            const isButton = node.tagName === 'BUTTON' || !!node.closest('button');
            const level = isButton ? 2 : 1;

            // 避免连续重复添加相同分组名
            const last = tocNodes[tocNodes.length - 1];
            if (last && last.type === 'group' && last.title === text) continue;

            tocNodes.push({ type: 'group', title: text, level });
        }

        // 清理末尾没有子页面的空分组
        while (tocNodes.length && tocNodes[tocNodes.length - 1].type === 'group') {
            tocNodes.pop();
        }

        return { pages, tocNodes };
    }

    // ================= 3. 正文提取与深度清洗 =================
    function extractMainElement(doc) {
        return (
            doc.querySelector('article') ||
            doc.querySelector('main') ||
            doc.querySelector('[class*="markdown"], [class*="prose"], [class*="content"]')
        );
    }

    function cleanDocumentContent(htmlOrDoc, currentPage, pageMap, mode) {
        const doc = typeof htmlOrDoc === 'string'
            ? new DOMParser().parseFromString(htmlOrDoc, 'text/html')
            : htmlOrDoc;

        const mainEl = extractMainElement(doc);
        if (!mainEl) return '<p>未能提取到正文内容。</p>';

        const clone = mainEl.cloneNode(true);

        // 移除脚本、样式、交互控件、导航等
        clone.querySelectorAll('script, style, noscript, iframe, button, input, nav, aside, header, footer').forEach(el => el.remove());

        // 移除 Zread 平台专属提示与操作按钮
        const noisePatterns = [
            /报告问题/,
            /添加徽章/,
            /在\s*Github\s*README\s*中添加\s*Zread/i,
            /Ask\s*AI/i,
            /刷新仓库/,
            /上次索引/,
            /^分享$/
        ];

        clone.querySelectorAll('a, div, span, p, section').forEach(el => {
            if (el.children.length > 3) return;
            const text = (el.textContent || '').trim();
            if (text && text.length < 45 && noisePatterns.some(re => re.test(text))) {
                el.remove();
            }
        });

        // 处理所有链接：文档内链重定向，其余 zread.ai 链接剥离为纯文本
        clone.querySelectorAll('a[href]').forEach(a => {
            const rawHref = a.getAttribute('href');
            if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('mailto:')) return;

            try {
                const resolved = new URL(rawHref, currentPage.url);
                const targetPath = resolved.pathname.replace(/\/+$/, '');
                const targetPage = pageMap.get(targetPath);

                if (targetPage) {
                    // 命中文档内部章节：转换为本地链接或 PDF 锚点
                    if (mode === 'zip') {
                        a.setAttribute('href', targetPage.filename + (resolved.hash || ''));
                    } else if (mode === 'pdf') {
                        a.setAttribute('href', `#chapter-${targetPage.index}`);
                    }
                    a.removeAttribute('target');
                } else if (resolved.hostname === location.hostname || resolved.hostname.endsWith('.zread.ai') || resolved.hostname === 'zread.ai') {
                    // 指向 zread.ai 的非章节链接（如“来源”中的源码链接等）：去掉链接，保留文本
                    const span = document.createElement('span');
                    span.className = 'zread-unlinked';
                    span.innerHTML = a.innerHTML;
                    a.replaceWith(span);
                } else {
                    // 纯外部链接保留并在新窗口打开
                    a.setAttribute('href', resolved.href);
                    a.setAttribute('target', '_blank');
                }
            } catch (_) {}
        });

        // 修正图片为绝对路径
        clone.querySelectorAll('img[src]').forEach(img => {
            try {
                img.setAttribute('src', new URL(img.getAttribute('src'), currentPage.url).href);
            } catch (_) {}
        });

        return clone.innerHTML;
    }

    // ================= 4. 带超时、重试与内容校验的抓取 =================
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    async function fetchWithTimeout(url, timeoutMs = 15000) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(url, { credentials: 'include', signal: controller.signal });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return await res.text();
        } finally {
            clearTimeout(timer);
        }
    }

    function getMainTextLength(html) {
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const mainEl = extractMainElement(doc);
        return mainEl ? (mainEl.textContent || '').trim().length : 0;
    }

    async function fetchPageReliably(page, onProgress, index, total) {
        // 如果正是当前打开的页面，优先尝试直接读取当前 DOM
        const currentCleanPath = location.pathname.replace(/\/+$/, '');
        if (currentCleanPath === page.path) {
            const currentMain = extractMainElement(document);
            if (currentMain && (currentMain.textContent || '').trim().length >= 120) {
                return document.documentElement.outerHTML;
            }
        }

        const maxRetries = 4;
        let bestHtml = null;
        let bestLen = -1;

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                const suffix = attempt > 1 ? ` (第${attempt}次重试)` : '';
                onProgress(`正在抓取 (${index + 1}/${total}): ${page.title}${suffix}`);

                const html = await fetchWithTimeout(page.url, 15000);
                const len = getMainTextLength(html);

                if (len > bestLen) {
                    bestLen = len;
                    bestHtml = html;
                }

                // 内容长度足够，认为抓取成功
                if (len >= 120) {
                    return html;
                }

                // 内容过少，可能是限流或未完整渲染，等待后重试
                if (attempt < maxRetries) {
                    await sleep(1200 * attempt);
                }
            } catch (err) {
                console.warn(`抓取失败 [${attempt}/${maxRetries}]:`, page.url, err);
                if (attempt < maxRetries) {
                    await sleep(1500 * attempt);
                }
            }
        }

        return bestHtml;
    }

    async function ensureRepoData(repoInfo, onProgress) {
        const { pages, tocNodes } = collectSidebarStructure(repoInfo);
        if (!pages.length) {
            throw new Error('未找到左侧文档目录，请确保侧边栏已展开');
        }

        let cached = repoCache.get(repoInfo.fullName);
        if (!cached) {
            cached = { pages, tocNodes, htmlMap: new Map() };
            repoCache.set(repoInfo.fullName, cached);
        } else {
            // 更新最新目录结构，保留已缓存页面
            cached.pages = pages;
            cached.tocNodes = tocNodes;
        }

        let fetchedCount = 0;
        for (let i = 0; i < pages.length; i++) {
            const page = pages[i];
            const existing = cached.htmlMap.get(page.path);
            if (existing && getMainTextLength(existing) >= 120) {
                continue; // 命中有效缓存，直接跳过
            }

            const html = await fetchPageReliably(page, onProgress, i, pages.length);
            if (html) {
                cached.htmlMap.set(page.path, html);
            }
            fetchedCount++;
            // 加大请求间隔（600ms），避免触发频率限制
            if (i < pages.length - 1) {
                await sleep(600);
            }
        }

        if (fetchedCount === 0) {
            onProgress(`⚡ 已命中缓存（共 ${pages.length} 页），正在生成...`);
        }

        return cached;
    }

    // ================= 5. 共享样式 =================
    const OFFLINE_CSS = `
:root { --bg: #ffffff; --fg: #1f2328; --muted: #656d76; --border: #d0d7de; --accent: #0969da; --sidebar-bg: #f6f8fa; --code-bg: #f6f8fa; }
* { box-sizing: border-box; }
body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; color: var(--fg); background: var(--bg); line-height: 1.7; display: flex; min-height: 100vh; }
.sidebar { width: 280px; flex-shrink: 0; background: var(--sidebar-bg); border-right: 1px solid var(--border); padding: 20px 14px; position: sticky; top: 0; height: 100vh; overflow-y: auto; }
.sidebar h2 { font-size: 15px; margin: 0 0 14px; padding-bottom: 10px; border-bottom: 1px solid var(--border); word-break: break-word; }
.sidebar ul { list-style: none; padding: 0; margin: 0; }
.sidebar li.nav-group-1 { font-size: 12px; font-weight: 700; color: var(--muted); text-transform: uppercase; margin: 16px 0 6px; padding: 0 8px; letter-spacing: 0.4px; }
.sidebar li.nav-group-2 { font-size: 13px; font-weight: 600; color: var(--fg); margin: 12px 0 4px; padding: 4px 8px; background: #eaeef2; border-radius: 5px; }
.sidebar li.nav-item { margin: 2px 0; }
.sidebar li.nav-item a { display: block; padding: 5px 10px 5px 18px; border-radius: 6px; color: var(--fg); text-decoration: none; font-size: 13.5px; }
.sidebar li.nav-item a:hover { background: #eaeef2; }
.sidebar li.nav-item a.active { background: #ddf4ff; color: var(--accent); font-weight: 600; }
.content { flex: 1; max-width: 880px; margin: 0 auto; padding: 36px 48px 64px; min-width: 0; }
.content h1, .content h2, .content h3 { margin-top: 1.6em; margin-bottom: 0.6em; line-height: 1.3; }
.content h1 { font-size: 28px; border-bottom: 1px solid var(--border); padding-bottom: 8px; }
.content h2 { font-size: 22px; border-bottom: 1px solid #eaeef2; padding-bottom: 6px; }
.content a { color: var(--accent); text-decoration: none; }
.content a:hover { text-decoration: underline; }
.zread-unlinked { color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.92em; }
.content pre { background: var(--code-bg); padding: 14px 16px; border-radius: 6px; overflow-x: auto; font-size: 13px; border: 1px solid var(--border); }
.content code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: var(--code-bg); padding: 2px 5px; border-radius: 4px; font-size: 0.9em; }
.content pre code { background: none; padding: 0; }
.content table { width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 14px; }
.content th, .content td { border: 1px solid var(--border); padding: 8px 12px; text-align: left; }
.content th { background: var(--sidebar-bg); font-weight: 600; }
.content blockquote { margin: 16px 0; padding: 8px 16px; border-left: 4px solid var(--border); color: var(--muted); background: #fafbfc; }
.content img { max-width: 100%; height: auto; border-radius: 6px; }
.pager { display: flex; justify-content: space-between; margin-top: 48px; padding-top: 20px; border-top: 1px solid var(--border); gap: 16px; }
.pager a { padding: 8px 14px; border: 1px solid var(--border); border-radius: 6px; font-size: 14px; }
@media (max-width: 820px) { body { flex-direction: column; } .sidebar { width: 100%; height: auto; position: static; } .content { padding: 24px 20px; } }
`;

    // ================= 6. 导出离线网页 (ZIP) =================
    async function exportAsZip(repoInfo, data, setStatus) {
        const { pages, tocNodes, htmlMap } = data;
        const pageMap = new Map(pages.map(p => [p.path, p]));

        setStatus('正在打包离线网页 ZIP...');
        const zip = new JSZip();
        zip.file('styles.css', OFFLINE_CSS);

        const buildSidebarHtml = (activeFilename) => {
            const items = tocNodes.map(node => {
                if (node.type === 'group') {
                    return `<li class="nav-group-${node.level}">${node.title}</li>`;
                }
                const p = node.page;
                return `<li class="nav-item"><a href="${p.filename}" class="${p.filename === activeFilename ? 'active' : ''}">${p.title}</a></li>`;
            }).join('\n');
            return `<aside class="sidebar"><h2>${repoInfo.fullName}</h2><ul>${items}</ul></aside>`;
        };

        for (let i = 0; i < pages.length; i++) {
            const page = pages[i];
            const rawHtml = htmlMap.get(page.path);
            const bodyHtml = rawHtml
                ? cleanDocumentContent(rawHtml, page, pageMap, 'zip')
                : '<p>该页面未能成功抓取，请清除缓存后重试。</p>';

            const prev = pages[i - 1];
            const next = pages[i + 1];
            const pagerHtml = `
                <div class="pager">
                    <div>${prev ? `<a href="${prev.filename}">← ${prev.title}</a>` : ''}</div>
                    <div>${next ? `<a href="${next.filename}">${next.title} →</a>` : ''}</div>
                </div>`;

            const fullHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${page.title} - ${repoInfo.fullName}</title>
<link rel="stylesheet" href="styles.css">
</head>
<body>
${buildSidebarHtml(page.filename)}
<main class="content">
<h1>${page.title}</h1>
${bodyHtml}
${pagerHtml}
</main>
</body>
</html>`;
            zip.file(page.filename, fullHtml);
        }

        if (pages.length > 0) {
            zip.file('index.html', `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="refresh" content="0;url=${pages[0].filename}"></head><body>正在跳转至 <a href="${pages[0].filename}">${pages[0].title}</a>...</body></html>`);
        }

        const blob = await zip.generateAsync({ type: 'blob' });
        const downloadUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = downloadUrl;
        a.download = `${repoInfo.safeFileName}-offline-docs.zip`;
        a.click();
        URL.revokeObjectURL(downloadUrl);
        setStatus(`✅ ZIP 导出完成（共 ${pages.length} 页，已缓存）`);
    }

    // ================= 7. 导出带层级目录 PDF =================
    async function exportAsPdf(repoInfo, data, setStatus) {
        const { pages, tocNodes, htmlMap } = data;
        const pageMap = new Map(pages.map(p => [p.path, p]));

        setStatus('正在生成带层级目录的 PDF 视图...');

        const tocHtml = tocNodes.map(node => {
            if (node.type === 'group') {
                return `<li class="toc-group-${node.level}">${node.title}</li>`;
            }
            const p = node.page;
            return `<li class="toc-item"><a href="#chapter-${p.index}">${p.index + 1}. ${p.title}</a></li>`;
        }).join('\n');

        const chaptersHtml = pages.map((page, idx) => {
            const rawHtml = htmlMap.get(page.path);
            const bodyHtml = rawHtml
                ? cleanDocumentContent(rawHtml, page, pageMap, 'pdf')
                : '<p>该页面未能成功抓取，请清除缓存后重试。</p>';
            return `
                <section class="chapter" id="chapter-${idx}">
                    <h1 class="chapter-title">${idx + 1}. ${page.title}</h1>
                    ${bodyHtml}
                </section>`;
        }).join('\n');

        const printHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>${repoInfo.fullName} 完整文档</title>
<style>
${OFFLINE_CSS}
body { display: block; background: #fff; }
.pdf-container { max-width: 820px; margin: 0 auto; padding: 32px 24px; }
.cover { text-align: center; padding: 56px 0 36px; border-bottom: 2px solid #1f2328; margin-bottom: 28px; }
.cover h1 { font-size: 32px; margin: 0 0 12px; border: none; word-break: break-word; }
.toc { margin-bottom: 40px; }
.toc h2 { font-size: 22px; border-bottom: 1px solid #d0d7de; padding-bottom: 8px; }
.toc ul { list-style: none; padding-left: 0; }
.toc li.toc-group-1 { font-size: 16px; font-weight: 700; color: #1f2328; margin: 18px 0 6px; padding-bottom: 4px; border-bottom: 1px solid #eaeef2; }
.toc li.toc-group-2 { font-size: 14.5px; font-weight: 600; color: #24292f; margin: 12px 0 4px; padding-left: 10px; }
.toc li.toc-item { margin: 4px 0; padding-left: 24px; }
.toc li.toc-item a { color: #0969da; text-decoration: none; font-size: 14px; }
.chapter { page-break-before: always; padding-top: 12px; }
.chapter-title { font-size: 26px; border-bottom: 2px solid #d0d7de; padding-bottom: 8px; }
pre, table, blockquote { page-break-inside: avoid; }
@media print {
    body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .no-print { display: none !important; }
}
</style>
</head>
<body>
<div class="pdf-container content">
    <div class="no-print" style="background:#ddf4ff;padding:12px 16px;border-radius:8px;margin-bottom:24px;font-size:14px;">
        💡 提示：请在弹出的打印窗口中将目标打印机设为 <b>“另存为 PDF”</b>，并勾选 <b>“背景图形”</b>。
        <button onclick="window.print()" style="margin-left:12px;padding:4px 12px;cursor:pointer;">重新唤起打印</button>
    </div>
    <div class="cover">
        <h1>${repoInfo.fullName} 文档合集</h1>
        <p style="color:#656d76;">共收录 ${pages.length} 个章节 · 离线归档版</p>
    </div>
    <div class="toc">
        <h2>目录</h2>
        <ul>${tocHtml}</ul>
    </div>
    ${chaptersHtml}
</div>
<script>window.onload = () => setTimeout(() => window.print(), 600);</script>
</body>
</html>`;

        const win = window.open('', '_blank');
        if (!win) {
            alert('浏览器拦截了弹窗，请允许此网站打开新窗口后重试。');
            return;
        }
        win.document.open();
        win.document.write(printHtml);
        win.document.close();
        setStatus(`✅ PDF 视图已生成（已缓存，可随时导出 ZIP）`);
    }

    // ================= 8. 悬浮控制面板 =================
    const PANEL_ID = 'zread-universal-exporter-panel';
    let lastRepoKey = '';

    function syncUI() {
        const repoInfo = getRepoInfo();
        let panel = document.getElementById(PANEL_ID);

        if (!repoInfo) {
            if (panel) panel.style.display = 'none';
            lastRepoKey = '';
            return;
        }

        if (!panel) {
            panel = document.createElement('div');
            panel.id = PANEL_ID;
            panel.style.cssText = `
                position: fixed; right: 20px; bottom: 20px; z-index: 99999;
                background: #ffffff; border: 1px solid #d0d7de; border-radius: 10px;
                box-shadow: 0 6px 24px rgba(0,0,0,0.12); padding: 12px;
                font-family: system-ui, sans-serif; width: 240px;
            `;
            panel.innerHTML = `
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;gap:6px;">
                    <div id="zr-title" style="font-size:13px;font-weight:600;color:#1f2328;word-break:break-all;"></div>
                    <button id="zr-btn-clear" title="清除当前仓库缓存" style="flex-shrink:0;padding:2px 6px;border:1px solid #d0d7de;border-radius:4px;background:#fff;color:#656d76;cursor:pointer;font-size:11px;">🔄 清缓存</button>
                </div>
                <button id="zr-btn-zip" style="width:100%;margin-bottom:6px;padding:7px 10px;border:none;border-radius:6px;background:#0969da;color:#fff;cursor:pointer;font-size:13px;">📦 导出离线网页 (ZIP)</button>
                <button id="zr-btn-pdf" style="width:100%;padding:7px 10px;border:1px solid #d0d7de;border-radius:6px;background:#f6f8fa;color:#1f2328;cursor:pointer;font-size:13px;">📄 导出 PDF (带目录)</button>
                <div id="zr-status" style="margin-top:8px;font-size:12px;color:#656d76;line-height:1.4;"></div>
            `;
            document.body.appendChild(panel);

            const statusEl = panel.querySelector('#zr-status');
            const setStatus = (msg) => { statusEl.textContent = msg; };

            const runTask = async (type) => {
                const currentRepo = getRepoInfo();
                if (!currentRepo) return;

                const btnZip = panel.querySelector('#zr-btn-zip');
                const btnPdf = panel.querySelector('#zr-btn-pdf');
                const btnClear = panel.querySelector('#zr-btn-clear');
                btnZip.disabled = btnPdf.disabled = btnClear.disabled = true;

                try {
                    const data = await ensureRepoData(currentRepo, setStatus);
                    if (type === 'zip') await exportAsZip(currentRepo, data, setStatus);
                    else await exportAsPdf(currentRepo, data, setStatus);
                } catch (err) {
                    setStatus(`⚠️ ${err.message || '导出失败'}`);
                } finally {
                    btnZip.disabled = btnPdf.disabled = btnClear.disabled = false;
                }
            };

            panel.querySelector('#zr-btn-zip').addEventListener('click', () => runTask('zip'));
            panel.querySelector('#zr-btn-pdf').addEventListener('click', () => runTask('pdf'));
            panel.querySelector('#zr-btn-clear').addEventListener('click', () => {
                const currentRepo = getRepoInfo();
                if (currentRepo) {
                    repoCache.delete(currentRepo.fullName);
                    setStatus('🗑️ 已清除缓存，下次导出将重新抓取');
                }
            });
        }

        panel.style.display = 'block';
        if (lastRepoKey !== repoInfo.fullName) {
            lastRepoKey = repoInfo.fullName;
            panel.querySelector('#zr-title').textContent = `📚 ${repoInfo.fullName}`;
            const cached = repoCache.get(repoInfo.fullName);
            panel.querySelector('#zr-status').textContent = cached
                ? `⚡ 已有缓存（${cached.htmlMap.size} 页）`
                : '';
        }
    }

    setInterval(syncUI, 1000);
    setTimeout(syncUI, 1000);
})();
