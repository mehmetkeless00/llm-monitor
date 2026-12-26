import { Activity, Bell, BookOpen, Boxes, ChartColumn, Database, FileText, FlaskConical, KeyRound, Scale, Settings, Waypoints } from "lucide-react";

export const NAV = [
  {
    label: "Observe",
    items: [
      { href: "/overview", label: "Overview", icon: Activity },
      { href: "/traces", label: "Traces", icon: Waypoints },
      { href: "/analytics", label: "Cost analytics", icon: ChartColumn },
      { href: "/models", label: "Model comparison", icon: Scale },
      { href: "/alerts", label: "Alerts", icon: Bell },
    ],
  },
  {
    label: "Improve",
    items: [
      { href: "/evaluations", label: "Evaluations", icon: FlaskConical },
      { href: "/datasets", label: "Datasets", icon: Database },
      { href: "/prompts", label: "Prompts", icon: FileText },
    ],
  },
  {
    label: "Manage",
    items: [
      { href: "/projects", label: "Projects", icon: Boxes },
      { href: "/api-keys", label: "API keys", icon: KeyRound },
      { href: "/settings", label: "Settings", icon: Settings },
      { href: "/docs", label: "Documentation", icon: BookOpen },
    ],
  },
] as const;
