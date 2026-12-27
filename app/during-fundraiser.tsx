"use client";

import { useSyncExternalStore, type ReactNode } from "react";

import { fundraiserIsOn } from "@/lib/fundraiser";

const subscribe = (onChange: () => void) => {
  const timer = window.setInterval(onChange, 60_000);
  return () => window.clearInterval(timer);
};

/** Shows its children until the fundraiser ends, even on a page that was saved or left open. */
export default function DuringFundraiser({
  children,
  after = null,
}: {
  children: ReactNode;
  after?: ReactNode;
}) {
  const isOn = useSyncExternalStore(
    subscribe,
    () => fundraiserIsOn(),
    () => true,
  );
  return isOn ? children : after;
}
