/* 两个独立视图共用的宿主外观适配器；只接受根级颜色/字体变量，不注入主题规则。 */
(function () {
  "use strict";
  const COLORS = new Set([
    "--ds-bg-inset", "--ds-bg-under", "--ds-bg-primary", "--ds-bg-secondary",
    "--ds-bg-tertiary", "--ds-bg-hover", "--ds-bg-active", "--ds-text-primary",
    "--ds-text-secondary", "--ds-text-muted", "--ds-text-faint", "--ds-border-default",
    "--ds-border-subtle", "--ds-border-strong", "--ds-accent", "--ds-accent-hover",
    "--ds-success", "--ds-warning", "--ds-error", "--ds-info",
  ]);
  const FONTS = new Set(["--font-sans", "--font-mono"]);

  function extract(css, base) {
    const result = new Map();
    const winners = new Map();
    if (typeof css !== "string" || css.length > 1024 * 1024) return result;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      for (const rule of sheet.cssRules) {
        if (!rule.selectorText || !rule.style) continue;
        let specificity = 0;
        for (const selector of rule.selectorText.split(",")) {
          const value = selector.trim();
          if (value === ":root") specificity = Math.max(specificity, 1);
          const match = /^:root\[data-theme\s*=\s*["']?(light|dark)["']?\]$/.exec(value);
          if (match && match[1] === base) specificity = 2;
        }
        if (!specificity) continue;
        for (const name of rule.style) {
          if (!COLORS.has(name) && !FONTS.has(name)) continue;
          const value = rule.style.getPropertyValue(name).trim();
          if (!value || /url\s*\(|expression\s*\(|[<>]/i.test(value)) continue;
          const property = FONTS.has(name) ? "font-family" : "color";
          if (!CSS.supports(property, value)) continue;
          const important = rule.style.getPropertyPriority(name) === "important" ? 1 : 0;
          const previous = winners.get(name);
          // 同等优先级按源码顺序覆盖；变量层与主 CSS 一起参与级联。
          if (!previous || important > previous.important || (important === previous.important && specificity >= previous.specificity)) {
            winners.set(name, { important, specificity });
            result.set(name, value);
          }
        }
      }
    } catch {
      // 旧宿主不支持可构造样式表时保留内置调色板。
    }
    return result;
  }

  function start(bridge) {
    const root = document.documentElement;
    const media = window.matchMedia("(prefers-color-scheme: light)");
    let current = null;
    let authoritative = false;
    let revision = 0;
    let disposed = false;
    let installed = new Map();
    function apply(appearance) {
      if (disposed) return;
      current = appearance || null;
      const theme = current && current.pluginTheme;
      const raw = theme && (theme.base === "light" || theme.base === "dark") ? theme.base : current && current.base;
      const base = raw === "light" || raw === "dark" ? raw : media.matches ? "light" : "dark";
      root.dataset.base = base;
      root.style.colorScheme = base;
      const css = theme ? [theme.css, theme.variablesCss].filter((part) => typeof part === "string").join("\n") : "";
      const next = extract(css, base);
      for (const name of installed.keys()) if (!next.has(name)) root.style.removeProperty(name);
      for (const [name, value] of next) if (installed.get(name) !== value) root.style.setProperty(name, value);
      installed = next;
    }
    const valid = (value) => value && typeof value === "object" && ["light", "dark", "system"].includes(value.base);
    function receive(value) {
      if (!valid(value) || disposed) return;
      authoritative = true;
      revision += 1;
      apply(value);
    }
    apply(null);
    let unsubscribe = null;
    if (bridge && typeof bridge.on === "function") unsubscribe = bridge.on("appearance:changed", receive);
    if (bridge && typeof bridge.invoke === "function") {
      const requestedAt = revision;
      Promise.resolve().then(() => bridge.invoke("app.getAppearance")).then((value) => {
        // 已收到更新事件时，不能让较旧的初始请求覆盖它。
        if (revision === requestedAt) receive(value);
      }).catch(() => undefined);
    }
    const onSystemChange = () => apply(current);
    media.addEventListener?.("change", onSystemChange);
    function dispose() {
      disposed = true;
      media.removeEventListener?.("change", onSystemChange);
      if (typeof unsubscribe === "function") unsubscribe();
    }
    window.addEventListener("pagehide", dispose, { once: true });
    return {
      fallback(value) { if (!authoritative && valid(value)) apply(value); },
      dispose,
    };
  }
  window.TokenMeterAppearance = Object.freeze({ start });
})();
