import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

const mergeBoardTailwindClasses = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [{ text: ["body", "project", "agent", "subhead", "caption", "compact", "micro"] }],
      leading: [{ leading: ["tight", "compact", "body", "prose"] }],
      rounded: [{ rounded: ["none", "sm", "md", "lg", "xl", "composer", "full"] }],
      shadow: [{ shadow: ["card", "float"] }],
    },
  },
});

export function mergeClassNames(...inputs: ClassValue[]): string {
  return mergeBoardTailwindClasses(clsx(inputs));
}
