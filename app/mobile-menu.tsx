"use client";

import { useRef, type ReactNode } from "react";

/** The menu button for small screens. Closes after a link is chosen or Escape is pressed. */
export default function MobileMenu({ children }: { children: ReactNode }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const close = () => menu.current?.removeAttribute("open");

  return (
    <details
      ref={menu}
      className="mobile-menu xl:hidden"
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("a")) close();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !menu.current?.open) return;
        close();
        menu.current.querySelector("summary")?.focus();
      }}
    >
      <summary aria-label="Navigation menu">
        <span></span><span></span><span></span>
      </summary>
      {children}
    </details>
  );
}
