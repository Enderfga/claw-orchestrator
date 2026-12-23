/**
 * Container lifecycle helpers — start / stop / delete with router (de)registration.
 */

import { dockerStart, dockerStop, dockerRm } from './docker.js';
import type { UltraappRouter } from './router.js';

export interface StartOpts {
  dockerStartFn?: typeof dockerStart;
}

export async function startContainerAndRegister(
  containerName: string,
  slug: string,
  port: number,
  router: UltraappRouter,
  opts: StartOpts = {},
): Promise<{ ok: boolean; error?: string }> {
  const fn = opts.dockerStartFn ?? dockerStart;
  const r = await fn(containerName);
  if (r.ok) router.register(slug, port);
  return r;
}

export interface StopOpts {
  dockerStopFn?: typeof dockerStop;
}

export async function stopContainerAndDeregister(
  containerName: string,
  slug: string,
  router: UltraappRouter,
  opts: StopOpts = {},
): Promise<{ ok: boolean; error?: string }> {
  const fn = opts.dockerStopFn ?? dockerStop;
  router.deregister(slug);
  return fn(containerName);
}

export interface DeleteOpts {
  dockerRmFn?: typeof dockerRm;
}

export async function deleteContainerAndDeregister(
  containerName: string,
  slug: string,
  router: UltraappRouter,
  opts: DeleteOpts = {},
): Promise<{ ok: boolean; error?: string }> {
  const fn = opts.dockerRmFn ?? dockerRm;
  router.deregister(slug);
  return fn(containerName);
}
