/* 迁忆 memory-migrator · 控制台交互 */
(function () {
  "use strict";

  const BASE = "/plugins/memory-migrator/";
  const $ = (id) => document.getElementById(id);
  const state = {
    stats: null, bundles: [], personas: [], settings: { contextInjection: false, maxSnippets: 3, maxChars: 600 },
    lastImportedAt: "", limits: { maxFileBytes: 4 * 1024 * 1024 }, preview: null, uploading: false,
    searchSeq: 0, search: { query: "", bundleId: "", offset: 0, limit: 20, total: 0, items: [] },
  };

  const KIND_LABELS = { memory: "记忆", note: "笔记", fact: "事实", conversation: "对话", diary: "日记" };

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }
  function fmtNum(n) { return Number(n || 0).toLocaleString("zh-CN"); }
  function fmtDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
    const pad = (x) => String(x).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function shortDate(iso) { return iso ? String(iso).slice(0, 10) : ""; }
  function clip(text, n) {
    const chars = Array.from(String(text ?? ""));
    return chars.length > n ? chars.slice(0, n).join("") + "…" : chars.join("");
  }

  function showError(message) {
    const el = $("error");
    if (message) { el.textContent = message; el.hidden = false; } else { el.hidden = true; el.textContent = ""; }
  }
  function showNotice(message) {
    const el = $("notice");
    if (message) { el.textContent = message; el.hidden = false; } else { el.hidden = true; el.textContent = ""; }
  }

  async function api(path, body) {
    let res;
    try {
      res = await fetch(BASE + path, {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
    } catch (e) {
      throw new Error("连接 WhaleLife 控制台失败，请检查服务是否还在运行。");
    }
    let data = null;
    try { data = await res.json(); } catch (e) { /* 非 JSON 响应 */ }
    if (!res.ok || !data || data.ok === false) {
      const err = new Error((data && data.message) || `请求失败（${res.status}）`);
      err.code = data && data.error;
      throw err;
    }
    return data;
  }

  function renderStats() {
    const s = state.stats || { bundles: 0, records: 0, chars: 0 };
    $("statBundles").textContent = fmtNum(s.bundles);
    $("statRecords").textContent = fmtNum(s.records);
    $("statChars").textContent = fmtNum(s.chars);
    const inject = !!state.settings.contextInjection;
    $("statInject").textContent = inject ? "已开启" : "关闭";
    $("statBadge").textContent = state.stats ? `本地档案 · ${fmtNum(s.records)} 条` : "尚未载入";
    const last = $("lastImported");
    if (state.lastImportedAt) {
      last.textContent = `最近一次人格导入：${fmtDate(state.lastImportedAt)}`;
      last.hidden = false;
    } else {
      last.hidden = true;
    }
  }

  function renderSettings() {
    $("ctxToggle").checked = !!state.settings.contextInjection;
    $("maxSnippets").value = state.settings.maxSnippets;
    $("maxChars").value = state.settings.maxChars;
  }

  function renderBundleFilter() {
    const current = state.search.bundleId || "";
    const options = [`<option value="">全部批次</option>`].concat(state.bundles.map((b) =>
      `<option value="${esc(b.id)}">${esc(b.sourceLabel)} · ${esc(b.fileName)}（${fmtNum(b.recordCount)} 条）</option>`));
    $("bundleFilter").innerHTML = options.join("");
    $("bundleFilter").value = state.bundles.some((b) => b.id === current) ? current : "";
    state.search.bundleId = $("bundleFilter").value;
  }

  function renderPersonaSelect() {
    const sel = $("bindPersona");
    const current = sel.value;
    const options = [`<option value="">不绑定（所有人格可检索）</option>`].concat(state.personas.map((p) =>
      `<option value="${esc(p.id)}">${esc(p.name)}（${esc(p.id)}）</option>`));
    sel.innerHTML = options.join("");
    if (state.personas.some((p) => p.id === current)) sel.value = current;
  }

  function renderBundles() {
    const host = $("bundlesList");
    if (!state.bundles.length) {
      host.innerHTML = `<div class="wl-empty">还没有迁入任何记忆。上面选一个文件开始，或者先用「迁入人格」创建人格。</div>`;
      return;
    }
    host.innerHTML = state.bundles.map((b) => {
      const warnings = (b.warnings || []).length
        ? `<details class="mm-bundle-warnings"><summary>${fmtNum(b.warnings.length)} 条解析提示</summary><ul class="mm-warnings">${b.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></details>`
        : "";
      const tags = [];
      if (b.sourceFormat) tags.push(`<span class="wl-badge">${esc(b.sourceLabel || b.sourceFormat)}</span>`);
      if (b.personaId) tags.push(`<span class="wl-badge">仅 ${esc(b.personaName || b.personaId)} 可见</span>`);
      else tags.push(`<span class="wl-badge">未绑定人格</span>`);
      if (b.skippedCount) tags.push(`<span class="wl-badge">跳过 ${fmtNum(b.skippedCount)} 条</span>`);
      return `<div class="mm-bundle" data-bundle="${esc(b.id)}">
        <div class="mm-bundle-main">
          <div class="mm-bundle-title">${esc(b.fileName || "未命名文件")}</div>
          <div class="mm-bundle-meta">导入于 ${fmtDate(b.createdAt)} · ${fmtNum(b.recordCount)} 条记忆</div>
          <div class="mm-bundle-tags">${tags.join("")}</div>
          ${warnings}
        </div>
        <div class="mm-bundle-actions">
          <button class="wl-btn wl-btn-danger" type="button" data-remove="${esc(b.id)}">回滚批次</button>
        </div>
      </div>`;
    }).join("");
    host.querySelectorAll("[data-remove]").forEach((btn) => {
      btn.addEventListener("click", () => removeBundle(btn.getAttribute("data-remove")));
    });
  }

  function renderPreview() {
    const card = $("previewCard");
    const p = state.preview;
    if (!p) { card.hidden = true; return; }
    card.hidden = false;
    $("previewTitle").textContent = `导入预览 · ${p.formatLabel || "文件"}`;
    const parts = [];
    parts.push(`<div class="mm-preview-summary">
      <span><strong>文件：</strong>${esc(p.fileName)}</span>
      <span><strong>识别格式：</strong>${esc(p.formatLabel)}</span>
      <span><strong>可导入记忆：</strong>${fmtNum(p.memoryCount)} 条</span>
    </div>`);
    if (p.persona) {
      parts.push(`<div class="mm-preview-persona">
        <div><strong>检测到人格：</strong>${esc(p.persona.name || "未命名人格")}（提示词 ${fmtNum(p.persona.promptChars)} 字）</div>
        <blockquote>${esc(p.persona.promptPreview)}${p.persona.promptChars > 220 ? "…" : ""}</blockquote>
      </div>`);
      if (!p.canCommit) {
        parts.push(`<p class="wl-alert wl-alert-warning">这个文件只有人格、没有可导入的记忆。请打开控制台「人格配置」→「人格导入与导出」→ 选择「导入」→ 解析插件选「迁忆」，上传同一个文件并确认创建人格。</p>`);
      } else {
        parts.push(`<p class="wl-hint">文件里同时有人格：如果需要创建人格，请到「人格配置」导入同一个文件；下面的旧记忆可以单独导入。</p>`);
      }
    }
    if (p.memoryCount > 0) {
      const samples = (p.sample || []).map((m) => `<li>
        <span class="mm-sample-meta">${esc(m.kind ? (KIND_LABELS[m.kind] || m.kind) : "记忆")}${m.date ? " · " + esc(m.date) : ""}${m.title ? " · " + esc(m.title) : ""}</span>
        ${esc(m.preview)}
      </li>`).join("");
      parts.push(`<div><div class="wl-label">前几条预览</div><ul class="mm-samples">${samples}</ul></div>`);
    }
    if (p.warnings && p.warnings.length) {
      parts.push(`<details><summary class="wl-hint">解析提示（${fmtNum(p.warnings.length)} 条）</summary><ul class="mm-warnings">${p.warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></details>`);
    }
    $("previewBody").innerHTML = parts.join("");
    $("previewPersonaForm").hidden = !p.canCommit;
    if (p.canCommit) {
      renderPersonaSelect();
      const bindField = $("bindPersona").closest(".wl-field");
      const hint = bindField ? bindField.querySelector(".wl-hint") : null;
      if (hint) {
        hint.textContent = state.personas.length
          ? "绑定后，只有该人格能检索并触发这些旧记忆的上下文注入；不绑定则所有人格都能检索。关联不改变人格文件本身。"
          : "现在还没有可用人格，可以先不绑定导入，之后再重建档案；也可以先到「人格配置」创建人格。";
      }
    }
  }

  function renderSearch() {
    const host = $("searchResults");
    const { query, total, items, limit } = state.search;
    $("searchMeta").textContent = state.stats && state.stats.records === 0
      ? ""
      : (query ? `找到 ${fmtNum(total)} 条相关旧记忆${items.length < total ? `，已显示前 ${fmtNum(items.length)} 条` : ""}`
               : `按时间倒序 · 共 ${fmtNum(total)} 条${items.length < total ? `，已显示前 ${fmtNum(items.length)} 条` : ""}`);
    if (!items.length) {
      host.innerHTML = `<div class="wl-empty">${state.stats && state.stats.records === 0 ? "迁忆档案还是空的。先在上方选择文件导入旧记忆。" : (query ? "没有找到匹配的旧记忆。" : "还没有迁忆记录。")}</div>`;
    } else {
      host.innerHTML = items.map((it) => {
        const tags = (it.tags || []).map((t) => `<span class="wl-badge">${esc(t)}</span>`).join("");
        const source = [it.sourceLabel, shortDate(it.occurredAt || it.createdAt)].filter(Boolean).join(" · ");
        const persona = it.sourcePersona ? `来源人格：${it.sourcePersona}` : "";
        const bound = it.bundlePersonaName ? `绑定人格：${it.bundlePersonaName}` : "";
        return `<article class="mm-hit">
          <div class="mm-hit-head">
            <span class="mm-hit-title">${esc(it.title || "无标题记忆")}</span>
            <span class="wl-badge">${esc(KIND_LABELS[it.kind] || it.kind || "记忆")}</span>
            ${it.importance !== undefined && it.importance !== null ? `<span class="wl-badge">重要度 ${esc(it.importance)}</span>` : ""}
            ${tags}
          </div>
          <div class="mm-hit-meta">${esc([source, bound, persona].filter(Boolean).join(" · "))}</div>
          <div class="mm-hit-snippet">${esc(it.snippet || clip(it.text, 160))}</div>
          <details><summary>查看全文（${fmtNum(Array.from(String(it.text || "")).length)} 字）</summary><div class="mm-hit-fulltext">${esc(it.text || "")}</div></details>
        </article>`;
      }).join("");
    }
    $("moreBtn").hidden = items.length >= total;
  }

  async function loadState() {
    const data = await api("api/state");
    state.stats = data.stats;
    state.bundles = data.bundles || [];
    state.personas = data.personas || [];
    state.settings = data.settings || state.settings;
    state.lastImportedAt = data.lastImportedAt || "";
    if (data.limits && data.limits.maxFileBytes) state.limits = data.limits;
    $("uploadHint").textContent = `最大 ${Math.floor(state.limits.maxFileBytes / 1024 / 1024)} MiB`;
    renderStats();
    renderSettings();
    renderBundleFilter();
    renderBundles();
    if (state.preview) renderPreview();
  }

  async function refreshAll() {
    try {
      await loadState();
      await runSearch(true);
    } catch (e) { showError(e.message); }
  }

  async function handleFile(file) {
    if (!file || state.uploading) return;
    if (file.size > state.limits.maxFileBytes) {
      showError(`文件超过 ${Math.floor(state.limits.maxFileBytes / 1024 / 1024)} MiB 上限，请拆小后再试。`);
      return;
    }
    if (!file.size) { showError("文件是空的，请换一个文件。"); return; }
    showError("");
    showNotice("");
    state.uploading = true;
    $("uploadLabel").textContent = "正在解析…";
    $("uploadLabel").classList.add("mm-busy");
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("读取本地文件失败，请重试。"));
        reader.readAsDataURL(file);
      });
      const data = await api("api/preview", { filename: file.name, data: dataUrl });
      state.preview = data.preview;
      if (data.personas) state.personas = data.personas;
      renderPreview();
      if (state.preview.persona && !state.preview.canCommit) {
        showNotice("检测到人格角色卡；迁忆已识别，请按下方提示到人格配置完成创建。");
      } else if (!state.preview.canCommit) {
        showNotice("这个文件没有可导入的记忆条目，可以换一个文件。");
      } else {
        showNotice("解析完成，请检查下方预览后确认导入。");
      }
      $("previewCard").scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (e) {
      showError(e.message || "解析失败，请检查文件格式。");
    } finally {
      state.uploading = false;
      $("uploadLabel").textContent = "选择文件并解析";
      $("uploadLabel").classList.remove("mm-busy");
    }
  }

  async function cancelPreview() {
    const p = state.preview;
    state.preview = null;
    renderPreview();
    if (p && p.previewId) {
      try { await api("api/cancel", { previewId: p.previewId }); } catch (e) { /* 过期自动清理 */ }
    }
    showError(""); showNotice("");
  }

  async function commitPreview() {
    const p = state.preview;
    if (!p || !p.canCommit) return;
    const btn = $("commitBtn");
    btn.disabled = true;
    btn.textContent = "正在导入…";
    showError(""); showNotice("");
    try {
      const personaId = $("bindPersona").value || "";
      const data = await api("api/commit", { previewId: p.previewId, ...(personaId ? { personaId } : {}) });
      const r = data.result || {};
      state.preview = null;
      renderPreview();
      const msg = r.created
        ? `已导入 ${fmtNum(r.added)} 条旧记忆到迁忆档案${r.skipped ? `，跳过 ${fmtNum(r.skipped)} 条重复内容` : ""}。`
        : `没有新增内容：${fmtNum(r.skipped || 0)} 条都已经在档案里了。`;
      showNotice(msg);
      state.stats = data.stats; state.bundles = data.bundles || state.bundles; state.personas = data.personas || state.personas;
      state.settings = data.settings || state.settings;
      renderStats(); renderSettings(); renderBundleFilter(); renderBundles();
      await runSearch(true);
    } catch (e) {
      showError(e.message || "导入失败，请重试。");
    } finally {
      btn.disabled = false;
      btn.textContent = "确认导入记忆";
    }
  }

  async function removeBundle(bundleId) {
    const bundle = state.bundles.find((b) => b.id === bundleId);
    const label = bundle ? `${bundle.sourceLabel || bundle.sourceFormat} · ${bundle.fileName}` : "这个批次";
    const ok = window.confirm(`确定回滚「${label}」吗？\n\n这一批导入的记忆都会从迁忆档案里删除，相关检索与上下文注入会立刻停止。此操作不可撤销，但你可以重新导入原文件恢复。`);
    if (!ok) return;
    showError(""); showNotice("");
    try {
      const data = await api("api/bundles/remove", { bundleId, confirm: true });
      const r = data.result || {};
      state.stats = data.stats; state.bundles = data.bundles || []; state.personas = data.personas || state.personas;
      renderStats(); renderBundleFilter(); renderBundles();
      showNotice(`已回滚「${label}」，删除 ${fmtNum(r.removedRecords || 0)} 条记忆。`);
      await runSearch(true);
    } catch (e) { showError(e.message || "回滚失败。"); }
  }

  async function saveSettings() {
    const contextInjection = $("ctxToggle").checked;
    const maxSnippets = Number($("maxSnippets").value);
    const maxChars = Number($("maxChars").value);
    if (!Number.isInteger(maxSnippets) || maxSnippets < 1 || maxSnippets > 5) { showError("每轮最多片段数必须是 1 到 5 的整数。"); return; }
    if (!Number.isInteger(maxChars) || maxChars < 200 || maxChars > 900) { showError("总字数上限必须是 200 到 900 的整数。"); return; }
    showError(""); showNotice("");
    try {
      const data = await api("api/settings", { contextInjection, maxSnippets, maxChars });
      state.settings = data.settings;
      renderStats(); renderSettings();
      showNotice(contextInjection ? "已保存：下轮对话起按需注入相关旧记忆片段。" : "已保存：轻量上下文注入已关闭，迁移记忆工具仍可主动检索。");
    } catch (e) {
      showError(e.message || "保存设置失败。");
      renderSettings();
    }
  }

  async function runSearch(reset) {
    const seq = ++state.searchSeq;
    if (reset) { state.search.offset = 0; state.search.items = []; }
    const query = $("searchInput").value.trim();
    const bundleId = $("bundleFilter").value || "";
    state.search.query = query;
    state.search.bundleId = bundleId;
    $("moreBtn").disabled = true;
    try {
      const data = await api("api/search", { query, bundleId: bundleId || undefined, limit: state.search.limit, offset: state.search.offset });
      if (seq !== state.searchSeq) return;
      state.search.total = data.total || 0;
      state.search.items = state.search.items.concat(data.items || []);
      state.search.offset = state.search.items.length;
      renderSearch();
    } catch (e) {
      if (seq === state.searchSeq) showError(e.message || "查找失败。");
    } finally {
      if (seq === state.searchSeq) $("moreBtn").disabled = false;
    }
  }

  async function exportArchive() {
    showError(""); showNotice("");
    try {
      const data = await api("api/export");
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const now = new Date();
      const pad = (x) => String(x).padStart(2, "0");
      const a = document.createElement("a");
      a.href = url;
      a.download = `whalelife-memory-archive-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      showNotice("迁忆备份已开始下载。");
    } catch (e) { showError(e.message || "导出失败。"); }
  }

  function bind() {
    $("memoryFile").addEventListener("change", (ev) => {
      const file = ev.target.files && ev.target.files[0];
      ev.target.value = "";
      if (file) handleFile(file);
    });
    $("cancelPreviewBtn").addEventListener("click", cancelPreview);
    $("commitBtn").addEventListener("click", commitPreview);
    $("saveSettingsBtn").addEventListener("click", saveSettings);
    $("exportBtn").addEventListener("click", exportArchive);
    $("refreshBtn").addEventListener("click", refreshAll);
    $("searchBtn").addEventListener("click", () => runSearch(true));
    $("searchInput").addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); runSearch(true); } });
    $("bundleFilter").addEventListener("change", () => runSearch(true));
    $("moreBtn").addEventListener("click", () => runSearch(false));
  }

  document.addEventListener("DOMContentLoaded", () => {
    bind();
    refreshAll();
  });
})();