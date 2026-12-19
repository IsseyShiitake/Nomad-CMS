/**
 * Tests for the GitHub client's file-read behavior.
 *
 * Invariant: GitHub's contents API answers HTTP 200 with an EMPTY content
 * string for files between 1 MB and 100 MB (only the raw media type carries
 * the bytes at that size). readFile must detect that and fall back to the
 * raw host — serving the empty string would let the editor load a blank
 * page and a subsequent save would commit the blank over the real file.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { GitHubClient, gitBlobSha, UnsafePathError } from './client';

describe('GitHubClient.readFile large-file fallback', () => {
  let fetchSpy: Mock;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('falls back to the raw host when the contents API returns empty content for a big file', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            name: 'big.html',
            path: 'big.html',
            sha: 'sha-1',
            size: 5_000_000,
            encoding: 'none',
            content: '',
            type: 'file',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      // Raw fallback: real bytes.
      .mockResolvedValueOnce(
        new Response('<html><body><h1>Big</h1></body></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      );

    const client = new GitHubClient('ghp_test');
    const result = await client.readFile('octocat', 'site', 'big.html');

    expect(result.content).toBe('<html><body><h1>Big</h1></body></html>');
    expect(result.sha).toBe('sha-1');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const rawUrl = String(fetchSpy.mock.calls[1]![0]);
    expect(rawUrl).toContain('https://raw.githubusercontent.com/octocat/site/HEAD/big.html');
    // The raw fetch must carry the token (private repositories).
    const rawHeaders = fetchSpy.mock.calls[1]![1]!.headers as Record<string, string>;
    expect(rawHeaders.Authorization).toBe('Bearer ghp_test');
  });

  it('uses the base64 content directly for normally-sized files', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          name: 'index.html',
          path: 'index.html',
          sha: 'sha-2',
          size: 512,
          encoding: 'base64',
          content: Buffer.from('<h1>Hi</h1>').toString('base64'),
          type: 'file',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = new GitHubClient('ghp_test');
    const result = await client.readFile('octocat', 'site', 'index.html');

    expect(result.content).toBe('<h1>Hi</h1>');
    expect(result.sha).toBe('sha-2');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('resolves the raw fallback at the REQUESTED ref, not HEAD (review branch)', async () => {
    // The audit regression: in review mode the caller asks for cms/<clientId>
    // but the fallback fetched HEAD — production content paired with the
    // review-branch sha, so the next save overwrote pending work.
    fetchSpy
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            name: 'big.html',
            path: 'big.html',
            sha: 'review-branch-sha',
            size: 5_000_000,
            encoding: 'none',
            content: '',
            type: 'file',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(new Response('<h1>Review branch bytes</h1>', { status: 200 }));

    const client = new GitHubClient('ghp_test');
    const result = await client.readFile('octocat', 'site', 'big.html', 'cms/alice');

    expect(result.content).toBe('<h1>Review branch bytes</h1>');
    const rawUrl = String(fetchSpy.mock.calls[1]![0]);
    expect(rawUrl).toContain('https://raw.githubusercontent.com/octocat/site/cms%2Falice/big.html');
    expect(rawUrl).not.toContain('/HEAD/');
  });

  it('rejects a raw fallback response over the save gate (declared length)', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            name: 'huge.html',
            path: 'huge.html',
            sha: 'sha-3',
            size: 20 * 1024 * 1024,
            encoding: 'none',
            content: '',
            type: 'file',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response('x', {
          status: 200,
          headers: { 'Content-Type': 'text/html', 'Content-Length': String(20 * 1024 * 1024) },
        }),
      );

    const client = new GitHubClient('ghp_test');
    await expect(client.readFile('octocat', 'site', 'huge.html')).rejects.toThrow('raw fetch body too large');
    // The oversized body was never buffered.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('rejects a raw fallback response over the save gate (actual bytes)', async () => {
    fetchSpy
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            name: 'huge.html',
            path: 'huge.html',
            sha: 'sha-4',
            size: 20 * 1024 * 1024,
            encoding: 'none',
            content: '',
            type: 'file',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
      // No Content-Length (chunked) — the lying-declared-size escape. The
      // post-read byte gate must still catch it.
      .mockResolvedValueOnce(new Response('x'.repeat(20 * 1024 * 1024), { status: 200 }));

    const client = new GitHubClient('ghp_test');
    await expect(client.readFile('octocat', 'site', 'huge.html')).rejects.toThrow('raw fetch body too large');
  });
});

describe('GitHubClient.hasHtmlFiles', () => {
  let fetchSpy: Mock;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const treeResponse = (tree: Array<{ path: string; type: string }>, truncated = false) =>
    new Response(JSON.stringify({ tree, truncated }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

  it('reports true when the tree contains an HTML blob (any casing/extension)', async () => {
    fetchSpy.mockResolvedValueOnce(
      treeResponse([
        { path: 'README.md', type: 'blob' },
        { path: 'site/index.HTM', type: 'blob' },
      ]),
    );
    const client = new GitHubClient('ghp_test');
    await expect(client.hasHtmlFiles('octocat', 'site')).resolves.toBe(true);
    expect(String(fetchSpy.mock.calls[0]![0])).toContain(
      '/repos/octocat/site/git/trees/HEAD?recursive=1',
    );
  });

  it('reports false when the tree has no HTML files', async () => {
    fetchSpy.mockResolvedValueOnce(
      treeResponse([
        { path: 'README.md', type: 'blob' },
        { path: 'src', type: 'tree' },
      ]),
    );
    const client = new GitHubClient('ghp_test');
    await expect(client.hasHtmlFiles('octocat', 'site')).resolves.toBe(false);
  });

  it('still reports true on a truncated tree without hits (never hides on a technicality)', async () => {
    fetchSpy.mockResolvedValueOnce(treeResponse([{ path: 'src', type: 'tree' }], true));
    const client = new GitHubClient('ghp_test');
    await expect(client.hasHtmlFiles('octocat', 'site')).resolves.toBe(true);
  });

  it('reports false for an empty repository (HTTP 409)', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response('{"message":"Git Repository is empty."}', { status: 409 }),
    );
    const client = new GitHubClient('ghp_test');
    await expect(client.hasHtmlFiles('octocat', 'site')).resolves.toBe(false);
  });

  it('propagates other upstream errors for the caller to mark unknown', async () => {
    fetchSpy.mockResolvedValueOnce(new Response('{"message":"Not Found"}', { status: 404 }));
    const client = new GitHubClient('ghp_test');
    await expect(client.hasHtmlFiles('octocat', 'site')).rejects.toThrow();
  });
});

describe('GitHubClient.listOpenPullRequests pagination', () => {
  let fetchSpy: Mock;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('pages past the first full page instead of silently truncating at 100', async () => {
    const pr = (n: number) => ({
      number: n,
      title: `PR ${n}`,
      html_url: `https://github.com/octocat/site/pull/${n}`,
      head: { ref: `cms/client-${n}` },
      base: { ref: 'main' },
      updated_at: '2026-11-15T00:00:00Z',
    });
    const fullPage = Array.from({ length: 100 }, (_, i) => pr(i + 1));
    fetchSpy
      .mockResolvedValueOnce(new Response(JSON.stringify(fullPage), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify([pr(101)]), { status: 200 }));

    const client = new GitHubClient('ghp_test');
    const pulls = await client.listOpenPullRequests('octocat', 'site');

    expect(pulls).toHaveLength(101);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[0]![0])).toContain('page=1');
    expect(String(fetchSpy.mock.calls[1]![0])).toContain('page=2');
  });
});

describe('GitHubClient.updatePullRequestBranch', () => {
  let fetchSpy: Mock;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends an empty body — expected_head_sha must not be sent as null', async () => {
    // GitHub rejects expected_head_sha: null with 422 on every call, which
    // made the staleness-clearing step dead (audit 2026-11-15).
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'No-op' }), { status: 202 }));

    const client = new GitHubClient('ghp_test');
    await client.updatePullRequestBranch('octocat', 'site', 7);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const url = String(fetchSpy.mock.calls[0]![0]);
    expect(url).toContain('/pulls/7/update-branch');
    const body = JSON.parse(String(fetchSpy.mock.calls[0]![1]!.body)) as Record<string, unknown>;
    expect('expected_head_sha' in body).toBe(false);
  });

  it('sends expected_head_sha when a head is given (review 2026-12-19, finding 7)', async () => {
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Updating' }), { status: 202 }));

    const client = new GitHubClient('ghp_test');
    await client.updatePullRequestBranch('octocat', 'site', 7, 'a'.repeat(40));

    const body = JSON.parse(String(fetchSpy.mock.calls[0]![1]!.body)) as Record<string, unknown>;
    expect(body).toEqual({ expected_head_sha: 'a'.repeat(40) });
  });
});

describe('GitHubClient.mergePullRequest and getCommitParents (review 2026-12-19, finding 7)', () => {
  let fetchSpy: Mock;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('pins the merge to a head sha when one is given', async () => {
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ merged: true }), { status: 200 }));

    const client = new GitHubClient('ghp_test');
    await client.mergePullRequest('octocat', 'site', 7, 'a'.repeat(40));

    const body = JSON.parse(String(fetchSpy.mock.calls[0]![1]!.body)) as Record<string, unknown>;
    expect(body).toEqual({ merge_method: 'merge', sha: 'a'.repeat(40) });
  });

  it('sends no sha when none is given', async () => {
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ merged: true }), { status: 200 }));

    const client = new GitHubClient('ghp_test');
    await client.mergePullRequest('octocat', 'site', 7);

    const body = JSON.parse(String(fetchSpy.mock.calls[0]![1]!.body)) as Record<string, unknown>;
    expect(body).toEqual({ merge_method: 'merge' });
  });

  it('reads the parents of one commit', async () => {
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ sha: 'c', parents: [{ sha: 'a' }, { sha: 'b' }] }), {
        status: 200,
      }),
    );

    const client = new GitHubClient('ghp_test');
    const parents = await client.getCommitParents('octocat', 'site', 'c');

    expect(parents).toEqual(['a', 'b']);
    expect(String(fetchSpy.mock.calls[0]![0])).toContain('/repos/octocat/site/commits/c');
  });
});

describe('GitHubClient.uploadImage base64 encoding (audit 2026-12-14)', () => {
  // The Workers Free plan allows ~10 ms of CPU per request. The JS
  // chunked-btoa encoder spends that whole budget at ~300 KB; the runtime's
  // native Uint8Array.prototype.toBase64 is ~an order of magnitude faster,
  // so the client must use it whenever it exists and fall back to the loop
  // only when it does not. Both paths must produce identical standard
  // base64 (padded, no line breaks).
  const MiB = 1024 * 1024;

  /** Fills a buffer with a non-trivial byte pattern. */
  function patternedBytes(length: number): Uint8Array {
    const bytes = new Uint8Array(length);
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = (i * 7 + 13) % 256;
    }
    return bytes;
  }

  /** Stubs the contents-PUT answer uploadImage expects. */
  function stubPutOk(fetchSpy: Mock, size: number) {
    fetchSpy.mockReset();
    fetchSpy.mockResolvedValue(
      new Response(
        JSON.stringify({
          content: {
            path: 'images/pic.png',
            name: 'pic.png',
            size,
            sha: 'sha-put',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses the native Uint8Array.prototype.toBase64 when it is a function', async () => {
    const proto = Uint8Array.prototype as unknown as { toBase64?: () => string };
    const nativeAvailable = typeof proto.toBase64 === 'function';
    if (!nativeAvailable) {
      // Simulate the Workers runtime's method so the dispatch is exercised.
      proto.toBase64 = function (this: Uint8Array) {
        return Buffer.from(this).toString('base64');
      };
    }
    const toBase64Spy = vi.spyOn(proto, 'toBase64');

    const fetchSpy: Mock = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const bytes = patternedBytes(MiB);
      const expected = Buffer.from(bytes).toString('base64');
      stubPutOk(fetchSpy, bytes.length);

      const client = new GitHubClient('ghp_test');
      await client.uploadImage('octocat', 'site', 'images/pic.png', bytes, 'image/png', 'msg');

      expect(toBase64Spy).toHaveBeenCalled();
      const body = JSON.parse(String(fetchSpy.mock.calls[0]![1]!.body)) as { content: string };
      expect(body.content).toBe(expected);
    } finally {
      toBase64Spy.mockRestore();
      if (!nativeAvailable) {
        delete proto.toBase64;
      }
    }
  });

  it('falls back to the chunked loop when toBase64 is absent, with identical output', async () => {
    const proto = Uint8Array.prototype as unknown as { toBase64?: () => string };
    const nativeAvailable = typeof proto.toBase64 === 'function';
    if (nativeAvailable) {
      proto.toBase64 = undefined as unknown as () => string;
    }

    const fetchSpy: Mock = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const bytes = patternedBytes(MiB);
      const expected = Buffer.from(bytes).toString('base64');
      stubPutOk(fetchSpy, bytes.length);

      const client = new GitHubClient('ghp_test');
      await client.uploadImage('octocat', 'site', 'images/pic.png', bytes, 'image/png', 'msg');

      const body = JSON.parse(String(fetchSpy.mock.calls[0]![1]!.body)) as { content: string };
      expect(body.content).toBe(expected);
    } finally {
      if (nativeAvailable) {
        delete proto.toBase64;
      }
      vi.unstubAllGlobals();
    }
  });
});

