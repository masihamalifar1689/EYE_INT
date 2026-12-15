import { Fragment, type ReactNode } from "react";

/**
 * Lightweight, safe Markdown renderer for assistant replies.
 * Parses a practical subset (headings, lists, quotes, code, bold/italic/links)
 * into React nodes — no HTML injection.
 */

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*[^*\n]+\*\*|__[^_\n]+__|`[^`\n]+`|\[[^\]\n]+\]\((https?:\/\/[^)\s]+)\)|\*[^*\n]+\*|_[^_\n]+_)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let i = 0;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index));
    const token = match[0];
    const key = `${keyPrefix}-${i++}`;
    if (token.startsWith("**") || token.startsWith("__")) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("`")) {
      nodes.push(<code key={key}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith("[")) {
      const linkMatch = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(token);
      if (linkMatch) {
        nodes.push(
          <a key={key} href={linkMatch[2]} target="_blank" rel="noopener noreferrer">
            {linkMatch[1]}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    } else if (token.startsWith("*") || token.startsWith("_")) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    }
    last = match.index + token.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function renderInlineWithBreaks(text: string, keyPrefix: string): ReactNode[] {
  const lines = text.split("\n");
  const out: ReactNode[] = [];
  lines.forEach((line, idx) => {
    if (idx > 0) out.push(<br key={`${keyPrefix}-br-${idx}`} />);
    out.push(<Fragment key={`${keyPrefix}-ln-${idx}`}>{renderInline(line, `${keyPrefix}-${idx}`)}</Fragment>);
  });
  return out;
}

export function AssistantMarkdown({ content }: { content: string }) {
  const text = String(content || "").replace(/\r\n?/g, "\n");
  if (!text.trim()) return null;

  const lines = text.split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  const flushParagraph = (buf: string[]) => {
    const joined = buf.join("\n").trim();
    if (!joined) return;
    blocks.push(<p key={`p-${blockKey++}`}>{renderInlineWithBreaks(joined, `p${blockKey}`)}</p>);
  };

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (/^\s*```/.test(line)) {
      const lang = line.replace(/^\s*```/, "").trim();
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        code.push(lines[i]);
        i++;
      }
      i++; // closing fence
      blocks.push(
        <pre key={`pre-${blockKey++}`} dir="ltr" data-lang={lang || undefined}>
          <code>{code.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // Heading
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const contentNode = renderInline(heading[2].trim(), `h${blockKey}`);
      blocks.push(
        level <= 2 ? (
          <h3 key={`h-${blockKey++}`}>{contentNode}</h3>
        ) : (
          <h4 key={`h-${blockKey++}`}>{contentNode}</h4>
        ),
      );
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      blocks.push(<hr key={`hr-${blockKey++}`} />);
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quote.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote key={`q-${blockKey++}`}>{renderInlineWithBreaks(quote.join("\n"), `q${blockKey}`)}</blockquote>,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*•▪]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•▪]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*•▪]\s+/, ""));
        i++;
      }
      blocks.push(
        <ul key={`ul-${blockKey++}`}>
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineWithBreaks(item, `ul${blockKey}-${idx}`)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, ""));
        i++;
      }
      blocks.push(
        <ol key={`ol-${blockKey++}`}>
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineWithBreaks(item, `ol${blockKey}-${idx}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Table-ish rows (pipe-separated) → compact aligned rows
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        const cells = lines[i].trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) rows.push(cells);
        i++;
      }
      if (rows.length) {
        blocks.push(
          <div key={`tbl-${blockKey++}`} className="overflow-x-auto rounded-lg border border-[var(--border-subtle)] my-1">
            <table className="w-full text-[12px] border-collapse">
              <tbody>
                {rows.map((row, r) => (
                  <tr key={r} className={r === 0 ? "bg-[var(--background-subtle)] font-semibold" : "border-t border-[var(--border-subtle)]"}>
                    {row.map((cell, ci) => (
                      <td key={ci} className="px-2.5 py-1.5 align-top text-right">
                        {renderInline(cell, `tbl${blockKey}-${r}-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
      }
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Paragraph (collect until blank line or a block starter)
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(```|#{1,4}\s|>\s?|[-*•▪]\s+|\d+[.)]\s+|\|)/.test(lines[i]) &&
      !/^\s*([-*_])\1{2,}\s*$/.test(lines[i])
    ) {
      para.push(lines[i]);
      i++;
    }
    if (para.length) flushParagraph(para);
    else i++;
  }

  return <div className="ai-prose" dir="auto">{blocks}</div>;
}
