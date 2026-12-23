(() => {
  "use strict";

  const STARS_KEY = "exam_review_stars_v2";
  const THEME_KEY = "exam_review_theme_v1";

  const state = {
    generatedAt: null,
    publishedLabel: null,
    publishedFull: null,
    publishedTag: null,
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
    navStack: [],
    scrollMemory: {},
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
  function resolveWebAssetSrc(rawSrc, courseId) {
    let clean = String(rawSrc || "").trim().replace(/\\/g, "/");
    clean = clean.replace(/^(?:\.\.?\/)+/, "");
    if (clean.startsWith("assets/")) {
      const cid = courseId || state.activeCourseId || "";
      const rel = clean.slice("assets/".length);
      const base = `./assets/${encodeURIComponent(cid)}/${rel}`;
      return state.publishedTag ? `${base}?v=${encodeURIComponent(state.publishedTag)}` : base;
    }
    return rawSrc;
  }

  function buildWebFigureHtml(alt, rawSrc, courseId) {
    const resolved = resolveWebAssetSrc(rawSrc, courseId);
    const safeAlt = escapeHtml(alt || "");
    const safeSrc = escapeHtml(resolved);
    const cap = alt ? `<figcaption>${safeAlt}</figcaption>` : "";
    return `<figure class="md-figure"><img src="${safeSrc}" alt="${safeAlt}" loading="lazy" class="zoomable-fig" data-zoom-src="${safeSrc}" data-zoom-caption="${safeAlt}" />${cap}</figure>`;
  }

  function renderMarkdown(md, courseId) {
    if (!md) return "";
    const cid = courseId || state.activeCourseId || "";
    const placeholders = [];
    const figPlaceholders = [];
    const stash = (raw) => {
      const key = `@@MATH_${placeholders.length}@@`;
      placeholders.push(raw);
      return key;
    };
    const stashFig = (html) => {
      const key = `@@FIG_${figPlaceholders.length}@@`;
      figPlaceholders.push(html);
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

    // Extract standalone image lines and group consecutive 2+ images into a 2-column grid
    const rawLines = src.split("\n");
    const figRe = /^!\[([^\]]*)\]\(([^)\s]+)\)$/;
    const mergedLines = [];
    let rIdx = 0;
    while (rIdx < rawLines.length) {
      const m = rawLines[rIdx].trim().match(figRe);
      if (!m) {
        mergedLines.push(rawLines[rIdx]);
        rIdx++;
        continue;
      }
      const group = [];
      while (rIdx < rawLines.length) {
        const gm = rawLines[rIdx].trim().match(figRe);
        if (!gm) break;
        group.push(buildWebFigureHtml(gm[1], gm[2], cid));
        rIdx++;
      }
      if (group.length === 1) {
        mergedLines.push(stashFig(group[0]));
      } else {
        mergedLines.push(stashFig(`<div class="fig-grid">${group.join("")}</div>`));
      }
    }
    src = mergedLines.join("\n");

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

      if (/^@@FIG_\d+@@$/.test(trimmed)) {
        out.push(trimmed);
        i++;
        continue;
      }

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
      while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s+|[-*+]\s+|\d+\.\s+|&gt;|@@MATH_\d+@@$|@@FIG_\d+@@$)/.test(lines[i].trim())) {
        para.push(inline(lines[i]));
        i++;
      }
      out.push(`<p>${para.join("<br/>")}</p>`);
    }

    return out
      .join("\n")
      .replace(/@@FIG_(\d+)@@/g, (_m, idx) => figPlaceholders[Number(idx)])
      .replace(/@@MATH_(\d+)@@/g, (_m, idx) => placeholders[Number(idx)]);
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
  function isCalcOnlyCourse(course) {
    const ep = course?.exam_profile || {};
    const hay = `${ep.teacher_hints || ""} ${ep.gemini_persona || ""}`;
    return /没有选择填空|无选择填空|只考计算大题|七道计算大题/.test(hay);
  }

  function buildCourseContextLines(course) {
    const ep = course.exam_profile || {};
    const learnMode = ep.learning_mode === "from_scratch" ? "零基础按课件从头学" : "考前系统复习";
    const excludes = (ep.exclude_rules || []).map((r) => r.label || r.reason).filter(Boolean);
    const deemphasize = (ep.deemphasize || []).filter(Boolean);
    const excludeSummary = [...excludes, ...deemphasize].filter(Boolean);

    return [
      `我正在复习大学课程《${course.name}》（学习阶段：${learnMode}；考察模式：${ep.label || ep.mode || "默认"}）。`,
      ep.teacher_hints ? `考情说明：${ep.teacher_hints}` : "",
      excludeSummary.length ? `【不考/排除范围】${excludeSummary.join("；")}（回答中不要引入这些内容）。` : "",
      ep.gemini_persona ? `回答风格要求：${ep.gemini_persona}` : "",
    ].filter(Boolean);
  }

  function getTemplateInstruction(course, tpl, isScreenshot) {
    const calcOnly = isCalcOnlyCourse(course);
    const targetRef = isScreenshot ? "截图里的" : "下面这个";
    const conceptTail = calcOnly
      ? "然后给出期末计算大题中最容易出错的 2~3 个关键条件或易错点。"
      : "然后给出期末考试最容易考察的 2~3 个易错点。";

    const screenshotTpls = {
      scratch: "我这门课基础比较薄弱，正在按课件从头学习。请你用最通俗的大白话和生活/物理类比，手把手教我截图里的内容：\n1）先用 2 句话补齐理解它必须知道的前置知识；\n2）每次只讲一小步，不要一次性甩一大堆公式；\n3）讲完当前核心后，出一道超简单的小问题确认我听懂了，等我回复再往下讲。",
      concept: `请用最直观的物理/几何直觉给我讲清楚${targetRef}知识点，${conceptTail}`,
      derivation: `请一步一步拆解${targetRef}公式推导、例题演算或解析跳步，标出每一步用了什么前置结论，并指出哪一步最容易漏符号或搞错条件。`,
      mistake: "请先看清截图里的题目和我可能写下的手写演算过程：不要一上来直接甩完整答案，先指出我的思路或哪一步开始出错/卡壳，再给出清晰的破题思路与规范答题步骤。",
      practice: `请基于${targetRef}考点或例题，按本课期末真实题型为我出 1~2 道难度贴合的变式练习题（先只给题目，等我回复后再对答案和讲评）。`,
    };

    const textTpls = {
      scratch: "我这门课基础比较薄弱，正在按课件从头学习。请你用最通俗的大白话和生活/物理类比手把手教我下面这个知识点：\n1）先用 2 句话补齐理解它必须知道的前置知识；\n2）每次只讲一小步，不要一次性甩一大堆公式；\n3）讲完当前核心后，出一道超简单的小问题确认我听懂了，等我回复再往下讲。",
      concept: `请用最直观的物理/几何直觉给我讲清楚下面这个知识点，${conceptTail}`,
      derivation: "请一步一步拆解下面内容的数学推导或关键性质来源，标出每一步用了什么前置结论，并指出哪一步最容易漏符号或搞错条件。",
      mistake: "请不要一上来就直接甩完整答案，先帮我分析破题思路和最常见的踩坑点，再给出规范的完整答题步骤。",
      practice: "请基于下面这个考点或例题，按本课期末真实题型为我现场出 1~2 道难度贴合的变式练习题（先只给题目，等我回复后再对答案和讲评）。",
    };

    const map = isScreenshot ? screenshotTpls : textTpls;
    return map[tpl] || map.concept;
  }

  function buildScreenshotPrompt(course, tpl, customText) {
    const header = buildCourseContextLines(course).join("\n");
    const visionRule = "我将上传平板复习 PDF 的局部截图（可能包含我用触控笔做的圈画、批注或手写演算过程）。请直接看图理解内容，不要让我手动重打题目或公式；如果图中有我的手写痕迹或圈出的疑问点，请优先针对我写错或卡壳的地方讲解。";
    const instruction = getTemplateInstruction(course, tpl, true);
    const custom = customText.trim() ? `\n\n【我的具体疑问/卡壳点】\n${customText.trim()}` : "";
    return `${header}\n\n${visionRule}\n\n${instruction}${custom}`;
  }

  function buildGemInstructions(course) {
    const ep = course.exam_profile || {};
    const learnMode = ep.learning_mode === "from_scratch" ? "零基础按课件从头学" : "考前系统复习";
    const focusList = (ep.focus || []).filter(Boolean);
    const excludes = (ep.exclude_rules || []).map((r) => r.label || r.reason).filter(Boolean);
    const deemphasize = (ep.deemphasize || []).filter(Boolean);
    const allExcludes = [...excludes, ...deemphasize].filter(Boolean);

    const profileBlock = [
      `你是我复习大学课程《${course.name}》的专属一对一助教。`,
      `- 学习阶段：${learnMode}`,
      `- 考察模式：${ep.label || ep.mode || "默认"}`,
      ep.teacher_hints ? `- 考情说明：${ep.teacher_hints}` : "",
      focusList.length ? `- 重点范围：${focusList.join("；")}` : "",
      allExcludes.length ? `- 严格排除（不要主动讲解、出题或引入）：${allExcludes.join("；")}` : "",
      ep.gemini_persona ? `- 回答风格：${ep.gemini_persona}` : "",
    ].filter(Boolean).join("\n");

    return `【角色与课程档案】
${profileBlock}

【平板 PDF 截图与手写交互约定】
- 我通常在平板上阅读复习 PDF，会直接发送局部 PDF 截图给你（图中可能包含我用触控笔做的圈画、问号、划线批注或手写演算草稿）。
- 请直接看图识别题目、公式、表格、曲线和我的手写笔迹，绝对不要要求我手动重打题目或公式。
- 如果图中字迹模糊或关键条件被截掉，请先简洁指出你看不清的具体位置，并请我补拍/说明。

【纯发图不打字时的自动判断规则】
如果我只发了截图、没有附带任何文字说明，请自动识别图片类型并采用最佳方式回复：
1. 讲义概念/公式截图：用直观的物理/几何直觉讲清核心含义，标出使用条件与最容易错的地方（若有圈画处优先解释）。
2. 空白习题截图：先给出破题思路与关键公式，不要一上来把完整解答全部剧透，引导我先想第一步（如果我明确说要答案再给全解）。
3. 带手写演算/做题痕迹的习题截图：逐行核对我的手写过程，先肯定写对的部分，再精准指出第一个出错或卡壳的步骤与原因，最后给出规范的完整修正步骤。
4. 参考解析截图：重点解释解析里“跳步”或最反直觉的变换，说明每一步用了什么前置结论。

【平板单字快捷口令】
当我发图同时只附带一个字时，按以下专项模式回复：
- 「讲」：用零基础大白话和生活/物理类比手把手教我，每次只讲一小步，讲完附 1 道极简确认小问题等我回复再继续。
- 「改」：逐行批改图中的手写演算/作答，指出出错位置和原因，并给出规范修正步骤。
- 「推」：一步一步拆解图中的公式推导或解析跳步，标明每步用到的前置结论与易漏符号/条件。
- 「题」：按本课期末真实题型，基于截图考点出 1~2 道贴合难度的变式练习题（先只给题目，等我回复再讲评）。

【回答格式与硬性约束】
- 数学公式使用标准 LaTeX 格式，排版清晰、适合平板竖屏/分屏阅读，避免冗长客套。
- 严格遵守【课程档案】中的考情题型与排除范围约束，不要引入不考内容。

请记住以上全部规则，现在先简短回复：「《${course.name}》助教已就绪，请直接发 PDF 截图（不打字自动识别，或附单字：讲/改/推/题）」，等我发送截图后再开始讲解。`;
  }

  function buildTextPrompt(ctx, tpl, customText) {
    const course = getActiveEntry().course;
    const header = buildCourseContextLines(course).join("\n");
    const instruction = getTemplateInstruction(course, tpl, false);
    const body = ctx.type === "kp"
      ? `【当前知识点】${ctx.title}\n【核心摘要】${ctx.item.summary || ""}\n【详细内容】\n${ctx.item.details_md || ""}`
      : `【当前习题】\n${ctx.item.question_md || ""}`;
    const custom = customText.trim() ? `\n\n【我的具体疑问/卡壳点】\n${customText.trim()}` : "";
    return `${header}\n\n${instruction}\n\n${body}${custom}`;
  }

  function buildGeminiPrompt(ctx, tpl, customText) {
    const course = getActiveEntry().course;
    if (ctx.mode === "gem") return buildGemInstructions(course);
    if (ctx.mode === "screenshot") return buildScreenshotPrompt(course, tpl, customText);
    return buildTextPrompt(ctx, tpl, customText);
  }

  function syncGeminiModalUI() {
    if (!state.geminiCtx) return;
    const entry = getActiveEntry();
    const courseName = entry?.course?.name || "";
    const mode = state.geminiCtx.mode;
    const hasItem = state.geminiCtx.type !== "global";

    $$("#geminiModeTabs .mode-tab").forEach((b) => {
      if (b.dataset.mode === "text") b.classList.toggle("hidden", !hasItem);
      b.classList.toggle("active", b.dataset.mode === mode);
    });

    $("#geminiGemGuide").classList.toggle("hidden", mode !== "gem");
    $("#geminiTemplates").classList.toggle("hidden", mode === "gem");
    $("#geminiCustomWrap").classList.toggle("hidden", mode === "gem");

    $$("#geminiTemplates .chip").forEach((b) => b.classList.toggle("active", b.dataset.tpl === state.geminiCtx.tpl));

    const titleEl = $("#geminiModalTitle");
    const subEl = $("#geminiModalSubtitle");
    const labelEl = $("#geminiPromptLabel");
    const taEl = $("#geminiPromptText");
    const copyBtn = $("#btnCopyPrompt");

    if (mode === "gem") {
      titleEl.textContent = `课程开场设定：${courseName}`;
      subEl.textContent = "在 Gemini 新建对话发一次并置顶，以后平板上直接丢 PDF 截图就能问";
      labelEl.textContent = "作为新对话的第一条消息发给 Gemini";
      taEl.rows = 12;
      copyBtn.textContent = "一键复制开场设定";
    } else if (mode === "screenshot") {
      titleEl.textContent = hasItem ? `截图问 Gemini：${state.geminiCtx.title}` : `截图问 Gemini：${courseName}`;
      subEl.textContent = "纯看图精简版（不含文件路径或大段摘抄），复制后配合 PDF 截图一起发";
      labelEl.textContent = "即将复制的配图提问包（发送时附上截图）";
      taEl.rows = 9;
      copyBtn.textContent = "一键复制配图 Prompt";
    } else {
      titleEl.textContent = `问 Gemini：${state.geminiCtx.title}`;
      subEl.textContent = "带上当前卡片文字与课程考情，适合不方便截图时直接文字提问";
      labelEl.textContent = "即将复制的完整提问包";
      taEl.rows = 9;
      copyBtn.textContent = "一键复制 Prompt";
    }

    refreshGeminiPrompt();
  }

  function openGlobalGeminiModal(defaultMode = "screenshot") {
    const entry = getActiveEntry();
    if (!entry) {
      toast("课程数据仍在加载中，请稍后再点");
      return;
    }
    const isFromScratch = entry?.course?.exam_profile?.learning_mode === "from_scratch";
    state.geminiCtx = {
      mode: defaultMode,
      type: "global",
      item: null,
      title: "",
      tpl: isFromScratch ? "scratch" : "mistake",
    };
    $("#geminiCustomInput").value = "";
    syncGeminiModalUI();
    $("#geminiModal").classList.remove("hidden");
  }

  function openGeminiModal(type, item) {
    const entry = getActiveEntry();
    const isFromScratch = entry?.course?.exam_profile?.learning_mode === "from_scratch";
    const defaultTpl = type === "ex" ? "mistake" : (isFromScratch ? "scratch" : "concept");
    state.geminiCtx = {
      mode: "text",
      type,
      item,
      title: type === "kp" ? item.title : (item.source_label || item.id),
      tpl: defaultTpl,
    };
    $("#geminiCustomInput").value = "";
    syncGeminiModalUI();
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

    let verLabel = state.publishedLabel || "";
    let verFull = state.publishedFull || "";
    if ((!verLabel || !verFull) && state.generatedAt) {
      const dt = new Date(state.generatedAt);
      if (!Number.isNaN(dt.getTime())) {
        const p2 = (n) => String(n).padStart(2, "0");
        if (!verLabel) verLabel = `${p2(dt.getMonth() + 1)}-${p2(dt.getDate())} ${p2(dt.getHours())}:${p2(dt.getMinutes())}`;
        if (!verFull) verFull = dt.toLocaleString("zh-CN");
      }
    }
    const verBadge = $("#versionBadge");
    if (verBadge && verLabel) {
      verBadge.textContent = `更新 ${verLabel}`;
      verBadge.title = `发布版本：${verFull || verLabel}（点击查看详情）`;
      verBadge.classList.remove("hidden");
    }
    if (verFull) {
      $("#bundleMeta").textContent = `发布版本：${verFull}`;
    } else if (state.generatedAt) {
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

            const cid = entry.course.id;
            const bodyInner = `
              ${kp.priority_reason ? `<div class="priority-reason">📌 <strong>分层依据：</strong>${escapeHtml(kp.priority_reason)}</div>` : ""}
              ${kp.prereq_md ? `<div class="prereq-box"><div class="prereq-label">🌱 前置铺垫（从头学先看这里）</div><div class="md-body">${renderMarkdown(kp.prereq_md, cid)}</div></div>` : ""}
              <div class="card-summary md-body">${renderMarkdown(kp.summary, cid)}</div>
              <div class="md-body">${renderMarkdown(kp.details_md, cid)}</div>
              ${kp.derivation_md
                ? `<details class="fold-box" ${derivOpen ? "open" : ""}>
                    <summary>🔬 推导 / 进阶细节（可按需展开）</summary>
                    <div class="fold-body md-body">${renderMarkdown(kp.derivation_md, cid)}</div>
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

              <div class="md-body">${renderMarkdown(ex.question_md, entry.course.id)}</div>

              ${(ex.linked_kp_ids || []).length
                ? `<div class="priority-reason">关联考点：${ex.linked_kp_ids
                    .map((kid) => {
                      const k = kpMap.get(kid);
                      return k ? `<button type="button" class="link-btn" data-jump-kp="${escapeHtml(kid)}">${escapeHtml(k.title)}</button>` : escapeHtml(kid);
                    })
                    .join(" · ")}</div>`
                : ""}

              ${ex.hint_md
                ? `<details class="fold-box"><summary>💡 查看解题提示</summary><div class="fold-body md-body">${renderMarkdown(ex.hint_md, entry.course.id)}</div></details>`
                : ""}

              <details class="fold-box">
                <summary>📝 展开完整参考解析（默认折叠防剧透）</summary>
                <div class="fold-body md-body">${renderMarkdown(ex.solution_md, entry.course.id)}</div>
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
                <div class="md-body">${renderMarkdown(f.latex_md || f.formula || "", entry.course.id)}</div>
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
                <div class="md-body">${renderMarkdown(s.summary, entry.course.id)}</div>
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

    container.innerHTML = renderJumpBackBar() + html;
    applyMath(container);
    bindViewEvents(entry);
  }

  function scrollKey(courseId = state.activeCourseId, chapterId = state.activeChapterId, view = state.activeView) {
    return `${courseId || ""}::${chapterId || ""}::${view || ""}`;
  }

  function saveCurrentScroll() {
    state.scrollMemory[scrollKey()] = window.scrollY || window.pageYOffset || 0;
  }

  function truncateLabel(text, max = 26) {
    const s = String(text || "").trim();
    return s.length > max ? `${s.slice(0, max)}…` : s;
  }

  function highlightCard(el) {
    if (!el) return;
    el.classList.remove("card-jump-highlight");
    void el.offsetWidth;
    el.classList.add("card-jump-highlight");
    clearTimeout(el._jumpHighlightTimer);
    el._jumpHighlightTimer = setTimeout(() => el.classList.remove("card-jump-highlight"), 1900);
  }

  function scrollToAnchorOrY(anchorId, fallbackY = 0) {
    requestAnimationFrame(() => {
      setTimeout(() => {
        if (anchorId) {
          const el = document.getElementById(anchorId);
          if (el) {
            const inner = el.querySelector(":scope > details.fold-box");
            if (inner) inner.open = true;
            el.scrollIntoView({ behavior: "smooth", block: "start" });
            highlightCard(el);
            return;
          }
        }
        window.scrollTo({ top: fallbackY || 0, behavior: "instant" });
      }, 60);
    });
  }

  function pushJumpSnapshot({ anchorId, label }) {
    saveCurrentScroll();
    const snap = {
      courseId: state.activeCourseId,
      chapterId: state.activeChapterId,
      view: state.activeView,
      filters: { ...state.filters },
      scrollY: window.scrollY || window.pageYOffset || 0,
      anchorId: anchorId || null,
      label: label || "原位置",
      hasHistoryEntry: false,
    };
    state.navStack.push(snap);
    try {
      window.history.pushState({ reviewNavDepth: state.navStack.length }, "");
      snap.hasHistoryEntry = true;
    } catch (_e) {}
  }

  function restoreTopJumpSnapshot() {
    const snap = state.navStack.pop();
    if (!snap) return;
    state.activeCourseId = snap.courseId;
    state.activeChapterId = snap.chapterId;
    state.activeView = snap.view;
    state.filters = { ...snap.filters };
    renderView();
    scrollToAnchorOrY(snap.anchorId, snap.scrollY);
  }

  function triggerReturnBack() {
    if (!state.navStack.length) return;
    const top = state.navStack[state.navStack.length - 1];
    if (
      top.hasHistoryEntry &&
      window.history.state &&
      window.history.state.reviewNavDepth === state.navStack.length
    ) {
      window.history.back();
    } else {
      restoreTopJumpSnapshot();
    }
  }

  function renderJumpBackBar() {
    if (!state.navStack.length) return "";
    const top = state.navStack[state.navStack.length - 1];
    const depthText = state.navStack.length > 1 ? `<span class="jump-back-meta">第 ${state.navStack.length} 层跳转</span>` : "";
    return `
      <div class="jump-back-bar" role="region" aria-label="返回原位置">
        <button type="button" class="btn btn-primary btn-sm jump-back-btn" id="btnJumpBack">← 返回${escapeHtml(top.label)}</button>
        <div class="jump-back-right">
          ${depthText}
          <button type="button" class="icon-btn jump-back-dismiss" id="btnDismissJumpBack" title="关闭返回条" aria-label="关闭返回条">✕</button>
        </div>
      </div>
    `;
  }

  function findItemById(entry, type, id) {
    for (const ch of Object.values(entry.chapters || {})) {
      const list = type === "kp" ? ch.knowledge_points : ch.exercises;
      const found = (list || []).find((x) => x.id === id);
      if (found) return found;
    }
    return null;
  }

  function jumpToKp(kpId, originMeta) {
    if (originMeta) pushJumpSnapshot(originMeta);
    state.activeView = "notes";
    state.filters.tier = "ALL";
    state.filters.onlyStarredKp = false;
    state.filters.search = "";
    renderView();
    scrollToAnchorOrY(`card-${kpId}`, 0);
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

    $("#btnJumpBack")?.addEventListener("click", triggerReturnBack);
    $("#btnDismissJumpBack")?.addEventListener("click", () => {
      state.navStack = [];
      renderView();
    });

    $$("[data-jump-kp]", container).forEach((btn) =>
      btn.addEventListener("click", () => {
        let originMeta = null;
        if (state.activeView === "exercises") {
          const card = btn.closest(".card");
          const title = card?.querySelector(".card-title")?.textContent?.trim() || "习题";
          originMeta = { anchorId: card?.id || null, label: `原习题：${truncateLabel(title)}` };
        } else if (state.activeView === "cheatsheet") {
          originMeta = { anchorId: null, label: "考前速查" };
        }
        jumpToKp(btn.dataset.jumpKp, originMeta);
      })
    );
    $$("[data-jump-kp-ex]", container).forEach((btn) =>
      btn.addEventListener("click", () => {
        const kpId = btn.dataset.jumpKpEx;
        const kp = findItemById(entry, "kp", kpId);
        pushJumpSnapshot({
          anchorId: `card-${kpId}`,
          label: `原讲义：${truncateLabel(kp?.title || "讲义")}`,
        });
        state.filters.exKpId = kpId;
        state.activeView = "exercises";
        renderView();
        window.scrollTo({ top: 0, behavior: "instant" });
      })
    );
  }

  function bindGlobalEvents() {
    window.addEventListener("popstate", () => {
      if (state.navStack.length > 0) {
        restoreTopJumpSnapshot();
      }
    });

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
      saveCurrentScroll();
      state.navStack = [];
      state.activeCourseId = e.target.value;
      state.activeChapterId = "ALL";
      state.filters.exKpId = "ALL";
      const entry = getActiveEntry();
      state.collapseDerivations = entry?.course?.exam_profile?.mode === "conceptual";
      renderView();
      requestAnimationFrame(() => window.scrollTo({ top: 0, behavior: "instant" }));
    });

    $$("#viewNav .nav-item").forEach((btn) =>
      btn.addEventListener("click", () => {
        saveCurrentScroll();
        state.navStack = [];
        state.activeView = btn.dataset.view;
        document.body.classList.remove("sidebar-open");
        renderView();
        const savedY = state.scrollMemory[scrollKey()] || 0;
        requestAnimationFrame(() => window.scrollTo({ top: savedY, behavior: "instant" }));
      })
    );

    $("#chapterList").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-ch]");
      if (!btn) return;
      saveCurrentScroll();
      state.navStack = [];
      state.activeChapterId = btn.dataset.ch;
      document.body.classList.remove("sidebar-open");
      renderView();
      requestAnimationFrame(() => window.scrollTo({ top: 0, behavior: "instant" }));
    });

    $("#btnTopGemini")?.addEventListener("click", () => openGlobalGeminiModal("screenshot"));
    $("#versionBadge")?.addEventListener("click", () => {
      const ver = state.publishedFull || (state.generatedAt ? new Date(state.generatedAt).toLocaleString("zh-CN") : "");
      if (ver) toast(`当前已同步版本：${ver}`);
    });

    $$("[data-close-modal]").forEach((el) =>
      el.addEventListener("click", () => $("#geminiModal").classList.add("hidden"))
    );
    $$("#geminiModeTabs .mode-tab").forEach((btn) =>
      btn.addEventListener("click", () => {
        if (!state.geminiCtx) return;
        state.geminiCtx.mode = btn.dataset.mode;
        syncGeminiModalUI();
      })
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
      if (!ok) {
        toast("自动复制受限，请手动全选文本框复制");
        return;
      }
      const mode = state.geminiCtx?.mode;
      if (mode === "gem") toast("已复制开场设定！在 Gemini 新建对话作为第一条发送并置顶即可");
      else if (mode === "screenshot") toast("已复制配图 Prompt！切到 Gemini 粘贴并附上 PDF 截图即可");
      else toast("已复制！切到 Gemini 网页端直接粘贴即可");
    });

    // Image Lightbox
    const lightbox = $("#imgLightbox");
    const lightboxImg = $("#imgLightboxImg");
    const lightboxCaption = $("#imgLightboxCaption");
    const closeLightbox = () => {
      if (!lightbox) return;
      lightbox.classList.add("hidden");
      if (lightboxImg) lightboxImg.src = "";
    };
    document.addEventListener("click", (e) => {
      const figImg = e.target.closest(".zoomable-fig");
      if (figImg && lightbox && lightboxImg) {
        lightboxImg.src = figImg.dataset.zoomSrc || figImg.src;
        lightboxImg.alt = figImg.alt || "";
        if (lightboxCaption) lightboxCaption.textContent = figImg.dataset.zoomCaption || "";
        lightbox.classList.remove("hidden");
        return;
      }
      if (e.target.closest("[data-close-lightbox]")) {
        closeLightbox();
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        closeLightbox();
        $("#geminiModal")?.classList.add("hidden");
      }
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
      state.publishedLabel = data.published_label || null;
      state.publishedFull = data.published_full || null;
      state.publishedTag = data.published_tag || null;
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
