/**
 * What the grok and cursor engines share about the Grok CLI.
 *
 * Cursor is now Grok Build. Besides the Cursor CLI (`cursor-agent`, versioned
 * `<date>-<commit>`) and the stock Grok CLI (`grok 1.0.x`, signed in with an xAI
 * account), there is the unified Grok CLI (`grok 2.0.x … [unified]`): the same
 * Grok CLI with Cursor's agent harness built in, signed in with a Cursor account.
 * The Cursor CLI switches `agent`, `grok` and `cursor-agent` to it on
 * `cursor-agent update --channel grok`, or by itself in the background when a
 * person runs it in a terminal. It answers to the Cursor CLI's headless flags
 * and writes Cursor's `stream-json` events, so a Cursor session keeps running on
 * it — but it ignores the Cursor CLI's `.cursor/cli.json` permission rules,
 * which a read-only Cursor session relied on; its own OS sandbox
 * (`--sandbox read-only`) holds instead (2.0.13, measured: a direct write and a
 * shell write, in the project and outside it, both refused with `--force`).
 *
 * Also here: the OS sandbox rules both engines apply when they run a grok build.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { cursorPricingModel } from './cursor-models.js';
import { execEngine } from './engine-spawn.js';
import { getModelPricing } from './models.js';
import type { SessionConfig } from './types.js';

/** Which build a command runs. */
export type GrokCliKind =
  /** The Cursor CLI (`2026.12.04-3564be9`). */
  | 'cursor'
  /** The unified Grok CLI: Cursor's harness inside the Grok CLI, signed in with a Cursor account. */
  | 'grok-unified'
  /** A stock Grok CLI, signed in with an xAI account. */
  | 'grok'
  /** Its `--version` could not be read or named neither. */
  | 'unknown';

/** The build a `--version` line names. */
export function grokCliKindOf(versionOutput: string): GrokCliKind {
  const line = versionOutput.trim();
  if (/^grok\s+\S+.*\[unified\]/im.test(line)) return 'grok-unified';
  if (/^grok\s/i.test(line)) return 'grok';
  if (/^\d{4}\.\d{1,2}\.\d{1,2}(?:-[0-9a-f]+)?\b/.test(line)) return 'cursor';
  return 'unknown';
}

/**
 * The build `bin` runs, read from its `--version` (about 10 ms). Read for every
 * turn: the Cursor CLI can switch its commands while clawo runs.
 */
export async function readGrokCliKind(bin: string): Promise<GrokCliKind> {
  try {
    const { stdout } = await execEngine(bin, ['--version'], { timeout: 10_000 });
    return grokCliKindOf(stdout);
  } catch {
    return 'unknown';
  }
}

/**
 * The real path `bin` runs — found on PATH when it is a bare name — or undefined
 * when it cannot be found. The Cursor CLI's switch repoints `cursor-agent`'s
 * link, so a changed real path is how a caller knows to read the build again.
 */
export function resolvedBinPath(bin: string): string | undefined {
  const candidates = /[\\/]/.test(bin)
    ? [bin]
    : (process.env.PATH ?? '')
        .split(path.delimiter)
        .filter(Boolean)
        .map((dir) => path.join(dir, bin));
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return fs.realpathSync(candidate);
    } catch {
      // Not here.
    }
  }
  return undefined;
}

/** grok's warning when a sandbox profile could not be applied (1.0.50). */
export const GROK_SANDBOX_NOT_APPLIED_RE = /sandbox could not be applied/i;

/** grok's sandbox profile for each sandbox mode it enforces, and how errors name it. */
export const GROK_SANDBOX_PROFILES: Partial<
  Record<NonNullable<SessionConfig['sandboxMode']>, { profile: string; label: string }>
> = {
  'read-only': { profile: 'read-only', label: 'read-only' },
  'workspace-write': { profile: 'workspace', label: 'workspace' },
};

/** True when `dir` is inside the OS temp directory, which grok's read-only profile leaves writable. */
export function underTempDir(dir: string): boolean {
  // The real path of the nearest folder that exists, the rest appended: on macOS
  // the temp directory is reached through a link (/var → /private/var), and a
  // project folder may not have been created yet.
  const real = (p: string): string => {
    let head = path.resolve(p);
    const rest: string[] = [];
    for (;;) {
      try {
        return path.join(fs.realpathSync(head), ...rest);
      } catch {
        const parent = path.dirname(head);
        if (parent === head) return path.resolve(p);
        rest.unshift(path.basename(head));
        head = parent;
      }
    }
  };
  const target = real(dir);
  const roots = new Set([real(os.tmpdir()), real('/tmp'), real('/var/tmp')]);
  if (process.env.TMPDIR) roots.add(real(process.env.TMPDIR));
  return [...roots].some((root) => target === root || target.startsWith(root + path.sep));
}

/**
 * Why grok's OS sandbox cannot hold `sandboxMode` here, or undefined when it can:
 * a platform without Seatbelt or Landlock, or — for read-only — a project under
 * the temp directory, which the read-only profile leaves writable. `who` names
 * the engine in the message.
 */
