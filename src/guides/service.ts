import { guideOutsideItems, type GuideConfig, type GuidesConfig } from "../config/guides.ts";
import { OutsideApprovals } from "../outside/approvals.ts";
import { itemCard, type ItemCard } from "../outside/card.ts";
import type { OutsideItem } from "../outside/item.ts";
import { NotApprovedError, OutsideLauncher } from "../outside/launch.ts";
import { SkillCheckStore } from "../skills/check-store.ts";
import type { SkillCheck } from "../skills/types.ts";
import { formatGuideList, formatGuideOutput, guideTextHash, scrubGuideText } from "./format.ts";

export interface GuideSetOptions {
  readonly stateDir: string;
  readonly guides: GuidesConfig;
  readonly definedIn: string;
  readonly approvals?: OutsideApprovals;
  readonly launcher?: OutsideLauncher;
  readonly checkStore?: SkillCheckStore;
  readonly env?: NodeJS.ProcessEnv;
}

export type GuideCheckFn = (info: {
  name: string;
  description: string;
  scrubbedText: string;
  hash: string;
  signal?: AbortSignal;
}) => Promise<SkillCheck | null>;

export type GuideOpenResult =
  | { readonly ok: true; readonly name: string; readonly hash: string; readonly text: string; readonly check: SkillCheck | null }
  | {
      readonly ok: false;
      readonly reason: "unknown" | "not-approved" | "error";
      readonly name: string;
      readonly message: string;
      readonly item?: OutsideItem;
      readonly card?: ItemCard;
    };

export class GuideSet {
  readonly configs: GuidesConfig;
  readonly definedIn: string;
  readonly approvals: OutsideApprovals;
  readonly launcher: OutsideLauncher;
  readonly checkStore: SkillCheckStore;
  private readonly ownsLauncher: boolean;
  private readonly itemsByName: Map<string, OutsideItem>;
  private readonly env: NodeJS.ProcessEnv | undefined;

  constructor(opts: GuideSetOptions) {
    this.configs = opts.guides;
    this.definedIn = opts.definedIn;
    this.env = opts.env;
    this.approvals = opts.approvals ?? new OutsideApprovals(opts.stateDir);
    this.ownsLauncher = opts.launcher === undefined;
    this.launcher =
      opts.launcher ??
      new OutsideLauncher({
        stateDir: opts.stateDir,
        approvals: this.approvals,
        ...(opts.env ? { env: opts.env } : {}),
      });
    this.checkStore = opts.checkStore ?? new SkillCheckStore(opts.stateDir);
    this.itemsByName = new Map(guideOutsideItems(opts.guides, opts.definedIn).map((item) => [item.name, item]));
  }

  hasGuideTool(): boolean {
    return this.itemsByName.size > 0;
  }

  items(): OutsideItem[] {
    return [...this.itemsByName.values()];
  }

  item(name: string): OutsideItem | undefined {
    return this.itemsByName.get(name);
  }

  config(name: string): GuideConfig | undefined {
    return Object.hasOwn(this.configs, name) ? this.configs[name] : undefined;
  }

  listText(): string {
    return formatGuideList(this.configs);
  }

  card(name: string, projectRoot: string): ItemCard | null {
    const item = this.itemsByName.get(name);
    if (!item) return null;
    return itemCard(item, this.approvals, { projectRoot, ...(this.env ? { env: this.env } : {}) });
  }

  async open(
    name: string,
    opts: {
      sessionId: string;
      projectRoot: string;
      signal?: AbortSignal;
      limitMs?: number;
      maxOutputBytes?: number;
      maxTokens?: number;
      check?: GuideCheckFn;
    },
  ): Promise<GuideOpenResult> {
    const cfg = this.config(name);
    const item = this.itemsByName.get(name);
    if (!cfg || !item) {
      return { ok: false, reason: "unknown", name, message: `unknown guide "${name}"` };
    }

    let stdout: string;
    try {
      const ran = await this.launcher.run(item, {
        sessionId: opts.sessionId,
        projectRoot: opts.projectRoot,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.limitMs !== undefined ? { limitMs: opts.limitMs } : {}),
        ...(opts.maxOutputBytes !== undefined ? { maxOutputBytes: opts.maxOutputBytes } : {}),
      });
      stdout = ran.stdout;
    } catch (e) {
      if (e instanceof NotApprovedError) {
        const card = itemCard(item, this.approvals, { projectRoot: opts.projectRoot, ...(this.env ? { env: this.env } : {}) });
        return {
          ok: false,
          reason: "not-approved",
          name,
          item,
          card,
          message: `guide "${name}" is not approved. Run: koichi outside approve guide ${name}`,
        };
      }
      const raw = e instanceof Error ? e.message : String(e);
      return { ok: false, reason: "error", name, message: scrubGuideText(raw) };
    }

    const scrubbedText = scrubGuideText(stdout);
    const hash = guideTextHash(scrubbedText);
    const check = opts.check
      ? await opts.check({ name, description: cfg.description, scrubbedText, hash, signal: opts.signal })
      : this.checkStore.check(hash);
    const text = formatGuideOutput({ name, scrubbedText, check, maxTokens: opts.maxTokens });
    return { ok: true, name, hash, text, check };
  }

  async close(): Promise<void> {
    if (this.ownsLauncher) {
      await this.launcher.close();
    }
  }
}
