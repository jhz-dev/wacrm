"use client";

import type { ReactNode } from "react";

import { BroadcastsModuleGate } from "@/components/broadcasts/broadcasts-gate";

export default function BroadcastsLayout({
  children,
}: {
  children: ReactNode;
}) {
  return <BroadcastsModuleGate>{children}</BroadcastsModuleGate>;
}
