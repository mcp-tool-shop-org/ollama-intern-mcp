import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE_DIR = path.join(REPO_ROOT, "site");
const DIST_DIR = path.join(SITE_DIR, "dist");

function relativeLuminance(hex: string): number {
  const clean = hex.replace("#", "");
  const rgb = [0, 2, 4].map((i) => parseInt(clean.slice(i, i + 2), 16) / 255);
  const linear = rgb.map((c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractCssBlock(css: string, selector: string): string {
  const idx = css.indexOf(selector);
  if (idx === -1) return "";
  const open = css.indexOf("{", idx);
  if (open === -1) return "";
  const close = css.indexOf("}", open);
  return close === -1 ? "" : css.slice(open + 1, close);
}

function extractVars(block: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const m of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[m[1]] = m[2].trim();
  }
  return vars;
}

function collectHtmlFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectHtmlFiles(full));
    else if (entry.name.endsWith(".html")) out.push(full);
  }
  return out;
}

describe("site/package.json — site-theme and security overrides", () => {
  it("uses @mcptoolshop/site-theme ^2.4.2 and patched transitive overrides", () => {
    const pkg = JSON.parse(readFileSync(path.join(SITE_DIR, "package.json"), "utf8"));
    expect(pkg.dependencies["@mcptoolshop/site-theme"]).toBe("^2.4.2");
    expect(pkg.overrides["postcss-selector-parser"]).toBe("^7.2.1");
    expect(pkg.overrides["css-what"]).toBe("^8.1.0");
    expect(pkg.overrides["domutils"]).toBe("^4.1.2");
  });
});

describe("site/src/styles/global.css — landing page contrast, targets, and 320px reflow", () => {
  const css = readFileSync(path.join(SITE_DIR, "src/styles/global.css"), "utf8");

  it("sets --color-edge and --color-edge-interactive to #71717a (>= 3:1 on dark surfaces)", () => {
    const themeBlock = extractCssBlock(css, "@theme");
    const vars = extractVars(themeBlock);
    expect(vars["--color-edge"]).toBe("#71717a");
    expect(vars["--color-edge-interactive"]).toBe("#71717a");
    expect(contrastRatio(vars["--color-edge"], "#09090b")).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(vars["--color-edge"], "#18181b")).toBeGreaterThanOrEqual(3);
  });

  it("enforces 24x24px minimum target size across header/footer links and buttons", () => {
    expect(css).toContain("min-height: 24px;");
    expect(css).toContain("min-width: 24px;");
    expect(css).toContain("header a,");
    expect(css).toContain("footer a,");
    expect(css).toContain("[data-site-theme-copy]");
    expect(css).toContain("@layer components");
  });

  it("includes 320px reflow guards and keyboard focus-visible outlines", () => {
    expect(css).toContain("min-width: 0;");
    expect(css).toContain("max-width: 100%;");
    expect(css).toContain("flex-wrap: wrap;");
    expect(css).toContain("div:has(> table)");
    expect(css).toContain("overflow-x: auto;");
    expect(css).toContain("overflow-wrap: anywhere;");
    expect(css).toContain(":focus-visible");
  });

  it("positions focused landing skip link in flow above the header without obscuring the site title", () => {
    const skipBlock = extractCssBlock(css, 'body > a[href="#main"]:focus');
    expect(skipBlock).toContain("position: relative;");
    expect(skipBlock).toContain("top: auto;");
    expect(skipBlock).toContain("left: auto;");
    expect(skipBlock).toContain("min-height: 2.5rem;");
    expect(skipBlock).toContain("min-width: 24px;");
    expect(skipBlock).toContain("max-width: calc(100% - 2rem);");
  });
});

