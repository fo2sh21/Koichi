import { z } from "zod";

export const ModelsListParams = z.strictObject({ projectRoot: z.string().min(1).max(4096).optional() });

export const ProviderModels = z.strictObject({
  id: z.string().min(1).max(256),
  configured: z.boolean(),
  defaultModel: z.string().min(1).max(256).optional(),
  keyEnv: z.string().min(1).max(256).optional(),
  models: z.array(z.string().min(1).max(256)).max(4000),
});

export const ModelsListResult = z.strictObject({
  providers: z.array(ProviderModels).max(256),
  defaultProvider: z.string().min(1).max(256).optional(),
});
