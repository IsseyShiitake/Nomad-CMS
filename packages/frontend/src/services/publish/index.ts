import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiClientError, publishRepository, getDeployRun } from '@/api';
import type { DeployLink, DeployState, PublishFailure, PublishRun } from '@cms/shared';

/**
 * Publish pipeline for one repository.
 *
 * Trigger production deployments on every linked platform project, then poll
 * the recorded run — the deployments THIS publish started, by id — until
 * every one of them settles (success/error/canceled) or the timeout
 * elapses. Unmount-safe: polling stops when the consumer unmounts and late
 * trigger responses are ignored.
 *
 * The old cycle polled each project's LATEST deployment: while the new
 * build was queued, the first poll saw the previous success and showed the
 * old address as live (audit 2026-12-14). Trigger-time failures are kept in
 * the state and rendered even when the other platforms succeeded.
 */

/** The tracked state of one publishing cycle. */
export type PublishPhase =
  | 'idle'
  | 'publishing'
  | 'queued'
  | 'building'
  | 'done'
  | 'failed'
  | 'timeout';

/** Everything the UI needs to render the publish panel. */
export interface PublishState {
  /** Lifecycle phase of the current publishing cycle. */
  phase: PublishPhase;
  /** Live URL of the (settled or settling) deployment, when known. */
  url: string | null;
  /** Human-readable error message on failure. */
  error: string | null;
  /** True while a publish call or poll is in flight. */
  isBusy: boolean;
  /** Live per-deployment states of the run (null outside a cycle). */
  deployments: PublishRun['deployments'] | null;
  /** Trigger-time failures — kept even when other platforms succeeded. */
  failures: PublishFailure[] | null;
}

/** Idle state constant shared by every reset path. */
const IDLE: PublishState = {
  phase: 'idle',
  url: null,
  error: null,
  isBusy: false,
  deployments: null,
  failures: null,
};

/** Poll cadence for run states (platforms build for tens of seconds). */
export const PUBLISH_POLL_INTERVAL_MS = 5000;

/** Give up polling after this long (the platform finishes regardless). */
export const PUBLISH_POLL_TIMEOUT_MS = 5 * 60 * 1000;

/** Settled deployment states that stop polling. */
export const SETTLED_DEPLOY_STATES: DeployState[] = ['success', 'error', 'canceled'];

/**
 * Publish pipeline for one repository.
 *
 * Failure reasons are stored as machine codes (or raw passthrough
 * messages); `describePublishError` maps them to localized copy at render.
 */