describe("site/src/styles/starlight-custom.css — scoped dark and WCAG AA light theme tokens", () => {
  const css = readFileSync(path.join(SITE_DIR, "src/styles/starlight-custom.css"), "utf8");

  it("scopes dark emerald tokens strictly to :root:not([data-theme='light'])", () => {
    expect(css).not.toMatch(/^:root\s*\{/m);
    const darkBlock = extractCssBlock(css, ":root:not([data-theme='light'])");
    const dark = extractVars(darkBlock);
    expect(dark["--sl-color-accent"]).toBe("#34d399");
    expect(dark["--sl-color-accent-high"]).toBe("#6ee7b7");
    expect(contrastRatio(dark["--sl-color-accent-high"], "#17181c")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dark["--sl-color-accent"], "#17181c")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dark["--sl-color-hairline-light"], "#17181c")).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(dark["--sl-color-hairline-light"], "#23262f")).toBeGreaterThanOrEqual(3);
    expect(dark["--sl-color-gray-5"]).toMatch(/^#[0-9a-f]{6}$/i);
    expect(contrastRatio(dark["--sl-color-gray-5"], "#17181c")).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(dark["--sl-color-gray-5"], "#23262f")).toBeGreaterThanOrEqual(3);
    expect(dark["--sl-color-bg-inline-code"]).toMatch(/^#[0-9a-f]{6}$/i);
    expect(contrastRatio("#c0c2c7", dark["--sl-color-bg-inline-code"])).toBeGreaterThanOrEqual(4.5);
  });

  it("applies >= 3:1 control borders and positions focused handbook skip link below the fixed header", () => {
    expect(css).toContain("site-search button[data-open-modal],");
    expect(css).toContain("#starlight__search .pagefind-ui__search-input,");
    expect(css).toContain("mobile-starlight-toc .toggle,");
    expect(css).toContain(".pagination-links a");
    expect(css).toContain("border-color: var(--sl-color-gray-5);");

    const skipBlock = extractCssBlock(css, "a.sl-skip-link:focus");
    expect(skipBlock).toContain("position: fixed;");
    expect(skipBlock).toContain("top: calc(var(--sl-nav-height) + 0.5rem);");
    expect(skipBlock).toContain("min-height: 2.5rem;");
    expect(skipBlock).toContain("min-width: 24px;");
    expect(skipBlock).toContain("max-width: calc(100vw - 1.5rem);");
  });

  it("defines complete WCAG 2.2 AA :root[data-theme='light'] tokens", () => {
    const lightBlock = extractCssBlock(css, ":root[data-theme='light']");
    const light = extractVars(lightBlock);

    for (const token of [
      "--sl-color-bg",
      "--sl-color-bg-nav",
      "--sl-color-bg-sidebar",
      "--sl-color-white",
      "--sl-color-gray-1",
      "--sl-color-gray-2",
      "--sl-color-gray-3",
      "--sl-color-gray-4",
      "--sl-color-gray-5",
      "--sl-color-text",
      "--sl-color-text-invert",
      "--sl-color-accent-low",
      "--sl-color-accent",
      "--sl-color-accent-high",
      "--sl-color-text-accent",
      "--sl-color-bg-accent",
      "--sl-color-hairline-light",
    ]) {
      expect(light[token], `missing light token ${token}`).toMatch(/^#[0-9a-f]{6}$/i);
    }

    // Text >= 4.5:1
    for (const bg of [light["--sl-color-bg"], light["--sl-color-bg-nav"], light["--sl-color-bg-sidebar"]]) {
      expect(contrastRatio(light["--sl-color-white"], bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(light["--sl-color-gray-1"], bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(light["--sl-color-gray-2"], bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(light["--sl-color-gray-3"], bg)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(light["--sl-color-text-accent"], bg)).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrastRatio(light["--sl-color-text-accent"], light["--sl-color-accent-low"])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light["--sl-color-accent-high"], light["--sl-color-accent-low"])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light["--sl-color-text-invert"], light["--sl-color-bg-accent"])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light["--sl-color-gray-2"], light["--sl-color-gray-6"])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light["--sl-color-accent-high"], light["--sl-color-bg-inline-code"])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light["--sl-color-white"], "#d4d4d8")).toBeGreaterThanOrEqual(4.5);
    expect(css).toContain(":root[data-theme='light'] .sl-markdown-content a code:not(:where(.not-content *))");
    expect(css).toContain("site-search button[data-open-modal] > kbd");
    expect(css).toContain(".st-table-wrap");
    expect(css).toContain("display: table;");
    expect(css).toContain("overflow: visible;");
    expect(css).toContain("margin-top: 0;");

    // Borders / UI boundaries >= 3:1
    for (const bg of [light["--sl-color-bg"], light["--sl-color-bg-nav"], light["--sl-color-bg-sidebar"]]) {
      expect(contrastRatio(light["--sl-color-hairline-light"], bg)).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(light["--sl-color-gray-5"], bg)).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("Starlight overrides and landing page wiring", () => {
  it("wires MarkdownContent, Search, and Expressive Code a11y plugin in astro.config.mjs", () => {
    const cfg = readFileSync(path.join(SITE_DIR, "astro.config.mjs"), "utf8");
    expect(cfg).toContain("MarkdownContent: './src/components/MarkdownContent.astro'");
    expect(cfg).toContain("Search: './src/components/Search.astro'");
    expect(cfg).toContain("expressiveCode:");
    expect(cfg).toContain("postprocessRenderedBlock");
    expect(cfg).toContain("node.properties.tabIndex = 0");
    expect(cfg).toContain("node.properties.role = 'region'");
    expect(cfg).toContain("node.properties.ariaLabel = label");
  });

  it("wraps handbook tables in focusable scrollable regions and deduplicates code-block region labels (08216a37)", () => {
    const src = readFileSync(path.join(SITE_DIR, "src/components/MarkdownContent.astro"), "utf8");
    expect(src).toContain("@astrojs/starlight/components/MarkdownContent.astro");
    expect(src).toContain("@mcptoolshop/site-theme/accessible-tables");
    expect(src).toContain("wrapAccessibleTablesHtml");
    expect(src).toContain("dedupeCodeRegionLabels");
  });

  it("removes Search shortcut <kbd> and mounts a visible search input label (1468907c)", () => {
    const src = readFileSync(path.join(SITE_DIR, "src/components/Search.astro"), "utf8");
    expect(src).toContain("@astrojs/starlight/components/Search.astro");
    expect(src).toContain("shortcut.remove()");
    expect(src).toContain("display: none !important;");
    expect(src).toContain("data-st-search-label");
    expect(src).toContain("Search documentation");
  });

  it("adds ResizeObserver scrollable-region script to landing page index.astro", () => {
    const src = readFileSync(path.join(SITE_DIR, "src/pages/index.astro"), "utf8");
    expect(src).toContain("new ResizeObserver(");
    expect(src).toContain("el.setAttribute('tabindex', '0')");
    expect(src).toContain("el.setAttribute('role', 'region')");
    expect(src).toContain("el.setAttribute('aria-label'");
  });
});

describe("built site/dist accessibility invariants", () => {
  it("verifies all handbook <pre>, <table>, Search buttons, and compiled CSS", () => {
    if (!existsSync(DIST_DIR)) return;

    const handbookDir = path.join(DIST_DIR, "handbook");
    const htmlFiles = collectHtmlFiles(handbookDir);
    expect(htmlFiles.length).toBeGreaterThan(0);

    let preCount = 0;
    let tableCount = 0;
    for (const file of htmlFiles) {
      const html = readFileSync(file, "utf8");
      const searchBtn = html.match(/<button[^>]*data-open-modal[\s\S]*?<\/button>/);
      expect(searchBtn, `missing search button in ${file}`).not.toBeNull();
      expect(html, `missing Search <kbd> removal script in ${file}`).toContain("shortcut.remove()");

      const pageRegionLabels: string[] = [];
      for (const m of html.matchAll(/<pre\b[^>]*>/g)) {
        preCount += 1;
        expect(m[0], `<pre> missing tabindex in ${file}`).toMatch(/tabindex="0"/);
        expect(m[0], `<pre> missing role="region" in ${file}`).toMatch(/role="region"/);
        const labelMatch = m[0].match(/aria-label="([^"]+)"/);
        expect(labelMatch, `<pre> missing aria-label in ${file}`).not.toBeNull();
        if (labelMatch) pageRegionLabels.push(labelMatch[1]);
      }
      expect(
        new Set(pageRegionLabels).size,
        `duplicate <pre role="region"> aria-label in ${file}`,
      ).toBe(pageRegionLabels.length);

      for (const m of html.matchAll(/<table\b[^>]*>/g)) {
        tableCount += 1;
        const prefix = html.slice(Math.max(0, m.index! - 200), m.index!);
        expect(prefix, `<table> missing st-table-wrap wrapper in ${file}`).toMatch(
          /class="st-table-wrap" tabindex="0" role="group" aria-label="[^"]+"/,
        );
      }
    }
    expect(preCount).toBeGreaterThan(0);
    expect(tableCount).toBeGreaterThan(0);

    const astroDir = path.join(DIST_DIR, "_astro");
    const astroFiles = readdirSync(astroDir);
    const indexHtml = readFileSync(path.join(DIST_DIR, "index.html"), "utf8");
    const hasResizeObserver =
      indexHtml.includes("ResizeObserver") ||
      astroFiles.some(
        (f) => f.endsWith(".js") && readFileSync(path.join(astroDir, f), "utf8").includes("ResizeObserver"),
      );
    expect(hasResizeObserver).toBe(true);

    const allCss = astroFiles
      .filter((f) => f.endsWith(".css"))
      .map((f) => readFileSync(path.join(astroDir, f), "utf8"))
      .join("\n");
    expect(allCss).toContain("--color-edge:#71717a");
    expect(allCss).toContain("--color-edge-interactive:#71717a");
    expect(allCss).toContain("min-height:24px");
    expect(allCss).toContain("overflow-wrap:anywhere");
    expect(allCss).toContain(":root:not([data-theme=light])");
    expect(allCss).toContain(":root[data-theme=light]");
    expect(allCss).toContain(".st-table-wrap");
  });
});
