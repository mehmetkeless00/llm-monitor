"use client";

import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "./button";

export function CopyButton({ text, label, showLabel, className }: { text: string; label: string; showLabel?: boolean; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant={showLabel ? "secondary" : "ghost"}
      size={showLabel ? "sm" : "icon"}
      aria-label={showLabel ? undefined : label}
      title={showLabel ? undefined : label}
      className={showLabel ? className : `size-7 [&_svg]:size-3.5 ${className ?? ""}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
        } catch {
          // Browsers allow the clipboard only on HTTPS and localhost.
          toast.error("The browser did not allow copying. Select the text and copy it yourself.");
          return;
        }
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check /> : <Copy />}
      {showLabel && (copied ? "Copied" : label)}
      {!showLabel && (
        <span role="status" className="sr-only">
          {copied ? "Copied" : ""}
        </span>
      )}
    </Button>
  );
}
