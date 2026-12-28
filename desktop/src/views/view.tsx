// Shows the view that the host asks for.

import { MessageConnection } from '@cauldron/api-client';
import { Component, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import '../styles/base.css';
import { HostContext, type Host } from '../host/host.ts';
import { Engine, EngineContext } from '../model/engine.ts';
import type { Shown } from '../protocol.ts';
import { Empty } from '../ui/empty.tsx';
import { MenuHost } from '../ui/menu.tsx';
import { Tips } from '../ui/tips.tsx';
import { AccessView } from './access/access-view.tsx';
import { SecretsView } from './secrets/secrets-view.tsx';
import { BridgeView } from './bridge/bridge-view.tsx';
import { ChangeView } from './change/change-view.tsx';
import { ContainersView } from './containers/containers-view.tsx';
import { PreviewView } from './preview/preview-view.tsx';
import { ProjectView } from './project/project-view.tsx';
import { PullView } from './pull/pull-view.tsx';
import { ImageView } from './image/image-view.tsx';
import { LogsView } from './logs/logs-view.tsx';
import { RunView } from './run/run-view.tsx';
import { TimelineView } from './timeline/timeline-view.tsx';
import { VolumeView } from './volume/volume-view.tsx';
import { SpaceView } from './space/space-view.tsx';
import { SettingsView } from './settings/settings-view.tsx';
import { MapView } from './map/map-view.tsx';
import { NetworkView } from './network/network-view.tsx';
import { ContainerView } from './container/container-view.tsx';

export function showView(element: HTMLElement, host: Host): void {
  const engine = new Engine(new MessageConnection(host.channel));
  createRoot(element).render(
    <HostContext value={host}>
      <EngineContext value={engine}>
        <View host={host} />
        <MenuHost />
        <Tips />
      </EngineContext>
    </HostContext>,
  );
}

function View({ host }: { host: Host }) {
  const [shown, setShown] = useState<Shown & { state: unknown; time: number }>();
  useEffect(() => host.onShow((shown, state) => setShown({ ...shown, state, time: Date.now() })), [host]);
  if (!shown) return null;
  // The same question can come again.
  const time = 'ask' in shown.params ? shown.time : 0;
  // Turning on the bridge refreshes its command without replacing the launch choice from Settings.
  const key = shown.view === 'bridge' ? shown.view : JSON.stringify([shown.view, shown.params, time]);
  return <Guard key={key}>{viewOf(shown)}</Guard>;
}

function viewOf({ view, params, state, time }: Shown & { state: unknown; time: number }): ReactNode {
  switch (view) {
    case 'containers':
      return <ContainersView state={state} />;
    case 'map':
      return <MapView />;
    case 'container':
      return <ContainerView {...params} state={state} />;
    case 'project':
      return <ProjectView {...params} state={state} />;
    case 'access':
      return <AccessView {...params} />;
    case 'logins':
      return <SecretsView {...params} />;
    case 'logs':
      return <LogsView {...params} state={state} />;
    case 'image':
      return <ImageView {...params} />;
    case 'volume':
      return <VolumeView {...params} />;
    case 'network':
      return <NetworkView {...params} />;
    case 'space':
      return <SpaceView {...params} />;
    case 'bridge':
      return <BridgeView {...params} />;
    case 'preview':
      return <PreviewView {...params} state={state} />;
    case 'run':
      return <RunView {...params} state={state} />;
    case 'change':
      return <ChangeView {...params} />;
    case 'pull':
      return <PullView {...params} />;
    case 'timeline':
      return <TimelineView />;
    case 'settings':
      return <SettingsView shownAt={time} />;
    default:
      return <Empty title={view} />;
  }
}

/** A broken view says so, instead of being empty. */
class Guard extends Component<{ children: ReactNode }, { error?: Error }> {
  override state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <Empty title="View crashed">
        <p>{error.message}</p>
        <p>Reopen the tab. Containers keep running.</p>
      </Empty>
    );
  }
}
