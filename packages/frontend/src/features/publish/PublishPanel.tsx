import { useCallback, useEffect, useState, type JSX } from 'react';
import type { DeployLink } from '@cms/shared';
import { getDeployLinks } from '@/api';
import { useAuth } from '@/services/auth';
import { usePublish, describePublishError } from '@/services/publish';
import { fmt, useI18n } from '@/i18n';
import { Card } from '@/ui/components/Card';

/**
 * Publish panel: hosting-platform projects linked to one repository.
 *
 * Shows each linked project's deployment state and live URL, and — for admin
 * sessions — a Publish button that triggers production deployments on every
 * linked platform and tracks them to completion. Client sessions see the
 * state but no button (the backend enforces the same rule).
 */
export function PublishPanel({ owner, repo }: { owner: string; repo: string }) {
  const { m } = useI18n();
  const { isAdmin } = useAuth();
  const [links, setLinks] = useState<DeployLink[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const { state, publish, reset } = usePublish(owner, repo, links ?? []);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      // No connections = an empty link list (the backend answers []).
      setLinks(await getDeployLinks(owner, repo));
    } catch {
      setLoadFailed(true);
    }
  }, [owner, repo]);

  useEffect(() => {
    void load();
  }, [load]);

  // After a publish cycle settles (done, failed, or the poll timed out),
  // reload the links FIRST so the chips reflect the new deployments when
  // the panel returns to idle, THEN hold the outcome for a moment (audit
  // 2026-12-14: the old code reset after four seconds without reloading,
  // so the chips fell back to the state from before the publish).
  useEffect(() => {
    if (state.phase === 'done' || state.phase === 'failed' || state.phase === 'timeout') {
      let cancelled = false;
      let timer: number | undefined;
      void (async () => {
        await load();
        if (!cancelled) timer = window.setTimeout(reset, 4000);
      })();
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }
  }, [state.phase, reset, load]);

  if (loadFailed) return null; // hosting is optional; never block the page list
  if (links === null) return null;

  /** Maps a deploy state to its localized label. */
  const stateLabel = (phase: string): string => {
    switch (phase) {
      case 'queued':
        return m.deploy.stateQueued;
      case 'building':
        return m.deploy.stateBuilding;
      case 'timeout':
        return m.deploy.stateTimeout;
      case 'unknown':
        return m.deploy.stateUnknown;
      case 'success':
      case 'done':
        return m.deploy.stateSuccess;
      case 'error':
      case 'failed':
        return m.deploy.stateError;
      case 'publishing':
        return m.deploy.publishing;
      default:
        return m.deploy.stateIdle;
    }
  };


  /** One platform chip. During a cycle each platform follows the deployment
   * THIS publish started for it (audit 2026-12-14); a platform that did not
   * publish shows its trigger failure; outside a cycle each chip shows its
   * own latest deployment. */
  const platformChip = (link: DeployLink): JSX.Element => {
    const runDeployment =
      state.deployments?.find(
        (deployment) =>
          deployment.platform === link.platform && deployment.projectName === link.projectName,
      ) ?? null;
    const failure = state.failures?.find((entry) => entry.platform === link.platform) ?? null;
    const cycleActive = state.phase !== 'idle' && (runDeployment !== null || failure !== null);
    const phase = cycleActive
      ? runDeployment
        ? runDeployment.state
        : 'error' // linked, but this publish never started it: a failure
      : (link.latest?.state ?? 'idle');
    const isLive = phase === 'success';
    const url =
      cycleActive && runDeployment?.url
        ? runDeployment.url
        : (link.latest?.url ?? link.url);
    return (
      <li className={`publish-chip publish-chip--${isLive ? 'live' : phase}`} key={`${link.platform}-${link.projectName}`}>
        <span className="publish-chip__name">
          {link.platform === 'cloudflare' ? m.deploy.platformCloudflare : m.deploy.platformVercel}
          {' · '}
          {link.projectName}
        </span>
        <span className="publish-chip__state">{stateLabel(phase)}</span>
        {isLive && url && (
          <a className="publish-chip__url" href={url} target="_blank" rel="noreferrer">
            {fmt(m.deploy.liveAt, { url })}
          </a>
        )}
      </li>
    );
  };

  if (links.length === 0) {
    return isAdmin ? (
      <Card className="publish-panel">
        <h4>{m.deploy.publishHeading}</h4>
        <p className="page-status">{m.deploy.notLinked}</p>
      </Card>
    ) : null;
  }

  return (
    <Card className="publish-panel">
      <h4>{m.deploy.publishHeading}</h4>
      <p className="page-status">{m.deploy.publishIntro}</p>
      <ul className="publish-list">{links.map(platformChip)}</ul>
      {isAdmin && (
        <button
          type="button"
          className="btn btn--primary publish-panel__btn"
          onClick={() => void publish()}
          disabled={state.isBusy}
        >
          {state.isBusy ? m.deploy.publishing : m.deploy.publish}
        </button>
      )}
      {state.failures && state.failures.length > 0 && (
        <ul className="publish-panel__failures">
          {state.failures.map((entry) => (
            <li className="page-status" key={`${entry.platform}-${entry.error}`}>
              {entry.platform === 'cloudflare'
                ? m.deploy.platformCloudflare
                : entry.platform === 'vercel'
                  ? m.deploy.platformVercel
                  : entry.platform}
              {': '}
              {entry.error}
            </li>
          ))}
        </ul>
      )}
      {state.phase === 'failed' && state.error && (
        <p className="page-status publish-panel__error">{describePublishError(state.error, m)}</p>
      )}
    </Card>
  );
}
