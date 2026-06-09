import MarkdownIt from "markdown-it";
import texmath from "markdown-it-texmath";
import katex from "katex";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// html:false keeps raw HTML in untrusted documents escaped (safe rendering).
const md = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: true,
  breaks: false,
});

// KaTeX math:  $inline$  and  $$block$$
md.use(texmath, {
  engine: katex,
  delimiters: "dollars",
  katexOptions: { throwOnError: false, strict: false },
});

// Route ```mermaid fences to a placeholder div rendered later by enhanceMermaid.
const defaultFence = md.renderer.rules.fence!;
md.renderer.rules.fence = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  if (token.info.trim().toLowerCase() === "mermaid") {
    return `<div class="mermaid">${escapeHtml(token.content)}</div>`;
  }
  return defaultFence(tokens, idx, options, env, self);
};

export function renderMarkdown(src: string): string {
  return md.render(src);
}

let mermaidConfigured = false;

/** Render any mermaid placeholders inside `root` into SVG diagrams. */
export async function enhanceMermaid(root: HTMLElement, dark: boolean): Promise<void> {
  const nodes = Array.from(
    root.querySelectorAll<HTMLElement>(".mermaid:not([data-processed])")
  );
  if (!nodes.length) return;

  const mermaid = (await import("mermaid")).default;
  if (!mermaidConfigured) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: dark ? "dark" : "neutral",
      fontFamily: "inherit",
    });
    mermaidConfigured = true;
  }
  try {
    await mermaid.run({ nodes });
  } catch {
    // On parse errors, leave the original source text visible.
  }
}
