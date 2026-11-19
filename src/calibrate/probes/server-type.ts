import { getJson, type HttpResponse } from "../http.ts";
import type { Probe, ProbeContext, ProbeResult } from "../types.ts";
import { isRecord } from "./tool-helpers.ts";

export type ServerType = "ollama" | "llama.cpp" | "lmstudio" | "vllm" | "openai-compatible";

function stripV1(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/i, "");
}

function posNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function isOkJson(res: HttpResponse): boolean {
  if (res.status < 200 || res.status >= 300) return false;
  if (res.error !== undefined || res.json === undefined) return false;
  if (isRecord(res.json) && res.json.error !== undefined) return false;
  return true;
}

function extractModelEntries(json: unknown): Record<string, unknown>[] {
  if (Array.isArray(json)) return json.filter(isRecord);
  if (!isRecord(json)) return [];
  if (Array.isArray(json.data)) return json.data.filter(isRecord);
  if (Array.isArray(json.models)) return json.models.filter(isRecord);
  return [];
}

function entryMatchesModel(entry: Record<string, unknown>, model: string): boolean {
  return entry.id === model || entry.model === model || entry.key === model || entry.name === model;
}

function extractContextFromLoadedInstances(
  entry: Record<string, unknown>,
  model: string,
  entryMatched: boolean,
): number | undefined {
  if (!Array.isArray(entry.loaded_instances)) return undefined;
  const instances = entry.loaded_instances.filter(isRecord);
  for (const inst of instances) {
    if (inst.id === model) {
      const cfg = isRecord(inst.config) ? inst.config : undefined;
      const v = posNum(cfg?.context_length) ?? posNum(inst.context_length);
      if (v !== undefined) return v;
    }
  }
  if (!entryMatched) return undefined;
  for (const inst of instances) {
    const cfg = isRecord(inst.config) ? inst.config : undefined;
    const v = posNum(cfg?.context_length) ?? posNum(inst.context_length);
    if (v !== undefined) return v;
  }
  return undefined;
}

function extractContextFields(obj: Record<string, unknown>): number | undefined {
  const maxModelLen = posNum(obj.max_model_len);
  if (maxModelLen !== undefined) return maxModelLen;

  const cfg = isRecord(obj.config) ? obj.config : undefined;
  const ctxLen = posNum(obj.context_length) ?? posNum(cfg?.context_length);
  if (ctxLen !== undefined) return ctxLen;

  const dgs = isRecord(obj.default_generation_settings) ? obj.default_generation_settings : undefined;
  return posNum(obj.n_ctx) ?? posNum(dgs?.n_ctx);
}

function extractContextForModel(json: unknown, model: string, allowSingleObject: boolean): number | undefined {
  const entries = extractModelEntries(json);
  for (const entry of entries) {
    const matched = entryMatchesModel(entry, model);
    if (matched) {
      const maxLen = posNum(entry.max_model_len);
      if (maxLen !== undefined) return maxLen;
      const loadedCtx = extractContextFromLoadedInstances(entry, model, true);
      if (loadedCtx !== undefined) return loadedCtx;
      const direct = extractContextFields(entry);
      if (direct !== undefined) return direct;
    } else {
      const loadedCtx = extractContextFromLoadedInstances(entry, model, false);
      if (loadedCtx !== undefined) return loadedCtx;
    }
  }
  if (!allowSingleObject || !isRecord(json)) return undefined;
  if (Array.isArray(json.data) || Array.isArray(json.models)) return undefined;
  if (typeof json.model === "string" && json.model.length > 0 && json.model !== model) return undefined;
  if (typeof json.id === "string" && json.id.length > 0 && json.id !== model) return undefined;
  return extractContextFields(json);
}

export const serverTypeProbe: Probe = {
  name: "server-type",
  async run(ctx: ProbeContext): Promise<ProbeResult> {
    const rootCtx: ProbeContext = { ...ctx, baseUrl: stripV1(ctx.baseUrl) };
    let sawHttpResponse = false;
    let firstError: string | undefined;

    const track = (res: HttpResponse): HttpResponse => {
      if (res.status > 0) sawHttpResponse = true;
      else if (firstError === undefined && res.error) firstError = res.error;
      return res;
    };

    const getV1Models = (): Promise<HttpResponse> => {
      const trimmed = ctx.baseUrl.replace(/\/+$/, "");
      return trimmed.endsWith("/v1") ? getJson(ctx, "/models") : getJson(rootCtx, "/v1/models");
    };

    let serverType: ServerType | undefined;
    let advertisedContext: number | undefined;

    const versionRes = track(await getJson(rootCtx, "/api/version"));
    if (isOkJson(versionRes)) {
      serverType = "ollama";
      advertisedContext = extractContextForModel(versionRes.json, ctx.model, true);
    }

    if (serverType === undefined || advertisedContext === undefined) {
      const showRes = track(await getJson(rootCtx, "/api/show"));
      if (isOkJson(showRes)) {
        serverType ??= "ollama";
        advertisedContext ??= extractContextForModel(showRes.json, ctx.model, true);
      }
    }

    if (serverType === undefined) {
      const propsRes = track(await getJson(rootCtx, "/props"));
      if (isOkJson(propsRes)) {
        serverType = "llama.cpp";
        advertisedContext ??= extractContextForModel(propsRes.json, ctx.model, true);
      }
    }

    if (serverType === undefined) {
      const lmsRes = track(await getJson(rootCtx, "/api/v1/models"));
      if (isOkJson(lmsRes)) {
        serverType = "lmstudio";
        advertisedContext ??= extractContextForModel(lmsRes.json, ctx.model, false);
      }
    }

    if (serverType === undefined || advertisedContext === undefined) {
      const modelsRes = track(await getV1Models());
      if (isOkJson(modelsRes)) {
        if (serverType === undefined) {
          const entries = extractModelEntries(modelsRes.json);
          const hasVllmLen = entries.some((entry) => posNum(entry.max_model_len) !== undefined);
          serverType = hasVllmLen ? "vllm" : "openai-compatible";
        }
        advertisedContext ??= extractContextForModel(modelsRes.json, ctx.model, false);
      }
    }

    if (!sawHttpResponse && serverType === undefined) {
      return { status: "error", detail: firstError ?? "HTTP 0" };
    }

    const observed: Record<string, unknown> = {
      serverType: serverType ?? "openai-compatible",
    };
    if (advertisedContext !== undefined) {
      observed.advertisedContext = advertisedContext;
    }

    return { status: "pass", observed };
  },
};
