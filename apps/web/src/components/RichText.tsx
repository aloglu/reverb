import type { ReactNode } from 'react';
import {
  hasStructuredBlocks,
  highlightCode,
  parseMarkdownBlocks,
  parseMarkdownInline,
  type MarkdownInline,
} from '@reverb/shared';

function renderInlineNodes(nodes: MarkdownInline[], keyPrefix: string): ReactNode[] {
  return nodes.map((node, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (node.type) {
      case 'text':
        return <span key={key}>{node.value}</span>;
      case 'bold':
        return <strong key={key} className="md-bold">{renderInlineNodes(node.children, key)}</strong>;
      case 'italic':
        return <em key={key} className="md-italic">{renderInlineNodes(node.children, key)}</em>;
      case 'strike':
        return <del key={key} className="md-strike">{renderInlineNodes(node.children, key)}</del>;
      case 'code':
        return <code key={key} className="md-code">{node.value}</code>;
      case 'link':
        return (
          <a
            key={key}
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
            className="md-link"
            onClick={(e) => e.stopPropagation()}
          >
            {node.label}
          </a>
        );
    }
  });
}

/** Renders inline Markdown (bold, italic, strikethrough, inline code, safe links) inside a single run of text. */
export function RichInline({ text }: { text: string }) {
  return <>{renderInlineNodes(parseMarkdownInline(text), 'in')}</>;
}

/**
 * Renders full card Markdown: paragraphs (preserving single line breaks and blank-line spacing),
 * bullet lists, fenced code blocks with basic syntax highlighting, and inline styles.
 */
export function RichText({ text, className = '' }: { text: string; className?: string }) {
  const blocks = parseMarkdownBlocks(text);
  const structured = hasStructuredBlocks(blocks);

  return (
    <div className={`md-rich ${structured ? 'md-structured' : ''} ${className}`.trim()}>
      {blocks.map((block, i) => {
        if (block.type === 'paragraph') {
          return (
            <p key={i} className="md-p">
              {renderInlineNodes(block.children, `p${i}`)}
            </p>
          );
        }
        if (block.type === 'list') {
          return (
            <ul key={i} className="md-list">
              {block.items.map((item, j) => (
                <li key={j}>{renderInlineNodes(item, `l${i}-${j}`)}</li>
              ))}
            </ul>
          );
        }
        const tokens = highlightCode(block.value);
        return (
          <pre key={i} className="md-pre" onClick={(e) => e.stopPropagation()}>
            <code>
              {tokens.map((tok, j) =>
                tok.kind === 'plain' ? (
                  <span key={j}>{tok.text}</span>
                ) : (
                  <span key={j} className={`md-tok-${tok.kind}`}>
                    {tok.text}
                  </span>
                ),
              )}
            </code>
          </pre>
        );
      })}
    </div>
  );
}
