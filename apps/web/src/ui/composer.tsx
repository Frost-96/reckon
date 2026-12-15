import { type FormEvent, type Ref, useState } from "react";
import { Button } from "./button.tsx";

interface ComposerProps {
  open: boolean;
  hint: string | null;
  placeholder: string;
  inputRef: Ref<HTMLInputElement>;
  onSend(content: string, sent: () => void): void;
}

export function Composer({ open, hint, placeholder, inputRef, onSend }: ComposerProps) {
  const [content, setContent] = useState("");
  const ready = open && content.trim() !== "";

  function submit(event: FormEvent) {
    event.preventDefault();
    if (ready) {
      onSend(content.trim(), () => setContent(""));
    }
  }

  return (
    <form className="flex flex-col gap-1 border-t border-line bg-panel p-2.5" onSubmit={submit}>
      {hint !== null && <p className="m-0 px-1 text-xs text-mute">{hint}</p>}
      <div className="flex gap-2">
        <input
          ref={inputRef}
          className="flex-1 rounded-full border border-line px-3.5 py-2 outline-none focus:border-info disabled:bg-bg"
          autoComplete="off"
          disabled={!open}
          placeholder={placeholder}
          value={content}
          onChange={(event) => setContent(event.target.value)}
        />
        <Button primary type="submit" disabled={!ready} className="px-3 text-base">
          发送
        </Button>
      </div>
    </form>
  );
}
