import { z } from "zod";

export const registryNameSchema = z
  .string()
  .trim()
  .min(1)
  .transform((value) => value.toLowerCase().replace(/^minecraft:/u, "").replace(/[ -]+/gu, "_"))
  .pipe(z.string().min(1));