describe('gitBlobSha (audit 2026-12-14, D4)', () => {
  it('computes the git blob sha over "blob <len>\\0" + bytes', async () => {
    // The empty blob and two canonical git vectors.
    expect(await gitBlobSha(new Uint8Array(0))).toBe(
      'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
    );
    expect(await gitBlobSha(new TextEncoder().encode('hello world\n'))).toBe(
      '3b18e512dba79e4c8300dd08aeb37f8e728b8dad',
    );
    expect(await gitBlobSha(new TextEncoder().encode('what is up, doc?'))).toBe(
      'bd9dbf5aae1a3862dd1526723246b20206e5fc37',
    );
  });
});

describe('GitHubClient rejects unsafe paths before any fetch (audit 2026-12-14, B1)', () => {
  const METHODS = [
    (client: GitHubClient) => client.listContents('o', 'r', '../../user/repos'),
    (client: GitHubClient) => client.readFile('o', 'r', '../user'),
    (client: GitHubClient) => client.readRawFile('o', 'r', 'a/../../b'),
    (client: GitHubClient) => client.writeFile('o', 'r', '..', 'content', null, 'msg'),
    (client: GitHubClient) => client.uploadImage('o', 'r', 'images/../../x.png', new Uint8Array(1), 'image/png', 'msg'),
  ] as const;

  it('rejects every path-taking method without calling fetch', async () => {
    const fetchSpy: Mock = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const client = new GitHubClient('ghp_test');
      for (const call of METHODS) {
        await expect(call(client)).rejects.toThrow(UnsafePathError);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('accepts ordinary paths (no false positives on the same methods)', async () => {
    // Call order: listContents (array), readFile (object), then two PUTs.
    let call = 0;
    const fetchSpy: Mock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      call += 1;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PUT') {
        return new Response(
          JSON.stringify({ content: { path: 'x', name: 'x', size: 1, sha: 's' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (call === 1) {
        return new Response(
          JSON.stringify([{ path: 'a.html', name: 'a.html', type: 'file', size: 1, sha: 's' }]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ name: 'x', path: 'x', sha: 's', size: 1, encoding: 'base64', content: 'eA==', type: 'file' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const client = new GitHubClient('ghp_test');
      await client.listContents('o', 'r', 'docs/sub');
      await client.readFile('o', 'r', 'docs/index.html');
      await client.writeFile('o', 'r', 'blog/2026/post.html', 'x', null, 'msg');
      await client.uploadImage('o', 'r', 'images/photo-2.jpg', new Uint8Array(1), 'image/png', 'msg');
      expect(fetchSpy).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
