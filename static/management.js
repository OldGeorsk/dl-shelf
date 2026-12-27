// Selection belongs to the current result set. The update policy belongs to the RJ.
const management = (() => {
  const byId = id => document.getElementById(id);
  const toggle = byId("manageWorks");
  const dialog = byId("exclusionManager");
  const panel = byId("selectionPanel");
  const selected = new Set();
  const checked = new Set();
  let excluded = new Set();
  let before = null;
  let page = [], anchor = "", library = [], matches = [], scope = "excluded";
  let saving = false;

  function init() {
    toggle.onclick = () => before ? exit() : enter();
    byId("clearSelection").onclick = byId("dismissSelection").onclick = () => {
      selected.clear();
      anchor = "";
      paint();
      byId("selectPage").focus();
    };
    byId("selectPage").onclick = () => {
      const all = page.every(w => selected.has(w.rj));
      for (const w of page) all ? selected.delete(w.rj) : selected.add(w.rj);
      paint();
    };
    byId("pageCheck").onchange = () => byId("selectPage").click();
    el.worksScroll.addEventListener("keydown", event => {
      if (!before || !event.target.matches(".work-check")) return;
      const row = event.target.closest("[data-work-row]");
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        pick(row, event.shiftKey);
      } else if (["ArrowDown", "ArrowUp"].includes(event.key)) {
        event.preventDefault();
        const next = event.key === "ArrowDown" ? row.nextElementSibling : row.previousElementSibling;
        next?.querySelector(".work-check")?.focus();
      }
    });
    byId("openExclusions").onclick = open;
    byId("closeExclusions").onclick = () => dialog.close();
    dialog.onclose = () => byId("updateMenu").focus({ preventScroll: true });
    byId("policySearch").oninput = list;
    byId("policyReason").onchange = list;
    byId("policyAll").onchange = event => {
      for (const w of matches) event.target.checked ? checked.add(w.rj) : checked.delete(w.rj);
      list();
    };
    byId("policyList").onchange = event => {
      const box = event.target;
      box.checked ? checked.add(box.value) : checked.delete(box.value);
      footer();
    };
  }

  function section(folders) {
    if (folders && before) exit(false);
    toggle.hidden = folders;
  }

  function enter() {
    updateTextQuery.cancel();
    before = {
      query: queryFromUrl(), page: state.page, size: state.pageSize, view: state.view,
      scroll: el.worksScroll.scrollTop, pinned: isPinned() ? state.detailWork?.rj : null,
    };
    if (el.details.open) {
      el.details.close();
      document.body.classList.remove("split");
    }
    document.querySelectorAll(".browse-actions details").forEach(menu => { menu.open = false; });
    document.body.classList.add("managing");
    byId("selectionTools").hidden = false;
    renderWorks(true);
  }

  async function exit(focus = true) {
    const saved = before;
    before = null;
    selected.clear();
    anchor = "";
    updateTextQuery.cancel();
    document.body.classList.remove("managing");
    panel.hidden = byId("selectionTools").hidden = true;
    state.page = saved.page;
    state.pageSize = saved.size;
    el.pageSize.value = String(saved.size);
    window.EndfieldUI?.syncSelect(el.pageSize);
    state.view = saved.view;
    toggle.disabled = true;
    try {
      el.search.value = saved.query.q;
      el.pathFilter.value = saved.query.path;
      const changed = paramsFromQuery(saved.query).toString() !== paramsFromQuery(queryFromUrl()).toString();
      if (changed || el.worksScroll.getAttribute("aria-busy") === "true") {
        const restored = await loadWorks(saved.query, { updateHistory: true, replace: true, resetPage: false, keepCovers: true });
        if (!restored) renderWorks(true);
      } else {
        renderWorkbench();
        renderWorks(true);
      }
      if (saved.pinned && wideScreen.matches && !el.worksWorkspace.hidden && state.works.some(w => w.rj === saved.pinned)) {
        showDetails(saved.pinned);
        setPinned(true);
      }
      el.worksScroll.scrollTop = saved.scroll;
    } finally {
      toggle.disabled = false;
      if (focus) toggle.focus({ preventScroll: true });
    }
  }

  function rows(current) {
    page = current;
    byId("pageCheck").hidden = !before;
    toggle.setAttribute("aria-pressed", String(!!before));
    toggle.querySelector("span").textContent = t(before ? "manage.exit" : "manage.enter");
    if (before) {
      const valid = new Set(state.works.map(w => w.rj));
      for (const rj of selected) if (!valid.has(rj)) selected.delete(rj);
      for (const row of el.worksScroll.querySelectorAll("[data-work-row]")) {
        const box = document.createElement("input");
        box.type = "checkbox";
        box.className = "work-check";
        box.setAttribute("aria-label", row.dataset.workRow + " " + row.querySelector(".work-title").textContent);
        row.querySelectorAll("button,a").forEach(node => { node.inert = true; });
        (row.querySelector(".work-cell") || row).prepend(box);
      }
    }
    paint();
  }

  function pick(row, range) {
    const rj = row.dataset.workRow;
    const from = page.findIndex(w => w.rj === anchor);
    const to = page.findIndex(w => w.rj === rj);
    if (range && from >= 0) {
      for (const work of page.slice(Math.min(from, to), Math.max(from, to) + 1)) selected.add(work.rj);
    } else {
      selected.has(rj) ? selected.delete(rj) : selected.add(rj);
      anchor = rj;
    }
    paint();
    row.querySelector(".work-check").focus({ preventScroll: true });
  }

  function paint() {
    for (const row of el.worksScroll.querySelectorAll("[data-work-row]")) {
      const rj = row.dataset.workRow;
      row.querySelector(".excluded-label")?.remove();
      if (excluded.has(rj)) {
        const target = row.querySelector(".row-rj, .card-copy");
        target.insertAdjacentHTML("beforeend", '<span class="excluded-label">' + t("manage.excluded") + '</span>');
      }
      if (!before) continue;
      row.classList.toggle("selected-work", selected.has(rj));
      row.querySelector(".work-check").checked = selected.has(rj);
    }
    if (!before) return;
    const count = t("manage.count", { count: selected.size });
    byId("selectionTitle").textContent = byId("selectionCount").textContent = count;
    const pageCount = page.filter(w => selected.has(w.rj)).length;
    const all = pageCount > 0 && pageCount === page.length;
    byId("pageCheck").checked = all;
    byId("pageCheck").indeterminate = pageCount > 0 && !all;
    byId("selectPage").textContent = t(all ? "manage.unpage" : "manage.page");
    byId("selectPage").disabled = !page.length;
    byId("clearSelection").disabled = !selected.size;
    panel.hidden = !selected.size;
    if (!selected.size) return;
    const items = state.works.filter(w => selected.has(w.rj));
    byId("selectedWorks").innerHTML = items.map(w =>
      '<div><div><strong>' + escapeHtml(workTitle(w)) + '</strong><p>' + escapeHtml(w.rj) + ' · ' +
      t(excluded.has(w.rj) ? "manage.excluded" : "manage.normal") + '</p>' +
      (w.failure_reason ? '<p class="selection-reason">' + escapeHtml(w.failure_reason) + '</p>' : '') + '</div>' +
      '<button class="mini-button" type="button" data-remove="' + escapeAttr(w.rj) + '" aria-label="' +
      escapeAttr(t("manage.remove") + " " + w.rj) + '">×</button></div>').join("");
    byId("selectedWorks").onclick = event => {
      const rj = event.target.dataset.remove;
      if (!rj) return;
      selected.delete(rj);
      paint();
      (byId("selectedWorks").querySelector("button") || byId("selectPage")).focus();
    };
    actions(panel.querySelector(".policy-actions"), [...selected]);
  }

  function detail(work) {
    actions(byId("detailPolicy"), [work.rj], true);
  }

  function actions(root, ids, single = false) {
    root.replaceChildren();
    const note = document.createElement("strong");
    note.textContent = single ? t(excluded.has(ids[0]) ? "manage.excluded" : "manage.normal") :
      root.closest("dialog") ? t("manage.count", { count: ids.length }) : t("manage.policy");
    root.append(note);
    for (const off of [true, false]) {
      const targets = ids.filter(id => excluded.has(id) !== off);
      if (!targets.length) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "button " + (off ? "primary" : "secondary");
      button.textContent = t(off ? "manage.exclude" : "manage.restore") + (single ? "" : " · " + targets.length);
      button.disabled = saving;
      button.onclick = () => save(root, targets, off);
      root.append(button);
    }
  }

  async function save(root, rjs, off, undo = false) {
    if (saving) return;
    saving = true;
    const focused = root.contains(document.activeElement);
    root.querySelectorAll("button").forEach(button => { button.disabled = true; });
    let message, saved = false;
    try {
      const data = await sensitivePost("/api/update-exclusions", { rjs, excluded: off });
      excluded = new Set(data.excluded);
      saved = true;
      if (dialog.open) checked.clear();
      message = t(off ? "manage.saved" : "manage.restored", { count: rjs.length });
    } catch (error) {
      message = error.code ? error.message : t("manage.failed");
    } finally {
      saving = false;
    }
    paint();
    if (el.details.open) detail(state.detailWork);
    if (dialog.open) list();
    if (!root.getClientRects().length) {
      toast(message);
      return;
    }
    const feedback = document.createElement("p");
    feedback.setAttribute("role", "status");
    feedback.textContent = message;
    if (saved && !undo) {
      const revert = document.createElement("button");
      revert.className = "mini-button";
      revert.textContent = t("manage.undo");
      revert.onclick = () => save(root, rjs, !off, true);
      feedback.append(revert);
    }
    root.append(feedback);
    if (focused && document.activeElement === document.body) {
      (root.querySelector("button") || byId("policySearch")).focus({ preventScroll: true });
    }
  }

  async function open() {
    byId("updateMenu").parentElement.open = false;
    checked.clear();
    library = [];
    scope = "excluded";
    byId("policySearch").value = byId("policyReason").value = "";
    list();
    byId("policyList").textContent = t("works.loading");
    dialog.showModal();
    try {
      const res = await fetch("/api/works", { cache: "no-store" });
      if (!res.ok) throw new Error();
      const data = await res.json();
      library = data.works;
      excluded = new Set(data.excluded);
      paint();
      if (el.details.open) detail(state.detailWork);
      list();
    } catch {
      byId("policyList").textContent = t("error.worksRead");
    }
  }

  function list() {
    const scopes = { all: library, pending: library.filter(w => !excluded.has(w.rj) && w.fetch_status !== "成功"),
      excluded: library.filter(w => excluded.has(w.rj)) };
    const tabs = byId("policyScopes");
    tabs.replaceChildren();
    for (const [key, works] of Object.entries(scopes)) {
      const button = document.createElement("button");
      button.className = "button secondary";
      button.setAttribute("aria-pressed", String(scope === key));
      button.textContent = t("manage." + key) + " " + works.length;
      button.onclick = () => {
        scope = key;
        checked.clear();
        byId("policyReason").value = "";
        list();
        tabs.querySelector('[aria-pressed="true"]').focus();
      };
      tabs.append(button);
    }
    const q = byId("policySearch").value.trim().toLowerCase();
    const reason = byId("policyReason").value;
    matches = scopes[scope].filter(w => {
      if (!(w.rj + " " + workTitle(w)).toLowerCase().includes(q)) return false;
      if (reason === "missing") return /\b(404|410)\b/.test(w.failure_reason);
      if (reason === "timeout") return /超时|timed?\s*out/i.test(w.failure_reason);
      if (reason === "partial") return w.fetch_status === "部分成功";
      if (reason === "failed") return w.fetch_status === "失败";
      return true;
    });
    const visible = new Set(matches.map(w => w.rj));
    for (const id of checked) if (!visible.has(id)) checked.delete(id);
    byId("policyList").innerHTML = matches.map(w =>
      '<label><input type="checkbox" value="' + escapeAttr(w.rj) + '"' + (checked.has(w.rj) ? ' checked' : '') +
      '><div><strong>' + escapeHtml(workTitle(w)) + '</strong><p>' + escapeHtml(w.rj) + ' · ' +
      escapeHtml(w.failure_reason || statusLabel(w.fetch_status)) + '</p></div><b>' +
      t(excluded.has(w.rj) ? "manage.excluded" : "manage.normal") + '</b></label>').join("") || '<p>' + t("manage.empty") + '</p>';
    footer();
  }

  function footer() {
    const all = byId("policyAll");
    all.disabled = !matches.length;
    all.checked = !!matches.length && checked.size === matches.length;
    all.indeterminate = !!checked.size && !all.checked;
    actions(dialog.querySelector("footer"), [...checked]);
  }

  return { init, section, rows, pick, detail, exit, get active() { return !!before; },
    sync(ids) { excluded = new Set(ids); } };
})();
