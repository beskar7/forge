/** The links the inspector (v0.9.0 or later) resolves; it refuses every other /dev/disk directory. */
const LINK = /^\/dev\/disk\/by-(id|path)\/[A-Za-z0-9._:+-]+$/;

/**
 * What is wrong with a /dev/disk path as a machine's target disk, or undefined
 * when it is a link the inspector can resolve or no such path at all.
 */
export function diskLinkError(v: string): string | undefined {
  if (!v.startsWith('/dev/disk/')) {
    return undefined;
  }
  if (!LINK.test(v)) {
    return 'Of the links in /dev/disk, only those in by-id and by-path work.';
  }
  return /-part[0-9]+$/.test(v)
    ? 'This link names a partition. Use the link of the whole disk.'
    : undefined;
}
