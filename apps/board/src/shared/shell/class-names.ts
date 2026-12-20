import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

const mergeBoardTailwindClasses = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-family": [{ font: ["latin"] }],
      "font-size": [{ text: ["body", "project", "agent", "subhead", "caption", "compact", "micro", "ring-pct", "ring-pct-tight"] }],
      leading: [{ leading: ["tight", "compact", "body", "prose"] }],
      rounded: [{ rounded: ["none", "sm", "md", "lg", "xl", "composer", "full"] }],
      shadow: [{ shadow: ["card", "float"] }],
    },
  },
});

export function mergeClassNames(...inputs: ClassValue[]): string {
  return mergeBoardTailwindClasses(clsx(inputs));
}
