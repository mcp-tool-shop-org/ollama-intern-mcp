// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import tailwindcss from '@tailwindcss/vite';

/**
 * Expressive Code plugin that makes every rendered <pre> block keyboard-focusable
 * and exposed as a labeled scrollable region (WCAG 2.2 SC 2.1.1).
 */
function a11yScrollableCodePlugin() {
  return {
    name: 'a11y-scrollable-code',
    hooks: {
      postprocessRenderedBlock({ codeBlock, renderData }) {
        const lang = codeBlock?.language ? ` (${codeBlock.language})` : '';
        const label = codeBlock?.title
          ? `Code block: ${codeBlock.title}`
          : `Code block${lang}`;

        const visit = (node) => {
          if (!node || typeof node !== 'object') return;
          if (node.type === 'element' && node.tagName === 'pre') {
            node.properties = node.properties || {};
            node.properties.tabIndex = 0;
            node.properties.role = 'region';
            node.properties.ariaLabel = label;
          }
          if (Array.isArray(node.children)) {
            for (const child of node.children) visit(child);
          }
        };

        visit(renderData?.blockAst);
      },
    },
  };
}

// https://astro.build/config
export default defineConfig({
  site: 'https://mcp-tool-shop-org.github.io',
  base: '/ollama-intern-mcp',
  integrations: [
    starlight({
      title: 'ollama-intern-mcp',
      description: 'MCP control plane for local cognitive labor — job-shaped tools with tiered Ollama models (instant/workhorse/deep/embed), server-enforced guardrails, and measured economics so Claude can delegate bulk work without losing control.',
      disable404Route: true,
      // Starlight emits og:title/description/url and twitter:card, but never an
      // image — so `summary_large_image` was promising an image well it then
      // left blank on every share. Point both at the brand mark (absolute URL:
      // relative og: URLs are not resolved by most unfurlers).
      head: [
        {
          tag: 'meta',
          attrs: {
            property: 'og:image',
            content:
              'https://raw.githubusercontent.com/mcp-tool-shop-org/brand/main/logos/ollama-intern-mcp/readme.png',
          },
        },
        {
          tag: 'meta',
          attrs: {
            name: 'twitter:image',
            content:
              'https://raw.githubusercontent.com/mcp-tool-shop-org/brand/main/logos/ollama-intern-mcp/readme.png',
          },
        },
      ],
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/mcp-tool-shop-org/ollama-intern-mcp' },
      ],
      sidebar: [
        {
          label: 'Handbook',
          items: [{ autogenerate: { directory: 'handbook' } }],
        },
      ],
      components: {
        MarkdownContent: './src/components/MarkdownContent.astro',
        Search: './src/components/Search.astro',
      },
      expressiveCode: {
        plugins: [a11yScrollableCodePlugin()],
      },
      customCss: ['./src/styles/starlight-custom.css'],
    }),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
});
