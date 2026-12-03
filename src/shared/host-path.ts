// Docker bind sources are host paths. The station container sees /work and /root where the host daemon sees
// /srv/station/...; every `-v` this tree hands docker goes through here (bin/bun.sh's host_path, in TypeScript).
// A relative path is resolved first: docker takes a bind source that is not absolute for a volume name
// (CI run 35876186843, "_out/release/assets includes invalid characters for a local volume name").
//
// THE HOST DAEMON RESOLVES A BIND SOURCE, so a path that exists only inside the container this process runs in
// arrives in the sibling as an empty directory, not as an error. On bin/bun.sh's container route
// (MICA_BUN_ROUTE=container) every source must therefore lie under a root bin/bun.sh mounted at its own path: it
// names them in MICA_HOST_VISIBLE (colon-separated). Anything else -- an image-internal path, the container's /tmp
// -- is refused here, by name. The engine is released as a source tag and runs from a host-visible checkout
// (docs/plan/20261203-1500-board-repos-r3.md, step 1); tests/gates/mount-sources.test.ts keeps every mount in the
// tree going through this function.
import { resolve } from 'node:path'

export class HostPathError extends Error {}

/** The roots a bind source may lie under on the container route; undefined on the host route. */
export function visibleRoots(env: Record<string, string | undefined> = process.env): string[] | undefined {
  if (env['MICA_BUN_ROUTE'] !== 'container') return undefined
  return [...(env['MICA_HOST_VISIBLE'] ?? '').split(':').filter(r => r !== '').map(r => resolve(r)), '/var/run/docker.sock']
}

export function hostPath(path: string, env: Record<string, string | undefined> = process.env): string {
  const absolute = resolve(path)
  const roots = visibleRoots(env)
  if (roots !== undefined && !roots.some(r => absolute === r || absolute.startsWith(r.endsWith('/') ? r : `${r}/`))) {
    throw new HostPathError(`error: ${absolute} is not under a path the host daemon can see (MICA_HOST_VISIBLE: ${roots.join(', ')}); `
      + 'a bind source must be a host-visible path -- the checkout or the work tree -- or the sibling container gets an empty directory')
  }
  if (absolute.startsWith('/work/')) return `/srv/station/work/${absolute.slice('/work/'.length)}`
  if (absolute.startsWith('/root/')) return `/srv/station/root/${absolute.slice('/root/'.length)}`
  return absolute
}
