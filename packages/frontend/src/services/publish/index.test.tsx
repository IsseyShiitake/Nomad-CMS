/**
 * Tests for the publish hook (audit 2026-12-14).
 *
 * The cycle tracks the deployments the publish actually started, by id:
 * it settles only when every started deployment reports a settled state —
 * never when an OLDER deployment of the same project happens to be live.
 * Trigger-time failures are kept in the state even when other platforms
 * succeeded; a platform-token 401 ends the cycle at once; a run that never
 * appears settles as a timeout.
 */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError, getDeployRun, publishRepository } from '@/api';
import type { DeployLink, PublishRun } from '@cms/shared';
import type { PublishOutcome } from '@/api';
import { usePublish } from './index';
vi.mock('@/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  publishRepository: vi.fn(),
  getDeployRun: vi.fn(),
}));

const LINKS: DeployLink[] = [
  {
    platform: 'cloudflare',
    projectName: 'site',
    mode: 'git',
    url: 'https://old-site.pages.dev',
    // An OLDER successful deployment of the same project — the old poll
    // mistook this for the new build.
    latest: { id: 'd1', state: 'success', url: 'https://old-site.pages.dev', message: null, createdAt: null },
  },
];

/** A run answer for the deployment this publish started. */
function run(state: PublishRun['deployments'][number]['state'], url: string | null = null): PublishRun {
  return {
    startedAt: '2026-12-14T00:00:00Z',
    deployments: [{ platform: 'cloudflare', projectName: 'site', deploymentId: 'd2', state, url }],
    failures: [],
  };
}

/**
 * Probe component that hands the hook's controls to the test on every
 * render — the captured object is always the freshest state snapshot.
 */
function PublishProbe({ onControls }: { onControls: (c: ReturnType<typeof usePublish>) => void }) {
  const controls = usePublish('octocat', 'site', LINKS);
  onControls(controls);
  return null;
}

/** Renders the probe and returns a stable accessor for the latest controls. */
function mountProbe(): () => ReturnType<typeof usePublish> {
  let current!: ReturnType<typeof usePublish>;
  render(<PublishProbe onControls={(c) => (current = c)} />);
  return () => current;
}

describe('usePublish run tracking (audit 2026-12-14)', () => {
  beforeEach(() => {
    vi.mocked(publishRepository).mockReset();
    vi.mocked(getDeployRun).mockReset();
    vi.mocked(publishRepository).mockResolvedValue({
      deployments: [{ platform: 'cloudflare', projectName: 'site', deploymentId: 'd2', state: 'queued' }],
      failures: [],
    } as PublishOutcome);
  });

  afterEach(() => {
    cleanup();
  });

  it('(a) stays busy while the started deployment is queued or building, whatever older deployments report', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getDeployRun).mockResolvedValue(run('building'));

      const controls = mountProbe();
      await act(async () => {
        const pending = controls().publish();
        // Two full poll intervals — the cycle must still be busy.
        await vi.advanceTimersByTimeAsync(10_000);
        await pending;
      });

      expect(controls().state.isBusy).toBe(true);
      expect(controls().state.phase).not.toBe('done');
      // The chip-level state is the started deployment's, not the older
      // successful one from the links.
      expect(controls().state.deployments).toEqual([
        {
          platform: 'cloudflare',
          projectName: 'site',
          deploymentId: 'd2',
          state: 'building',
          url: null,
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('(b) settles done when every started deployment succeeds, with the new deployment\'s url', async () => {
    vi.mocked(getDeployRun).mockResolvedValue(run('success', 'https://new-site.pages.dev'));

    const controls = mountProbe();
    await act(async () => {
      await controls().publish();
    });

    expect(controls().state.phase).toBe('done');
    expect(controls().state.url).toBe('https://new-site.pages.dev');
    expect(controls().state.isBusy).toBe(false);
  });

  it('(c) settles failed when one started deployment errors', async () => {
    vi.mocked(getDeployRun).mockResolvedValue(run('error'));

    const controls = mountProbe();
    await act(async () => {
      await controls().publish();
    });

    expect(controls().state.phase).toBe('failed');
    expect(controls().state.error).toBe('deployment_failed');
    expect(controls().state.isBusy).toBe(false);
  });

  it('(d) keeps trigger-time failures in the state even when the other platforms succeed', async () => {
    vi.mocked(publishRepository).mockResolvedValue({
      deployments: [{ platform: 'cloudflare', projectName: 'site', deploymentId: 'd2', state: 'queued' }],
      failures: [{ platform: 'vercel', error: 'platform unreachable' }],
    } as PublishOutcome);
    vi.mocked(getDeployRun).mockResolvedValue(run('success', 'https://new-site.pages.dev'));

    const controls = mountProbe();
    await act(async () => {
      await controls().publish();
    });

    expect(controls().state.phase).toBe('done');
    expect(controls().state.failures).toEqual([{ platform: 'vercel', error: 'platform unreachable' }]);
  });

  it('(e) ends the cycle at once on a platform-token 401 and never polls again', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getDeployRun).mockRejectedValue(
        new ApiClientError(401, 'platform_token_invalid', 'unauthorized'),
      );

      const controls = mountProbe();
      await act(async () => {
        const pending = controls().publish();
        await vi.advanceTimersByTimeAsync(5_000);
        await pending;
      });

      expect(controls().state.phase).toBe('failed');
      expect(controls().state.error).toBe('platform_token_invalid');
      expect(controls().state.isBusy).toBe(false);

      const calls = vi.mocked(getDeployRun).mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(vi.mocked(getDeployRun).mock.calls.length).toBe(calls);
    } finally {
      vi.useRealTimers();
    }
  });

  it('(f) settles on the timeout phase when no run appears within five minutes', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getDeployRun).mockResolvedValue(null);

      const controls = mountProbe();
      await act(async () => {
        const pending = controls().publish();
        await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 10_000);
        await pending;
      });

      expect(controls().state.phase).toBe('timeout');
      expect(controls().state.isBusy).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('maps a rejected platform token at trigger time to the failed phase with a hint', async () => {
    vi.mocked(publishRepository).mockRejectedValue(
      new ApiClientError(401, 'platform_token_invalid', 'unauthorized'),
    );

    const controls = mountProbe();
    await act(async () => {
      await controls().publish();
    });

    expect(controls().state.phase).toBe('failed');
    expect(controls().state.error).toBe('platform_token_invalid');
    expect(getDeployRun).not.toHaveBeenCalled();
  });

  it('seeds the live URL from resolved links while idle', async () => {
    const controls = mountProbe();
    await act(async () => {});

    expect(controls().state.phase).toBe('idle');
    expect(controls().state.url).toBe('https://old-site.pages.dev');
  });
});
