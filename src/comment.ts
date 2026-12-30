// Renders a triage as a PR comment. Everything here derives from an untrusted log, so it is
// neutralized: no mentions, no live links or images, no HTML.
import type { TriageResult } from "./types";

export const COMMENT_MARKER = "<!-- builddoctor -->";

export function inert(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/[\\`*_[\]<>|]/g, "\\$&")
    .replace(/@/g, "@\u200b")
    .replace(/#(?=\d)/g, "#\u200b")
    .replace(/:\/\//g, ":\u200b//")
    .replace(/www\./gi, "www\u200b.");
}

function codeBlock(lines: string[]): string {
  const body = lines.join("\n");
  const longest = Math.max(2, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${body}\n${fence}`;
}

export function renderComment(result: TriageResult, runUrl: string): string {
  const { classification: c, fixes, similar, selfCheck } = result;
  const seen = similar.find((s) => s.match === "exact");
  const related = similar.filter((s) => s.match === "semantic");

  return [
    COMMENT_MARKER,
    `### 🩺 BuildDoctor: \`${c.category}\` (${Math.round(c.confidence * 100)}% confidence)`,
    inert(c.rootCause),
    "**Evidence**",
    codeBlock(c.evidence.slice(0, 5).map((e) => e.slice(0, 300))),
    "**Suggested fixes**",
    fixes
      .map((f, i) => `${i + 1}. **${inert(f.title)}** (risk: ${f.risk})\n${f.steps.map((s) => `   - ${inert(s)}`).join("\n")}`)
      .join("\n"),
    seen ? `🧠 This exact failure has been seen ${seen.seenCount} time(s) before in this repository.` : "",
    related.length ? `Related past failures:\n${related.map((s) => `- ${inert(s.rootCause)}`).join("\n")}` : "",
    selfCheck.passed ? "" : "⚠️ The reviewer model flagged these fixes. Check them carefully.",
    `<sub>[Failed run](${runUrl}) · AI-generated, verify before applying.</sub>`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
