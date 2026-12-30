import { Fragment, type ReactNode } from 'react';
import {
  clozeMarkdown,
  hasStructuredBlocks,
  highlightCode,
  parseMarkdownBlocks,
  splitClozeMarks,
  type MarkdownInline,
} from '@reverb/shared';

/** Shows a run of text. In a cloze front it also puts something in the place of each hidden word. */
type ShowText = (text: string) => ReactNode;

function renderInlineNodes(nodes: MarkdownInline[], keyPrefix: string, show: ShowText): ReactNode[] {
  return nodes.map((node, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (node.type) {
      case 'text':
        return <span key={key}>{show(node.value)}</span>;
      case 'bold':
        return <strong key={key} className="md-bold">{renderInlineNodes(node.children, key, show)}</strong>;
      case 'italic':
        return <em key={key} className="md-italic">{renderInlineNodes(node.children, key, show)}</em>;
      case 'strike':
        return <del key={key} className="md-strike">{renderInlineNodes(node.children, key, show)}</del>;
      case 'code':
        return <code key={key} className="md-code">{show(node.value)}</code>;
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
            {show(node.label)}
          </a>
        );
    }
  });
}

/**
 * Renders full card Markdown: paragraphs (preserving single line breaks and blank-line spacing),
 * bullet lists, fenced code blocks with basic syntax highlighting, and inline styles.
 */
export function RichText({ text, className = '', show = (t) => t }: { text: string; className?: string; show?: ShowText }) {
  const blocks = parseMarkdownBlocks(text);
  const structured = hasStructuredBlocks(blocks);

  return (
    <div className={`md-rich ${structured ? 'md-structured' : ''} ${className}`.trim()}>
      {blocks.map((block, i) => {
        if (block.type === 'paragraph') {
          return (
            <p key={i} className="md-p">
              {renderInlineNodes(block.children, `p${i}`, show)}
            </p>
          );
        }
        if (block.type === 'list') {
          return (
            <ul key={i} className="md-list">
              {block.items.map((item, j) => (
                <li key={j}>{renderInlineNodes(item, `l${i}-${j}`, show)}</li>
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
                  <span key={j}>{show(tok.text)}</span>
                ) : (
                  <span key={j} className={`md-tok-${tok.kind}`}>
                    {show(tok.text)}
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

/** A cloze front with the same formatting. `word` draws each hidden word: a gap, or the word itself. */
export function RichCloze({ front, className, word }: { front: string; className?: string; word: (value: string) => ReactNode }) {
  const { markdown, words, marks } = clozeMarkdown(front);
  return (
    <RichText
      text={markdown}
      className={className}
      show={(text) =>
        splitClozeMarks(text, marks).map((part, i) => <Fragment key={i}>{typeof part === 'string' ? part : word(words[part])}</Fragment>)
      }
    />
  );
}
