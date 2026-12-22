import type { z } from "zod";

/** Flatten Zod issues into short, path-prefixed strings for logs and the CLI. */
export function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${where}: ${issue.message}`;
  });
}
