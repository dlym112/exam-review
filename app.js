(() => {
  "use strict";

  const STARS_KEY = "exam_review_stars_v2";
  const THEME_KEY = "exam_review_theme_v1";

  const state = {
    generatedAt: null,
    courses: [],
    activeCourseId: null,
    activeChapterId: "ALL",
    activeView: "notes", // notes | exercises | cheatsheet
    collapseDerivations: false,
    stars: { kp: {}, ex: {} }, // pure local browser bookmarks, no PC sync needed
    filters: {
      tier: "ALL",
      onlyStarredKp: false,
      search: "",
      exSource: "ALL",
      exRelevance: "ALL",
      exOnlyStarred: false,
      exKpId: "ALL",
    },
    geminiCtx: null,
  };

  // ---------- Helpers ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function toast(msg, ms = 2200) {
    const el = $("#toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add("hidden"), ms);
  }

  function loadStars() {
    try {
      const raw = localStorage.getItem(STARS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        state.stars = { kp: parsed.kp || {}, ex: parsed.ex || {} };
      }
    } catch (_e) {}
  }

  function saveStars() {
    try {
      localStorage.setItem(STARS_KEY, JSON.stringify(state.stars));
    } catch (_e) {}
  }

  function isStarred(type, id) {
    return Boolean(state.stars[type]?.[id]);
  }

  function toggleStar(type, id) {
    state.stars[type] = state.stars[type] || {};
    if (state.stars[type][id]) delete state.stars[type][id];
    else state.stars[type][id] = true;
    saveStars();
  }

  function getActiveEntry() {
    return state.courses.find((c) => c.course.id === state.activeCourseId) || state.courses[0] || null;
  }

  function getSelectedChapters(entry) {
    const metaList = entry.course.chapters || [];
    if (state.activeChapterId === "ALL") {
      return metaList.map((m) => ({ meta: m, data: entry.chapters[m.id] })).filter((x) => x.data);
    }
    const m = metaList.find((x) => x.id === state.activeChapterId);
    return m && entry.chapters[m.id] ? [{ meta: m, data: entry.chapters[m.id] }] : [];
  }

  function getPrimaryPdfMeta(entry) {
    const list = entry.course.chapters || [];
    if (state.activeChapterId !== "ALL") {
      return list.find((m) => m.id === state.activeChapterId && m.pdf_url) || null;
    }
    return list.find((m) => m.pdf_url) || null;
  }

  // ---------- Safe Markdown + KaTeX Renderer ----------
  function renderMarkdown(md) {
    if (!md) return "";
    const placeholders = [];
    const stash = (raw) => {
      const key = `@@MATH_${placeholders.length}@@`;
      placeholders.push(raw);
      return key;
    };

    let src = String(md).replace(/\r\n/g, "\n");
    src = src.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_m, lang, code) =>
      stash(`<pre><code class="lang-${escapeHtml(lang)}">${escapeHtml(code.trimEnd())}</code></pre>`)
    );
    src = src.replace(/\$\$([\s\S]*?)\$\$/g, (m) => stash(escapeHtml(m)));
    src = src.replace(/\\\[([\s\S]*?)\\\]/g, (m) => stash(escapeHtml(m)));
    src = src.replace(/\\\(([\s\S]*?)\\\)/g, (m) => stash(escapeHtml(m)));
    src = src.replace(/\$([^\$\n]+?)\$/g, (m, inner) => {
      if (/^\s|\s$/.test(inner)) return m;
      return stash(escapeHtml(m));
    });

    src = escapeHtml(src);

    const inline = (line) =>
      line
        .replace(/`([^`\n]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\*([^*\n]+)\*/g, "<em>$1</em>");

    const lines = src.split("\n");
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) { i++; continue; }

      if (/^@@MATH_\d+@@$/.test(trimmed)) {
        out.push(`<div class="math-block">${trimmed}</div>`);
        i++;
        continue;
      }

      const hm = trimmed.match(/^(#{1,4})\s+(.*)$/);
      if (hm) {
        out.push(`<h4>${inline(hm[2])}</h4>`);
        i++;
        continue;
      }

      if (trimmed.startsWith("&gt;")) {
        const bq = [];
        while (i < lines.length && lines[i].trim().startsWith("&gt;")) {
          bq.push(inline(lines[i].trim().replace(/^&gt;\s?/, "")));
          i++;
        }
        out.push(`<blockquote>${bq.join("<br/>")}</blockquote>`);
        continue;
      }

      if (trimmed.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
        const parseRow = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim()));
        const headers = parseRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim().includes("|")) {
          rows.push(parseRow(lines[i]));
          i++;
        }
        out.push(
          `<table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr></thead>` +
          `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`
        );
        continue;
      }

      if (/^[-*+]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
          items.push(`<li>${inline(lines[i].trim().replace(/^[-*+]\s+/, ""))}</li>`);
          i++;
        }
        out.push(`<ul>${items.join("")}</ul>`);
        continue;
      }

      if (/^\d+\.\s+/.test(trimmed)) {
        const startNum = parseInt(trimmed.match(/^(\d+)\./)[1], 10);
        const items = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          items.push(`<li>${inline(lines[i].trim().replace(/^\d+\.\s+/, ""))}</li>`);
          i++;
        }
        out.push(`<ol${startNum !== 1 ? ` start="${startNum}"` : ""}>${items.join("")}</ol>`);
        continue;
      }

      const para = [];
      while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s+|[-*+]\s+|\d+\.\s+|&gt;|@@MATH_\d+@@$)/.test(lines[i].trim())) {
        para.push(inline(lines[i]));
        i++;
      }
      out.push(`<p>${para.join("<br/>")}</p>`);
    }

    return out.join("\n").replace(/@@MATH_(\d+)@@/g, (_m, idx) => placeholders[Number(idx)]);
  }

  function applyMath(root) {
    if (!root || typeof window.renderMathInElement !== "function") return;
    try {
      window.renderMathInElement(root, {
        delimiters: [
          { left: "$$", right: "$$", display: true },
          { left: "$", right: "$", display: false },
          { left: "\\[", right: "\\]", display: true },
          { left: "\\(", right: "\\)", display: false },
        ],
        throwOnError: false,
        strict: false,
      });
    } catch (err) {
      console.warn("KaTeX render warning:", err);
    }
  }

  // ---------- Gemini Prompt Builder ----------
  function buildGeminiPrompt(ctx, tpl, customText) {
    const entry = getActiveEntry();
    const course = entry.course;
    const ep = course.exam_profile || {};
    const excludes = (ep.exclude_rules || []).map((r) => r.label || r.reason || r.pattern).filter(Boolean);

    const header = [
      `我正在复习大学课程《${course.name}》（考察模式：${ep.label || ep.mode || "默认"}）。`,
      ep.teacher_hints ? `老师考情/范围说明：${ep.teacher_hints}` : "",
      excludes.length ? `【严格排除约束】${excludes.join("；")}（回答中请不要引入这些不考的内容）。` : "",
      ep.gemini_persona ? `回答风格要求：${ep.gemini_persona}` : "",
    ].filter(Boolean).join("\n");

    const tplInstructions = {
      scratch: "我这门课基础比较薄弱，正在按课件从头学习。请你用最通俗的大白话和生活/物理类比手把手教我下面这个知识点：\n1）先用 2 句话补齐理解它必须知道的前置知识；\n2）每次只讲一小步，不要一次性甩一大堆公式；\n3）讲完当前核心后，出一道超简单的小问题确认我听懂了，等我回复再往下讲。",
      concept: "请用最直观的物理/几何直觉给我讲清楚下面这个知识点，然后给出期末考试最容易出选择题/判断题的 2~3 个易错点。",
      derivation: "请一步一步拆解下面内容的数学推导或关键性质来源，标出每一步用了什么前置结论，并指出哪一步最容易漏符号或搞错条件。",
      mistake: "请不要一上来就直接甩完整答案，先帮我分析破题思路和最常见的踩坑点，再给出规范的满分答题步骤。",
      practice: "请基于下面这个考点或例题，为我现场出 2 道难度贴合期末考试的变式练习题（先只给题目，等我回复后再对答案和讲评）。",
    };

    const body = ctx.type === "kp"
      ? `【当前知识点】${ctx.title}\n【核心摘要】${ctx.item.summary || ""}\n【详细内容】\n${ctx.item.details_md || ""}`
      : `【当前习题】（${ctx.item.source_label || "练习题"}）\n${ctx.item.question_md || ""}`;

    const custom = customText.trim() ? `\n【我的具体疑问/卡壳点】\n${customText.trim()}` : "";
    return `${header}\n\n${tplInstructions[tpl] || tplInstructions.concept}\n\n${body}${custom}`;
  }

  function openGeminiModal(type, item) {
    const entry = getActiveEntry();
    const isFromScratch = entry?.course?.exam_profile?.learning_mode === "from_scratch";
    const defaultTpl = type === "ex" ? "mistake" : (isFromScratch ? "scratch" : "concept");
    state.geminiCtx = {
      type,
      item,
      title: type === "kp" ? item.title : (item.source_label || item.id),
      tpl: defaultTpl,
    };
    $("#geminiModalTitle").textContent = type === "kp" ? `问 Gemini：${item.title}` : `问 Gemini：${item.source_label || "习题"}`;
    $("#geminiCustomInput").value = "";
    $$("#geminiTemplates .chip").forEach((b) => b.classList.toggle("active", b.dataset.tpl === defaultTpl));
    refreshGeminiPrompt();
    $("#geminiModal").classList.remove("hidden");
  }

  function refreshGeminiPrompt() {
    if (!state.geminiCtx) return;
    $("#geminiPromptText").value = buildGeminiPrompt(state.geminiCtx, state.geminiCtx.tpl, $("#geminiCustomInput").value || "");
  }

  async function copyTextSafe(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_err) {}
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch (_err) {}
    ta.remove();
    return ok;
  }

  // ---------- Rendering ----------
  function renderTopControls() {
    const sel = $("#courseSelect");
    sel.innerHTML = state.courses
      .map((c) => `<option value="${escapeHtml(c.course.id)}" ${c.course.id === state.activeCourseId ? "selected" : ""}>${escapeHtml(c.course.name)}</option>`)
      .join("");

    const entry = getActiveEntry();
    if (!entry) return;

    // Top PDF button
    const topPdfBtn = $("#topPdfBtn");
    const pdfMeta = getPrimaryPdfMeta(entry);
    if (pdfMeta) {
      topPdfBtn.href = pdfMeta.pdf_url;
      topPdfBtn.textContent = state.activeChapterId === "ALL" ? "📥 下载手写 PDF" : `📥 下载 ${pdfMeta.title.split("：")[0]} PDF`;
      topPdfBtn.classList.remove("hidden");
    } else {
      topPdfBtn.classList.add("hidden");
    }

    // Starred exercise badge
    let starredExCnt = 0;
    for (const ch of Object.values(entry.chapters || {})) {
      for (const ex of ch.exercises || []) {
        if (isStarred("ex", ex.id)) starredExCnt++;
      }
    }
    const sb = $("#starExBadge");
    sb.textContent = String(starredExCnt);
    sb.classList.toggle("hidden", starredExCnt === 0);

    // Chapter list with direct PDF download links
    const chList = $("#chapterList");
    const totalKps = Object.values(entry.chapters || {}).reduce((s, ch) => s + (ch.knowledge_points?.length || 0), 0);
    const totalExs = Object.values(entry.chapters || {}).reduce((s, ch) => s + (ch.exercises?.length || 0), 0);

    let html = `<div class="chapter-entry ${state.activeChapterId === "ALL" ? "active" : ""}">
      <button type="button" class="chapter-btn" data-ch="ALL">
        <span class="chapter-item-title">全部章节</span>
        <span class="chapter-item-meta">${totalKps} 知识点 · ${totalExs} 题</span>
      </button>
    </div>`;

    for (const m of entry.course.chapters || []) {
      const ch = entry.chapters[m.id];
      const kpCnt = ch?.knowledge_points?.length || 0;
      const exCnt = ch?.exercises?.length || 0;
      html += `<div class="chapter-entry ${state.activeChapterId === m.id ? "active" : ""}">
        <button type="button" class="chapter-btn" data-ch="${escapeHtml(m.id)}">
          <span class="chapter-item-title">${escapeHtml(m.title)}</span>
          <span class="chapter-item-meta">${kpCnt} 知识点 · ${exCnt} 题</span>
        </button>
        ${m.pdf_url ? `<a class="pdf-mini-link" href="${escapeHtml(m.pdf_url)}" target="_blank" rel="noopener">📥 打开/下载手写 PDF</a>` : ""}
      </div>`;
    }
    chList.innerHTML = html;

    $$("#viewNav .nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === state.activeView));

    if (state.generatedAt) {
      $("#bundleMeta").textContent = `内容更新时间：${new Date(state.generatedAt).toLocaleString("zh-CN")}`;
    }
  }

  function renderProfileBanner(entry) {
    const c = entry.course;
    const ep = c.exam_profile || {};
    const excludes = ep.exclude_rules || [];
    const isFromScratch = ep.learning_mode === "from_scratch";
    const el = $("#profileBanner");

    el.innerHTML = `
      <div class="profile-top">
        <h2 class="profile-course-name">${escapeHtml(c.name)}</h2>
        <span class="badge ${isFromScratch ? "badge-scratch" : "badge-profile"}">${isFromScratch ? "🌱 零基础从头学" : "📘 考前系统复习"}</span>
        <span class="badge badge-profile">🎯 ${escapeHtml(ep.label || ep.mode || "默认模式")}</span>
        ${excludes.map((r) => `<span class="badge badge-exclude">🚫 ${escapeHtml(r.label)}</span>`).join("")}
      </div>
      ${ep.teacher_hints ? `<p class="profile-hints">💡 <strong>考情说明：</strong>${escapeHtml(ep.teacher_hints)}</p>` : ""}
      <div class="profile-actions">
        <label class="switch-label">
          <input type="checkbox" id="chkFoldDerivations" ${state.collapseDerivations ? "checked" : ""} />
          <span>默认折叠推导/进阶块</span>
        </label>
        ${(ep.focus || []).slice(0, 4).map((f) => `<span class="badge">重点: ${escapeHtml(f)}</span>`).join("")}
      </div>
    `;
    $("#chkFoldDerivations").addEventListener("change", (e) => {
      state.collapseDerivations = e.target.checked;
      renderView();
    });
  }

  function renderPdfCallout(chapters) {
    if (chapters.length !== 1 || !chapters[0].meta.pdf_url) return "";
    const m = chapters[0].meta;
    return `
      <div class="pdf-banner-bar">
        <div>✍️ <strong>需要手写批注或演算？</strong>下载本章康奈尔点阵 PDF（讲义右侧留白 + 习题演算区 + 末页解析），直接分享到平板手写笔记软件。</div>
        <a class="btn btn-primary btn-sm" href="${escapeHtml(m.pdf_url)}" target="_blank" rel="noopener">📥 打开 / 下载本章 PDF</a>
      </div>
    `;
  }

  function renderExcludedAudit(chapters) {
    const audits = [];
    for (const ch of chapters) {
      for (const a of ch.data.excluded_audit || []) {
        audits.push({ chTitle: ch.meta.title, ...a });
      }
    }
    if (!audits.length) return "";
    return `
      <details class="fold-box audit-box">
        <summary>🧹 本章已自动排除的内容审计（共 ${audits.length} 项）</summary>
        <div class="fold-body">
          <p class="priority-reason">以下课件页面匹配了课程排除规则，未纳入讲义与手写 PDF，保留记录方便核对防漏。</p>
          <div class="audit-list">
            ${audits
              .map(
                (a) => `<div class="audit-item">
                  <strong>${escapeHtml(a.file)}</strong> · 第 ${escapeHtml(a.pages)} 页 — ${escapeHtml(a.reason)}
                  ${a.note ? `<div class="priority-reason">${escapeHtml(a.note)}</div>` : ""}
                </div>`
              )
              .join("")}
          </div>
        </div>
      </details>
    `;
  }

  function renderNotesView(entry, chapters) {
    const allKps = [];
    for (const ch of chapters) {
      for (const kp of ch.data.knowledge_points || []) {
        allKps.push({ kp, chTitle: ch.meta.title });
      }
    }

    const q = state.filters.search.trim().toLowerCase();
    const filtered = allKps.filter(({ kp }) => {
      if (state.filters.tier !== "ALL" && kp.tier !== state.filters.tier) return false;
      if (state.filters.onlyStarredKp && !isStarred("kp", kp.id)) return false;
      if (q) {
        const hay = `${kp.title} ${kp.summary} ${kp.details_md} ${(kp.tags || []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const tierLabel = { S: "S · 必考核心", A: "A · 理解熟悉", B: "B · 折叠拓展" };
    const filterHtml = `
      <div class="filter-bar">
        <div class="chip-group">
          ${["ALL", "S", "A", "B"].map((t) => `<button type="button" class="chip ${state.filters.tier === t ? "active" : ""}" data-filter-tier="${t}">${t === "ALL" ? "全部层级" : tierLabel[t]}</button>`).join("")}
        </div>
        <label class="switch-label">
          <input type="checkbox" id="chkOnlyStarredKp" ${state.filters.onlyStarredKp ? "checked" : ""} />
          <span>仅看标星</span>
        </label>
        <input id="inpSearch" class="search-input" type="search" placeholder="搜索知识点或公式关键词..." value="${escapeHtml(state.filters.search)}" />
      </div>
    `;

    const cardsHtml = filtered.length
      ? `<div class="card-list">${filtered
          .map(({ kp, chTitle }) => {
            const starred = isStarred("kp", kp.id);
            const isB = kp.tier === "B";
            const derivOpen = !state.collapseDerivations && kp.tier === "S";
            const relatedExCount = chapters
              .flatMap((c) => c.data.exercises || [])
              .filter((ex) => (ex.linked_kp_ids || []).includes(kp.id)).length;

            const bodyInner = `
              ${kp.priority_reason ? `<div class="priority-reason">📌 <strong>分层依据：</strong>${escapeHtml(kp.priority_reason)}</div>` : ""}
              ${kp.prereq_md ? `<div class="prereq-box"><div class="prereq-label">🌱 前置铺垫（从头学先看这里）</div><div class="md-body">${renderMarkdown(kp.prereq_md)}</div></div>` : ""}
              <div class="card-summary md-body">${renderMarkdown(kp.summary)}</div>
              <div class="md-body">${renderMarkdown(kp.details_md)}</div>
              ${kp.derivation_md
                ? `<details class="fold-box" ${derivOpen ? "open" : ""}>
                    <summary>🔬 推导 / 进阶细节（可按需展开）</summary>
                    <div class="fold-body md-body">${renderMarkdown(kp.derivation_md)}</div>
                  </details>`
                : ""}
              <div class="card-actions">
                <button type="button" class="star-btn ${starred ? "starred" : ""}" data-toggle-star="kp" data-item-id="${escapeHtml(kp.id)}">${starred ? "★ 已标星重点" : "☆ 标星重点"}</button>
                <div class="action-group">
                  ${relatedExCount ? `<button type="button" class="btn btn-ghost btn-sm" data-jump-kp-ex="${escapeHtml(kp.id)}">关联习题 (${relatedExCount})</button>` : ""}
                  <button type="button" class="btn btn-secondary btn-sm" data-ask-gemini="kp" data-item-id="${escapeHtml(kp.id)}">问 Gemini</button>
                </div>
              </div>
            `;

            return `<article class="card tier-${kp.tier.toLowerCase()}" id="card-${escapeHtml(kp.id)}">
              <div class="card-header">
                <div class="card-title-wrap">
                  <div class="card-badges">
                    <span class="tier-badge ${escapeHtml(kp.tier)}">${escapeHtml(tierLabel[kp.tier] || kp.tier)}</span>
                    ${(kp.tags || []).map((tg) => `<span class="badge">${escapeHtml(tg)}</span>`).join("")}
                    ${kp.source_ref ? `<span class="badge">📄 ${escapeHtml(kp.source_ref)}</span>` : ""}
                  </div>
                  <h3 class="card-title">${escapeHtml(kp.title)}</h3>
                </div>
                <span class="badge">${escapeHtml(chTitle.split("：")[0])}</span>
              </div>
              ${isB && state.filters.tier !== "B"
                ? `<details class="fold-box"><summary>展开拓展内容（B 级默认折叠，考前优先攻克 S/A 级）</summary><div class="fold-body">${bodyInner}</div></details>`
                : bodyInner}
            </article>`;
          })
          .join("")}</div>`
      : `<div class="empty-state">当前筛选条件下没有匹配的知识点。</div>`;

    return renderPdfCallout(chapters) + filterHtml + cardsHtml + renderExcludedAudit(chapters);
  }

  function renderExercisesView(entry, chapters) {
    const kpMap = new Map();
    const allEx = [];
    for (const ch of chapters) {
      for (const kp of ch.data.knowledge_points || []) kpMap.set(kp.id, kp);
      for (const ex of ch.data.exercises || []) allEx.push({ ex, chTitle: ch.meta.title });
    }

    const q = state.filters.search.trim().toLowerCase();
    const filtered = allEx.filter(({ ex }) => {
      if (state.filters.exSource !== "ALL" && ex.source_type !== state.filters.exSource) return false;
      if (state.filters.exRelevance !== "ALL" && ex.relevance !== state.filters.exRelevance) return false;
      if (state.filters.exKpId !== "ALL" && !(ex.linked_kp_ids || []).includes(state.filters.exKpId)) return false;
      if (state.filters.exOnlyStarred && !isStarred("ex", ex.id)) return false;
      if (q) {
        const hay = `${ex.source_label} ${ex.question_md} ${ex.solution_md}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const srcLabels = { slide_example: "课件例题", textbook: "课本习题", non_textbook: "非课本习题" };
    const relLabels = {
      core_match: { text: "贴合课件", cls: "badge-success" },
      suspected_exam: { text: "疑似重点", cls: "badge-exclude" },
      extended: { text: "拓展偏难", cls: "badge-warn" },
    };

    const filterHtml = `
      <div class="filter-bar">
        <select id="selExSource" class="filter-select">
          <option value="ALL" ${state.filters.exSource === "ALL" ? "selected" : ""}>全部来源</option>
          <option value="slide_example" ${state.filters.exSource === "slide_example" ? "selected" : ""}>课件例题</option>
          <option value="textbook" ${state.filters.exSource === "textbook" ? "selected" : ""}>课本习题</option>
          <option value="non_textbook" ${state.filters.exSource === "non_textbook" ? "selected" : ""}>非课本习题</option>
        </select>
        <select id="selExRel" class="filter-select">
          <option value="ALL" ${state.filters.exRelevance === "ALL" ? "selected" : ""}>全部匹配度</option>
          <option value="core_match" ${state.filters.exRelevance === "core_match" ? "selected" : ""}>贴合课件</option>
          <option value="suspected_exam" ${state.filters.exRelevance === "suspected_exam" ? "selected" : ""}>疑似重点</option>
          <option value="extended" ${state.filters.exRelevance === "extended" ? "selected" : ""}>拓展偏难</option>
        </select>
        <label class="switch-label">
          <input type="checkbox" id="chkOnlyStarredEx" ${state.filters.exOnlyStarred ? "checked" : ""} />
          <span>仅看错题/标星</span>
        </label>
        ${state.filters.exKpId !== "ALL"
          ? `<button type="button" class="chip active" id="btnClearKpFilter">考点: ${escapeHtml(kpMap.get(state.filters.exKpId)?.title || state.filters.exKpId)} ✕</button>`
          : ""}
        <input id="inpSearch" class="search-input" type="search" placeholder="搜索题目关键词..." value="${escapeHtml(state.filters.search)}" />
      </div>
    `;

    const cardsHtml = filtered.length
      ? `<div class="card-list">${filtered
          .map(({ ex, chTitle }) => {
            const starred = isStarred("ex", ex.id);
            const rel = relLabels[ex.relevance] || { text: ex.relevance || "未标", cls: "" };
            return `<article class="card" id="ex-${escapeHtml(ex.id)}">
              <div class="card-header">
                <div class="card-title-wrap">
                  <div class="card-badges">
                    <span class="badge badge-profile">${escapeHtml(srcLabels[ex.source_type] || ex.source_type)}</span>
                    <span class="badge ${rel.cls}">${escapeHtml(rel.text)}</span>
                  </div>
                  <h3 class="card-title">${escapeHtml(ex.source_label || ex.id)}</h3>
                </div>
                <span class="badge">${escapeHtml(chTitle.split("：")[0])}</span>
              </div>

              <div class="md-body">${renderMarkdown(ex.question_md)}</div>

              ${(ex.linked_kp_ids || []).length
                ? `<div class="priority-reason">关联考点：${ex.linked_kp_ids
                    .map((kid) => {
                      const k = kpMap.get(kid);
                      return k ? `<button type="button" class="link-btn" data-jump-kp="${escapeHtml(kid)}">${escapeHtml(k.title)}</button>` : escapeHtml(kid);
                    })
                    .join(" · ")}</div>`
                : ""}

              ${ex.hint_md
                ? `<details class="fold-box"><summary>💡 查看解题提示</summary><div class="fold-body md-body">${renderMarkdown(ex.hint_md)}</div></details>`
                : ""}

              <details class="fold-box">
                <summary>📝 展开完整参考解析（默认折叠防剧透）</summary>
                <div class="fold-body md-body">${renderMarkdown(ex.solution_md)}</div>
              </details>

              <div class="card-actions">
                <button type="button" class="star-btn ${starred ? "starred" : ""}" data-toggle-star="ex" data-item-id="${escapeHtml(ex.id)}">${starred ? "★ 已收藏错题" : "☆ 收藏错题"}</button>
                <button type="button" class="btn btn-secondary btn-sm" data-ask-gemini="ex" data-item-id="${escapeHtml(ex.id)}">问 Gemini</button>
              </div>
            </article>`;
          })
          .join("")}</div>`
      : `<div class="empty-state">当前筛选条件下没有习题。${state.filters.exOnlyStarred ? "你还没有标星任何错题。" : ""}</div>`;

    return renderPdfCallout(chapters) + filterHtml + cardsHtml;
  }

  function renderCheatSheetView(entry, chapters) {
    const formulas = [];
    const sSummaries = [];
    for (const ch of chapters) {
      for (const kp of ch.data.knowledge_points || []) {
        if (kp.tier === "S") {
          sSummaries.push({ title: kp.title, id: kp.id, summary: kp.summary });
        }
        for (const f of kp.key_formulas || []) {
          formulas.push({ kpTitle: kp.title, kpId: kp.id, tier: kp.tier, ...f });
        }
      }
    }

    return `
      <div class="card" style="margin-bottom:14px;">
        <div class="card-header">
          <h3 class="card-title">⚡ 考前核心公式速查表（${formulas.length} 条）</h3>
          <button type="button" class="btn btn-secondary btn-sm" onclick="window.print()">打印 / 导出 PDF</button>
        </div>
        <div class="formula-grid">
          ${formulas
            .map(
              (f) => `<div class="formula-card">
                <div class="card-badges">
                  <span class="tier-badge ${escapeHtml(f.tier)}">${escapeHtml(f.tier)}</span>
                  <span class="badge">${escapeHtml(f.label || f.kpTitle)}</span>
                </div>
                <div class="md-body">${renderMarkdown(f.latex_md || f.formula || "")}</div>
                ${f.note ? `<div class="priority-reason">${escapeHtml(f.note)}</div>` : ""}
              </div>`
            )
            .join("")}
        </div>
      </div>

      <div class="card">
        <h3 class="card-title" style="margin-bottom:10px;">🎯 S 级必考核心结论一览（${sSummaries.length} 项）</h3>
        <div class="card-list">
          ${sSummaries
            .map(
              (s) => `<div class="formula-card">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                  <h4>${escapeHtml(s.title)}</h4>
                  <button type="button" class="link-btn" data-jump-kp="${escapeHtml(s.id)}">查看详情</button>
                </div>
                <div class="md-body">${renderMarkdown(s.summary)}</div>
              </div>`
            )
            .join("")}
        </div>
      </div>
    `;
  }

  function renderView() {
    const entry = getActiveEntry();
    const container = $("#viewContainer");
    if (!entry) {
      container.innerHTML = `<div class="empty-state">还没有导入任何课程。</div>`;
      return;
    }
    renderTopControls();
    renderProfileBanner(entry);

    const chapters = getSelectedChapters(entry);
    if (!chapters.length) {
      const folder = (entry.course.source_paths?.slides || "").replace(/^\.\.\//, "");
      const modeText = entry.course.exam_profile?.learning_mode === "from_scratch" ? "零基础按课件从头学" : "考前系统复习";
      container.innerHTML = `<div class="empty-state">
        <h3 style="margin:0 0 8px;">《${escapeHtml(entry.course.name)}》已建好课程档案（${modeText}）</h3>
        <p style="margin:0;">目前尚未导入章节内容。把课件 PDF 放进工作区的 <code>${escapeHtml(folder || entry.course.name)}/</code> 文件夹后，在 Antigravity 中告诉我「帮我导入《${escapeHtml(entry.course.name)}》第 1 章」即可一键生成导学讲义与康奈尔手写 PDF。</p>
      </div>`;
      return;
    }

    let html = "";
    if (state.activeView === "notes") html = renderNotesView(entry, chapters);
    else if (state.activeView === "exercises") html = renderExercisesView(entry, chapters);
    else if (state.activeView === "cheatsheet") html = renderCheatSheetView(entry, chapters);

    container.innerHTML = html;
    applyMath(container);
    bindViewEvents(entry);
  }

  function findItemById(entry, type, id) {
    for (const ch of Object.values(entry.chapters || {})) {
      const list = type === "kp" ? ch.knowledge_points : ch.exercises;
      const found = (list || []).find((x) => x.id === id);
      if (found) return found;
    }
    return null;
  }

  function jumpToKp(kpId) {
    state.activeView = "notes";
    state.filters.tier = "ALL";
    state.filters.onlyStarredKp = false;
    state.filters.search = "";
    renderView();
    setTimeout(() => {
      const el = document.getElementById(`card-${kpId}`);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
        const inner = el.querySelector(":scope > details.fold-box");
        if (inner) inner.open = true;
      }
    }, 60);
  }

  function bindViewEvents(entry) {
    const container = $("#viewContainer");

    $$("[data-filter-tier]", container).forEach((btn) =>
      btn.addEventListener("click", () => {
        state.filters.tier = btn.dataset.filterTier;
        renderView();
      })
    );

    $("#chkOnlyStarredKp")?.addEventListener("change", (e) => {
      state.filters.onlyStarredKp = e.target.checked;
      renderView();
    });
    $("#selExSource")?.addEventListener("change", (e) => {
      state.filters.exSource = e.target.value;
      renderView();
    });
    $("#selExRel")?.addEventListener("change", (e) => {
      state.filters.exRelevance = e.target.value;
      renderView();
    });
    $("#chkOnlyStarredEx")?.addEventListener("change", (e) => {
      state.filters.exOnlyStarred = e.target.checked;
      renderView();
    });
    $("#btnClearKpFilter")?.addEventListener("click", () => {
      state.filters.exKpId = "ALL";
      renderView();
    });

    const searchInp = $("#inpSearch");
    if (searchInp) {
      let t;
      searchInp.addEventListener("input", () => {
        clearTimeout(t);
        const val = searchInp.value;
        const pos = searchInp.selectionStart;
        t = setTimeout(() => {
          state.filters.search = val;
          renderView();
          const next = $("#inpSearch");
          if (next) {
            next.focus();
            try { next.setSelectionRange(pos, pos); } catch (_e) {}
          }
        }, 220);
      });
    }

    $$("[data-toggle-star]", container).forEach((btn) =>
      btn.addEventListener("click", () => {
        toggleStar(btn.dataset.toggleStar, btn.dataset.itemId);
        renderView();
      })
    );

    $$("[data-ask-gemini]", container).forEach((btn) =>
      btn.addEventListener("click", () => {
        const type = btn.dataset.askGemini;
        const item = findItemById(entry, type, btn.dataset.itemId);
        if (item) openGeminiModal(type, item);
      })
    );

    $$("[data-jump-kp]", container).forEach((btn) =>
      btn.addEventListener("click", () => jumpToKp(btn.dataset.jumpKp))
    );
    $$("[data-jump-kp-ex]", container).forEach((btn) =>
      btn.addEventListener("click", () => {
        state.filters.exKpId = btn.dataset.jumpKpEx;
        state.activeView = "exercises";
        renderView();
      })
    );
  }

  function bindGlobalEvents() {
    $("#btnToggleSidebar").addEventListener("click", () => {
      if (window.innerWidth <= 960) document.body.classList.toggle("sidebar-open");
      else document.body.classList.toggle("sidebar-collapsed");
    });
    $("#sidebarBackdrop").addEventListener("click", () => document.body.classList.remove("sidebar-open"));

    const savedTheme = localStorage.getItem(THEME_KEY) || "light";
    document.documentElement.setAttribute("data-theme", savedTheme);
    $("#btnTheme").addEventListener("click", () => {
      const cur = document.documentElement.getAttribute("data-theme");
      const nxt = cur === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", nxt);
      localStorage.setItem(THEME_KEY, nxt);
    });

    $("#courseSelect").addEventListener("change", (e) => {
      state.activeCourseId = e.target.value;
      state.activeChapterId = "ALL";
      state.filters.exKpId = "ALL";
      const entry = getActiveEntry();
      state.collapseDerivations = entry?.course?.exam_profile?.mode === "conceptual";
      renderView();
    });

    $$("#viewNav .nav-item").forEach((btn) =>
      btn.addEventListener("click", () => {
        state.activeView = btn.dataset.view;
        document.body.classList.remove("sidebar-open");
        renderView();
      })
    );

    $("#chapterList").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-ch]");
      if (!btn) return;
      state.activeChapterId = btn.dataset.ch;
      document.body.classList.remove("sidebar-open");
      renderView();
    });

    $$("[data-close-modal]").forEach((el) =>
      el.addEventListener("click", () => $("#geminiModal").classList.add("hidden"))
    );
    $$("#geminiTemplates .chip").forEach((btn) =>
      btn.addEventListener("click", () => {
        if (!state.geminiCtx) return;
        state.geminiCtx.tpl = btn.dataset.tpl;
        $$("#geminiTemplates .chip").forEach((b) => b.classList.toggle("active", b === btn));
        refreshGeminiPrompt();
      })
    );
    $("#geminiCustomInput").addEventListener("input", refreshGeminiPrompt);
    $("#btnCopyPrompt").addEventListener("click", async () => {
      const ok = await copyTextSafe($("#geminiPromptText").value);
      toast(ok ? "已复制！切到 Gemini 网页端直接粘贴即可" : "自动复制受限，请手动全选文本框复制");
    });
  }

  async function init() {
    loadStars();
    bindGlobalEvents();

    try {
      const res = await fetch("./data.json", { cache: "no-cache" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.generatedAt = data.generated_at;
      state.courses = data.courses || [];
      state.activeCourseId = state.courses[0]?.course?.id || null;
      const entry = getActiveEntry();
      state.collapseDerivations = entry?.course?.exam_profile?.mode === "conceptual";
      renderView();
    } catch (err) {
      $("#viewContainer").innerHTML = `<div class="empty-state">加载 data.json 失败：${escapeHtml(err.message)}</div>`;
    }
  }

  init();
})();