export function usePublish(
  owner: string,
  repo: string,
  links: DeployLink[],
): {
  state: PublishState;
  publish: () => Promise<void>;
  reset: () => void;
} {
  const [state, setState] = useState<PublishState>(IDLE);
  /** False once the consuming component unmounted — stops all async work. */
  const aliveRef = useRef(true);
  /** Pending poll timer id, cleared on unmount and reset. */
  const timerRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      window.clearTimeout(timerRef.current);
    };
  }, []);

  const setStateIfAlive = useCallback((next: PublishState) => {
    if (aliveRef.current) setState(next);
  }, []);

  /** Publishes the repository and polls the run to settlement. */
  const publish = useCallback(async () => {
    if (!aliveRef.current) return;
    setStateIfAlive({
      phase: 'publishing',
      url: null,
      error: null,
      isBusy: true,
      deployments: null,
      failures: null,
    });

    let outcome;
    try {
      outcome = await publishRepository(owner, repo);
    } catch (error) {
      setStateIfAlive({
        phase: 'failed',
        url: null,
        isBusy: false,
        deployments: null,
        failures: null,
        // Machine code, not copy: the panel maps it to a localized string.
        error:
          error instanceof ApiClientError && error.code === 'platform_token_invalid'
            ? 'platform_token_invalid'
            : error instanceof Error
              ? error.message
              : 'publish_failed',
      });
      return;
    }

    if (outcome.failures.length > 0 && outcome.deployments.length === 0) {
      setStateIfAlive({
        phase: 'failed',
        url: null,
        isBusy: false,
        deployments: null,
        failures: outcome.failures,
        error: `${outcome.failures[0]!.platform}: ${outcome.failures[0]!.error}`,
      });
      return;
    }

    // Seed the chips with the trigger answer; failures stay in the state
    // for the whole cycle so a platform that did not publish is always
    // named, even when the others succeed.
    setStateIfAlive({
      phase: 'queued',
      url: null,
      error: null,
      isBusy: true,
      deployments: outcome.deployments.map((deployment) => ({ ...deployment, url: null })),
      failures: outcome.failures,
    });

    const started = Date.now();
    const poll = async (): Promise<void> => {
      if (!aliveRef.current) return;
      if (Date.now() - started > PUBLISH_POLL_TIMEOUT_MS) {
        // Distinct settled phase: the platform keeps building, but the CMS
        // stopped watching — never leave the chip on a busy-looking
        // "building" state forever.
        setStateIfAlive({
          phase: 'timeout',
          url: null,
          error: null,
          isBusy: false,
          deployments: null,
          failures: outcome.failures,
        });
        return;
      }
      let run: PublishRun | null;
      try {
        run = await getDeployRun(owner, repo);
      } catch (error) {
        // A rejected platform token ends the cycle at once — the panel
        // tells the admin to reconnect the platform in Settings.
        if (error instanceof ApiClientError && error.code === 'platform_token_invalid') {
          setStateIfAlive({
            phase: 'failed',
            url: null,
            error: 'platform_token_invalid',
            isBusy: false,
            deployments: null,
            failures: outcome.failures,
          });
          return;
        }
        // Transient polling failure: keep waiting rather than failing the
        // cycle.
        timerRef.current = window.setTimeout(poll, PUBLISH_POLL_INTERVAL_MS);
        return;
      }
      if (run == null) {
        // The run record has not landed (or expired): keep polling.
        timerRef.current = window.setTimeout(poll, PUBLISH_POLL_INTERVAL_MS);
        return;
      }
      // Settle only when EVERY started deployment reports a settled state —
      // an older successful deployment of the same project must never read
      // as the new build being live.
      const unsettled = run.deployments.filter(
        (deployment) => !SETTLED_DEPLOY_STATES.includes(deployment.state),
      );
      if (unsettled.length === 0) {
        const live = run.deployments.find((deployment) => deployment.state === 'success') ?? null;
        const failed = run.deployments.some(
          (deployment) => deployment.state === 'error' || deployment.state === 'canceled',
        );
        if (failed || !live) {
          setStateIfAlive({
            phase: 'failed',
            url: live?.url ?? null,
            error: 'deployment_failed',
            isBusy: false,
            deployments: run.deployments,
            failures: outcome.failures,
          });
          return;
        }
        setStateIfAlive({
          phase: 'done',
          url: live.url,
          error: null,
          isBusy: false,
          deployments: run.deployments,
          failures: outcome.failures,
        });
        return;
      }
      setStateIfAlive({
        phase: unsettled.some((deployment) => deployment.state === 'building')
          ? 'building'
          : 'queued',
        url: run.deployments.find((deployment) => deployment.state === 'success')?.url ?? null,
        error: null,
        isBusy: true,
        deployments: run.deployments,
        failures: outcome.failures,
      });
      timerRef.current = window.setTimeout(poll, PUBLISH_POLL_INTERVAL_MS);
    };
    await poll();
  }, [owner, repo, setStateIfAlive]);

  /** Returns to the idle phase. */
  const reset = useCallback(() => {
    window.clearTimeout(timerRef.current);
    setStateIfAlive(IDLE);
  }, [setStateIfAlive]);

  // Seed the live URL from the resolved links while idle (e.g. after mount).
  useEffect(() => {
    if (state.phase !== 'idle') return;
    const live = links.find((link) => link.latest?.state === 'success');
    if (live?.url) {
      setState((current) =>
        current.phase === 'idle' ? { ...current, url: live.url! } : current,
      );
    }
  }, [links, state.phase]);

  return { state, publish, reset };
}

/**
 * Maps a publish failure code to a localized message. Raw passthrough
 * strings (platform error details) render as-is.
 */
export function describePublishError(
  error: string | null,
  m: { deploy: { platformTokenRejected: string; deploymentFailed: string } },
): string | null {
  if (error == null) return null;
  if (error === 'platform_token_invalid') return m.deploy.platformTokenRejected;
  if (error === 'deployment_failed') return m.deploy.deploymentFailed;
  return error;
}
