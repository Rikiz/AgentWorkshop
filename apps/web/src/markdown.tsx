import { memo, useRef, useState, type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

function CodeBlock({ children }: { children?: ReactNode }) {
  const code = useRef<HTMLPreElement>(null);
  const [feedback, setFeedback] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(code.current?.textContent ?? "");
      setFeedback("已复制");
    } catch {
      setFeedback("复制失败，可手动选中代码");
    }
  }
  return <div className="markdown-code">
    <button type="button" onClick={() => void copy()}>复制代码</button>
    {feedback && <small role="status">{feedback}</small>}
    <pre ref={code}>{children}</pre>
  </div>;
}

export const MessageMarkdown = memo(function MessageMarkdown({ text }: { text: string }) {
  return <div className="markdown">
    <Markdown skipHtml remarkPlugins={[remarkGfm]} disallowedElements={["img"]}
      components={{
        pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
        a: ({ href, children }) => href ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
      }}
    >{text}</Markdown>
  </div>;
});
