/**
 * Resolve the digest a tag points at right now, without pulling anything.
 * The registry HTTP API is the same one `docker manifest inspect` talks to;
 * doing it here means the agent container needs no docker CLI and the check
 * works the same for a remote machine.
 */

export type ImageReference = {
  registry: string;
  repository: string;
  tag: string;
  /** Set when the reference already names a digest: it cannot move. */
  digest: string | null;
};

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

/** `nginx`, `ghcr.io/a/b:1`, `registry.local:5000/x@sha256:…`. */
export function parseImageReference(value: string): ImageReference {
  const trimmed = value.trim();
  const at = trimmed.indexOf('@');
  const digest = at >= 0 ? trimmed.slice(at + 1) : null;
  const withoutDigest = at >= 0 ? trimmed.slice(0, at) : trimmed;
  const slash = withoutDigest.indexOf('/');
  const first = slash >= 0 ? withoutDigest.slice(0, slash) : '';
  const looksLikeRegistry = first.includes('.') || first.includes(':') || first === 'localhost';
  const registry = looksLikeRegistry ? first : 'docker.io';
  const rest = looksLikeRegistry ? withoutDigest.slice(slash + 1) : withoutDigest;
  const colon = rest.lastIndexOf(':');
  const hasTag = colon > rest.lastIndexOf('/');
  const tag = hasTag ? rest.slice(colon + 1) : 'latest';
  let repository = hasTag ? rest.slice(0, colon) : rest;
  if (registry === 'docker.io' && !repository.includes('/')) repository = `library/${repository}`;
  return { registry, repository, tag, digest };
}

/** Docker Hub's API lives on this host, not on docker.io itself. */
function apiHost(registry: string): string {
  return registry === 'docker.io' ? 'registry-1.docker.io' : registry;
}

export type DigestResult = { digest: string | null; note: string | null };

function parseChallenge(
  header: string | null,
): { realm: string; service?: string; scope?: string } | null {
  if (!header) return null;
  const match = /Bearer\s+(.*)/i.exec(header);
  if (!match?.[1]) return null;
  const fields: Record<string, string> = {};
  for (const part of match[1].matchAll(/([a-z]+)="([^"]*)"/gi)) {
    if (part[1] && part[2] !== undefined) fields[part[1].toLowerCase()] = part[2];
  }
  if (!fields.realm) return null;
  return { realm: fields.realm, service: fields.service, scope: fields.scope };
}

async function bearerToken(
  challenge: { realm: string; service?: string; scope?: string },
  repository: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const url = new URL(challenge.realm);
  if (challenge.service) url.searchParams.set('service', challenge.service);
  url.searchParams.set('scope', challenge.scope ?? `repository:${repository}:pull`);
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as {
    token?: string;
    access_token?: string;
  } | null;
  return body?.token ?? body?.access_token ?? null;
}

/**
 * The digest of the tag's manifest, or a note saying why it is unknown.
 * A private registry that needs credentials answers 401 twice: the note says
 * so instead of pretending there is no update.
 */
export async function registryDigest(
  image: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DigestResult> {
  const reference = parseImageReference(image);
  if (reference.digest) {
    return { digest: reference.digest, note: 'This app is pinned to an exact version.' };
  }
  const url = `https://${apiHost(reference.registry)}/v2/${reference.repository}/manifests/${reference.tag}`;
  const request = async (token?: string): Promise<Response> =>
    fetchImpl(url, {
      method: 'GET',
      headers: {
        accept: MANIFEST_ACCEPT,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(10_000),
    });
  try {
    let response = await request();
    if (response.status === 401) {
      const challenge = parseChallenge(response.headers.get('www-authenticate'));
      if (!challenge) {
        return { digest: null, note: 'The registry wants a sign-in Hearth does not have.' };
      }
      const token = await bearerToken(challenge, reference.repository, fetchImpl);
      if (!token) {
        return { digest: null, note: 'The registry refused an anonymous check.' };
      }
      response = await request(token);
    }
    if (!response.ok) {
      return { digest: null, note: `The registry answered ${response.status}.` };
    }
    const header = response.headers.get('docker-content-digest');
    if (header) return { digest: header, note: null };
    // Some registries omit the header; the manifest body's hash is the digest.
    const body = Buffer.from(await response.arrayBuffer());
    const { createHash } = await import('node:crypto');
    return { digest: `sha256:${createHash('sha256').update(body).digest('hex')}`, note: null };
  } catch (error) {
    return {
      digest: null,
      note: error instanceof Error ? error.message : 'The registry did not answer.',
    };
  }
}
