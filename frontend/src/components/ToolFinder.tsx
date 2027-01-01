import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { ArrowUpRight, Search, X } from "lucide-react";
import { findTools, type ToolId } from "../tools";
import "./toolFinder.css";
import { useStationShortcuts } from "../shortcuts";

export function ToolFinder({ launch, select }: {
  launch: RefObject<HTMLButtonElement>;
  select: (tool: ToolId) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const shortcuts = useStationShortcuts();
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const results = findTools(query);
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView({block: "nearest"});
  }, [active, query]);
  function open() {
    setQuery("");
    setActive(0);
    dialog.current?.showModal();
    input.current?.focus();
    list.current?.scrollTo(0, 0);
  }
  function choose(tool: ToolId) {
    dialog.current?.close();
    select(tool);
  }
  return <>
    <button type="button" className="chrome-btn" ref={launch} onClick={open} aria-haspopup="dialog"
      aria-keyshortcuts={shortcuts ? "K" : undefined} aria-label="Find tools" title={shortcuts ? "Find tools (K)" : "Find tools"}><Search size={16}/></button>
    <dialog className="sky-finder" ref={dialog} aria-label="Find tools">
      <header>
        <Search size={18} aria-hidden/>
        <input ref={input} role="combobox" aria-label="Find a Skywave tool" placeholder="Find a tool, try email or airtime"
          aria-controls={id} aria-expanded="true" aria-autocomplete="list"
          aria-activedescendant={results.length ? id + active : undefined} value={query}
          onChange={e => { setQuery(e.target.value); setActive(0); }}
          onKeyDown={e => {
            if (!results.length || e.nativeEvent.isComposing) return;
            if (e.key === "Enter") {
              e.preventDefault();
              if (!e.repeat) choose(results[active][0]);
            } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              const delta = e.key === "ArrowUp" ? -1 : 1;
              setActive(n => (n + results.length + delta) % results.length);
            }
          }}/>
        <button type="button" className="chrome-btn" aria-label="Close tool search"
          onClick={() => dialog.current?.close()}><X size={15}/></button>
      </header>
      <div role="listbox" id={id} ref={list} aria-label="Matching tools">
        {results.map(([key, name, section], i) =>
          <button type="button" role="option" key={key} id={id + i} tabIndex={-1}
            aria-selected={active === i} onMouseDown={e => e.preventDefault()} onClick={() => choose(key)}>
            {name}<small>{section}</small><ArrowUpRight size={14} aria-hidden/>
          </button>)}
      </div>
      {!results.length && <p role="status">No matches. Try “map”, “mail” or “radio”.</p>}
      <footer>↑ ↓ Navigate · Enter Open · Esc Close</footer>
    </dialog>
  </>;
}