export function grokSandboxRefusal(
  sandboxMode: SessionConfig['sandboxMode'],
  cwd: string | undefined,
  who: string,
): Error | undefined {
  if (!sandboxMode || !GROK_SANDBOX_PROFILES[sandboxMode]) return undefined;
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    return new Error(
      `${who} ${sandboxMode} needs grok's OS sandbox (Seatbelt or Landlock), which ${process.platform} does not have. Use a different engine for ${sandboxMode} work.`,
    );
  }
  if (sandboxMode === 'read-only' && cwd && underTempDir(cwd)) {
    return new Error(
      `${who} read-only cannot protect a project under the temp directory: grok's read-only sandbox leaves temp writable. Move the project or use a different engine for read-only work.`,
    );
  }
  return undefined;
}

/** grok's `--effort` for a clawo effort; undefined for `auto`, which leaves the model's own. */
export function grokEffort(effort: string | undefined): string | undefined {
  if (!effort || effort === 'auto') return undefined;
  return effort === 'max' || effort === 'ultra' ? 'xhigh' : effort;
}

/**
 * What a turn cost at the registry's rates, from the tokens each model used, or
 * undefined when nothing names a model. For a grok that reports no cost (the grok
 * engine, and the `grok` and `cursor` ACP presets, on the unified Grok CLI): the
 * unified Grok CLI on a Cursor account bills through Cursor, which charges a
 * third-party model at its API list price and `auto` as Composer 2.5 — so each
 * model is priced as the cursor engine prices it (`cursorPricingModel`).
 *
 * Two shapes (2.0.13): `end.modelUsage` gives the uncached input
 * (`inputTokens`) beside `cacheReadInputTokens`; `grok usage <id>` and ACP
 * `turn_completed` give the whole input (`inputTokens`, cache reads included)
 * beside `cachedReadTokens`.
 */
export function grokRegistryCost(modelUsage: unknown): number | undefined {
  if (!modelUsage || typeof modelUsage !== 'object') return undefined;
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  let total = 0;
  let priced = false;
  for (const [model, raw] of Object.entries(modelUsage as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue;
    const u = raw as Record<string, unknown>;
    const recordShape = 'cachedReadTokens' in u;
    const cacheRead = n(recordShape ? u.cachedReadTokens : u.cacheReadInputTokens);
    const cacheWrite = n(recordShape ? u.cacheCreationTokens : u.cacheCreationInputTokens);
    const input = recordShape ? Math.max(0, n(u.inputTokens) - cacheRead) : n(u.inputTokens);
    const p = getModelPricing(cursorPricingModel(model), 'composer-2.5');
    total += ((input + cacheWrite) * p.input + cacheRead * (p.cached ?? p.input) + n(u.outputTokens) * p.output) / 1e6;
    priced = true;
  }
  return priced ? total : undefined;
}

/** A file the unified Grok CLI's image or video tool saved, and the prompt it was given. */
export interface GrokMedia {
  kind: 'image' | 'video';
  path: string;
  prompt?: string;
}

const VIDEO_FILE = /\.(?:mp4|mov|m4v|webm)$/i;
const IMAGE_FILE = /\.(?:png|jpe?g|webp|gif)$/i;

/**
 * The file a media tool of the unified Grok CLI saved, read from the tool's
 * result: `{ type: 'ImageGen', path, filename }` for `image_gen` (2.0.13), and
 * likewise `ImageEdit`, `ImageToVideo`, `ReferenceToVideo` and the text-to-video
 * tool's. The grok engine reads it from `rawOutput` on `tool_call_update`, the
 * cursor engine from a `function` call's `result.success`. Undefined for any
 * other tool's result.
 */
export function grokGeneratedMedia(result: unknown, prompt?: unknown): GrokMedia | undefined {
  const r = result as { type?: unknown; path?: unknown } | undefined;
  if (!r || typeof r.type !== 'string' || typeof r.path !== 'string' || !r.path) return undefined;
  if (!/^(?:Image|Video|TextTo|ReferenceTo)\w*$/.test(r.type)) return undefined;
  const kind =
    /Video/.test(r.type) || VIDEO_FILE.test(r.path)
      ? 'video'
      : /Image/.test(r.type) || IMAGE_FILE.test(r.path)
        ? 'image'
        : undefined;
  if (!kind) return undefined;
  return { kind, path: r.path, ...(typeof prompt === 'string' && prompt ? { prompt } : {}) };
}

/** The `generated_images` / `generated_videos` fields of a result event, for what a turn generated. */
export function generatedMediaFields(media: readonly GrokMedia[]): {
  generated_images?: Array<{ path: string; revisedPrompt?: string }>;
  generated_videos?: Array<{ path: string; revisedPrompt?: string }>;
} {
  const of = (kind: GrokMedia['kind']) =>
    media
      .filter((m) => m.kind === kind)
      .map((m) => ({ path: m.path, ...(m.prompt ? { revisedPrompt: m.prompt } : {}) }));
  const images = of('image');
  const videos = of('video');
  return {
    ...(images.length ? { generated_images: images } : {}),
    ...(videos.length ? { generated_videos: videos } : {}),
  };
}

/** What grok generates (`mediaGeneration` of the grok engine, and of the cursor engine on the unified Grok CLI). */
export const GROK_MEDIA_GENERATION = {
  images: "grok's image tool (image_gen, image_edit; the bundled imagine skill), when the account has image generation",
  videos:
    "grok's video tool (text, an image or reference images to a 1-15 s MP4; the bundled imagine-video skill), when the account has video generation",
} as const;
